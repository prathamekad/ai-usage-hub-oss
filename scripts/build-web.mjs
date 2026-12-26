import path from 'node:path';
import webpack from 'webpack';
import tailwindcssPostcss from '@tailwindcss/postcss';

const root = process.cwd();
const config = {
  mode: 'production',
  target: 'web',
  entry: path.join(root, 'src', 'web', 'renderer.tsx'),
  output: {
    path: path.join(root, 'web-dist'),
    filename: 'app.js',
    clean: true,
  },
  devtool: false,
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        exclude: /(node_modules|\.webpack)/,
        use: {
          loader: 'ts-loader',
          options: {
            transpileOnly: true,
            compilerOptions: {
              module: 'esnext',
              moduleResolution: 'bundler',
              jsx: 'react-jsx',
              isolatedModules: true,
              esModuleInterop: true,
              skipLibCheck: true,
              noEmit: false,
              allowImportingTsExtensions: false,
            },
          },
        },
      },
      {
        test: /\.css$/,
        use: [
          { loader: 'style-loader' },
          { loader: 'css-loader' },
          {
            loader: 'postcss-loader',
            options: {
              postcssOptions: {
                config: false,
                plugins: [tailwindcssPostcss({ base: root })],
              },
            },
          },
        ],
      },
      {
        test: /\.(woff2?|eot|ttf|otf)$/i,
        type: 'asset/inline',
      },
    ],
  },
  resolve: {
    extensions: ['.js', '.ts', '.jsx', '.tsx', '.css', '.json'],
    extensionAlias: {
      '.ts': ['.ts', '.tsx', '.js'],
      '.js': ['.js', '.ts', '.tsx'],
    },
    fullySpecified: false,
  },
  performance: { hints: false },
};

const result = await new Promise((resolve, reject) => {
  webpack(config, (error, stats) => {
    if (error) {
      reject(error);
      return;
    }
    if (!stats || stats.hasErrors()) {
      reject(new Error(stats?.toString({ colors: false, errors: true, warnings: false }) ?? 'web build failed'));
      return;
    }
    resolve(stats);
  });
});

console.log(
  result.toString({
    colors: false,
    assets: true,
    chunks: false,
    modules: false,
    entrypoints: false,
    warnings: true,
  }),
);
