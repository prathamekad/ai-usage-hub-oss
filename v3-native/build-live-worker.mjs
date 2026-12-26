// Build the live-only ESM entry. Do not use this artifact in sealed fixture mode.
// Usage: node v3-native/build-live-worker.mjs [absolute-output-directory]
import {mkdirSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {isBuiltin} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import webpack from 'webpack';

const root = fileURLToPath(new URL('../',import.meta.url));
const defaultOut = path.join(root,'v3-native','live-worker-dist');
const args = process.argv.slice(2);
const output = args[0] ?? defaultOut;
if (args.length > 1 || !path.isAbsolute(output)) throw new Error('Expected an absolute output directory');
const filename = 'worker.mjs';
const collectorRoot = path.join(root,'src','collectors')+path.sep;
const compiler = webpack({
  context:root, mode:'production', target:'node26', entry:'./v3-native/live-worker.mjs',
  cache:false, devtool:false, node:false,
  externalsPresets:{node:false}, externalsType:'module',
  externals:[({request},done)=>isBuiltin(request ?? '')
    ? done(null,request.startsWith('node:') ? request : `node:${request}`) : done()],
  experiments:{outputModule:true},
  output:{path:output, filename, module:true, chunkLoading:false},
  optimization:{minimize:false,concatenateModules:false,splitChunks:false,runtimeChunk:false},
  module:{rules:[{test:/\.ts$/u,include:collectorRoot,enforce:'pre',use:path.join(root,'v3-native','live-worker-sqlite-loader.cjs')},
    {test:/\.ts$/u,use:{loader:'ts-loader',options:{
    transpileOnly:true,configFile:path.join(root,'tsconfig.json'),
    compilerOptions:{module:'esnext',moduleResolution:'bundler',noEmit:false,sourceMap:false,allowImportingTsExtensions:false},
  }}}]},
  plugins:[
    new webpack.DefinePlugin({__AIUH_LIVE_SQLITE_POLICY__:true}),
    {apply(c){c.hooks.shouldEmit.tap('LiveWorker',()=>false);}},
  ],
});
let bytes;
try {
  const stats = await new Promise((resolve,reject)=>compiler.run((error,res)=>error?reject(error):resolve(res)));
  if (stats.hasErrors() || stats.hasWarnings()) throw new Error(stats.toString({all:false,errors:true,warnings:true}));
  const assets = stats.compilation.getAssets();
  if (stats.compilation.chunks.size!==1 || assets.length!==1 || assets[0].name!==filename) throw new Error('Expected one live worker asset');
  const {moduleGraph,modules} = stats.compilation;
  const externalSqlite = [...modules].find(m=>m instanceof webpack.ExternalModule && m.request==='node:sqlite');
  if (!externalSqlite) throw new Error('Missing expected app SQLite external');
  const bypass = [...moduleGraph.getIncomingConnections(externalSqlite)].map(edge=>edge.originModule?.resource)
    .filter(source=>String(source).startsWith(collectorRoot));
  if (bypass.length) throw new Error(`A collector bypassed the live SQLite policy: ${bypass.map(s=>path.relative(root,s)).join(', ')}`);
  bytes = assets[0].source.buffer();
} finally {
  await new Promise((resolve,reject)=>compiler.close(error=>error?reject(error):resolve()));
}
mkdirSync(output,{recursive:true});
if (path.resolve(output)===path.resolve(defaultOut)) {
  try { writeFileSync(path.join(output,'.gitignore'),'*\n',{flag:'wx'}); }
  catch (error) { if (error.code!=='EEXIST') throw error; }
}
const temp = path.join(output,`.live-worker-${randomUUID()}.tmp`);
try {
  writeFileSync(temp,bytes,{flag:'wx'});
  renameSync(temp,path.join(output,filename));
} finally { rmSync(temp,{force:true}); }
console.log(`Built ${path.join(output,filename)}`);
