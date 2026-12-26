// Emits an ESM library of the pipeline's named exports, not a worker transport.
// Usage: <pinned-node> v3-native/build-synthetic-worker.mjs <new-absolute-stage-directory>
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {isBuiltin} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import webpack from 'webpack';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const filename = 'synthetic-worker.mjs';
const sourceEntry = 'v3-native/synthetic-pipeline.mjs';
const pluginName = 'SyntheticWorkerGraph';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const relative = (base, file) => path.relative(base, file).split(path.sep).join('/');
const inside = (base, file) => {
  const name = relative(base, file);
  return name !== '..' && !name.startsWith('../') && !path.isAbsolute(name);
};

function stagePath(args) {
  const [requested] = args;
  if (args.length !== 1 || !path.isAbsolute(requested)) {
    throw Error('Expected one absolute path for a new staging directory');
  }
  const normalized = path.resolve(requested);
  const leaf = path.basename(normalized);
  if (!leaf || /[:*?<>|"\\/]|[. ]$/u.test(leaf)) throw Error('Invalid staging directory name');
  const stage = path.join(realpathSync(path.dirname(normalized)), leaf);
  if (inside(root, normalized) || inside(root, stage)) throw Error('Staging must be outside the candidate');
  if (existsSync(stage)) throw Error('Staging directory already exists');
  return stage;
}

async function compile(stage) {
  const sources = new Map();
  const compiler = webpack({
    context: root,
    mode: 'production',
    target: 'node26',
    entry: `./${sourceEntry}`,
    devtool: false,
    cache: false,
    node: false,
    externalsPresets: {node: false},
    externalsType: 'module',
    externals: [({request}, done) => {
      if (!isBuiltin(request ?? '')) return done();
      done(null, request.startsWith('node:') ? request : `node:${request}`);
    }],
    experiments: {outputModule: true},
    output: {path: stage, filename, module: true, library: {type: 'module'}, chunkLoading: false},
    optimization: {minimize: false, concatenateModules: false, splitChunks: false, runtimeChunk: false},
    module: {rules: [{test: /\.ts$/u, use: {loader: 'ts-loader', options: {
      transpileOnly: true,
      configFile: path.join(root, 'tsconfig.json'),
      compilerOptions: {module: 'esnext', moduleResolution: 'bundler', noEmit: false, sourceMap: false, allowImportingTsExtensions: false},
    }}}]},
    resolve: {extensions: ['.mjs', '.js', '.ts', '.json'], fullySpecified: false},
    plugins: [{apply(compiler) {
      compiler.hooks.compilation.tap(pluginName, (compilation, {normalModuleFactory}) => {
        for (const kind of ['javascript/auto', 'javascript/esm', 'javascript/dynamic']) {
          normalModuleFactory.hooks.parser.for(kind).tap(pluginName, parser => {
            parser.hooks.importCall.tap({name: pluginName, stage: -100}, () => {
              throw Error('Dynamic imports are not allowed in the synthetic pipeline graph');
            });
          });
        }
        webpack.NormalModule.getCompilationHooks(compilation).readResource.for(undefined)
          .tap({name: pluginName, stage: -100}, ({resourcePath}) => {
            const canonical = realpathSync(resourcePath);
            const file = relative(root, canonical);
            if (!(file === sourceEntry || file === 'v3-native/generation-store.mjs' || /^src\/.+\.ts$/u.test(file))) {
              throw Error(`Unexpected source in synthetic pipeline graph: ${file}`);
            }
            // Inventory the exact bytes handed to webpack/ts-loader, not a later source read.
            const bytes = readFileSync(canonical);
            const sha256 = digest(bytes);
            if (sources.has(file) && sources.get(file) !== sha256) throw Error(`Source changed during build: ${file}`);
            sources.set(file, sha256);
            return bytes;
          });
      });
      // Inspect the full compilation before any file is published.
      compiler.hooks.shouldEmit.tap(pluginName, () => false);
    }}],
  });
  try {
    const stats = await new Promise((resolve, reject) => compiler.run((error, result) => error ? reject(error) : resolve(result)));
    if (stats.hasErrors() || stats.hasWarnings()) throw Error(stats.toString({all: false, errors: true, warnings: true}));
    const {compilation} = stats;
    const assets = compilation.getAssets();
    if (compilation.chunks.size !== 1 || assets.length !== 1 || assets[0].name !== filename) {
      throw Error('Expected exactly one bundled ESM asset');
    }
    const builtins = new Set();
    for (const module of compilation.modules) {
      if (module instanceof webpack.RuntimeModule) continue;
      if (module instanceof webpack.ExternalModule && typeof module.request === 'string' && isBuiltin(module.request)) {
        builtins.add(module.request);
      } else if (!(module instanceof webpack.NormalModule) || !sources.has(relative(root, realpathSync(module.resource)))) {
        throw Error(`Unexpected module in synthetic pipeline graph: ${module.identifier()}`);
      }
    }
    const bytes = assets[0].source.buffer();
    return {bytes, graph: {
      version: 1,
      entry: sourceEntry,
      node: process.version,
      webpack: webpack.version,
      sources: [...sources.keys()].sort().map(file => ({file, sha256: sources.get(file)})),
      builtins: [...builtins].sort(),
      output: {file: filename, sha256: digest(bytes), bytes: bytes.length},
    }};
  } finally {
    await new Promise((resolve, reject) => compiler.close(error => error ? reject(error) : resolve()));
  }
}

const stage = stagePath(process.argv.slice(2));
const {bytes, graph} = await compile(stage);
mkdirSync(stage); // Exclusive creation; never replace, merge, or clean an earlier stage.
writeFileSync(path.join(stage, filename), bytes, {flag: 'wx'});
writeFileSync(path.join(stage, 'source-graph.json'), `${JSON.stringify(graph, null, 2)}\n`, {flag: 'wx'});
console.log(`Staged ${filename} and source-graph.json in ${stage}`);
