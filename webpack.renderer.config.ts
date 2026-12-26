import webpack from 'webpack';
import type { Compiler, Configuration } from 'webpack';
import tailwindcssPostcss from '@tailwindcss/postcss';
import { nativeAddonRule, typescriptRule } from './webpack.rules.ts';
import { applyDevelopmentCsp } from './src/desktop/security.ts';

/**
 * Development-only document policy. A packaged build keeps the production CSP in
 * its HTML; a development build swaps in the development policy so hot reload can
 * reach its own loopback websocket without ever enabling eval.
 *
 * The rewrite runs at the last asset stage: html-webpack-plugin produces the HTML
 * after this config's plugin would see it under earlier stages.
 */
export class DevelopmentCspPlugin {
  apply(compiler: Compiler): void {
    if (compiler.options.mode !== 'development') return;
    compiler.hooks.thisCompilation.tap('DevelopmentCspPlugin', (compilation) => {
      compilation.hooks.processAssets.tap(
        { name: 'DevelopmentCspPlugin', stage: webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT },
        (assets) => {
          for (const [name, asset] of Object.entries(assets)) {
            if (!name.endsWith('.html')) continue;
            const html = asset.source().toString();
            const rewritten = applyDevelopmentCsp(html);
            if (rewritten !== html) compilation.updateAsset(name, new webpack.sources.RawSource(rewritten));
          }
        },
      );
    });
  }
}

export const rendererConfig: Configuration = {
  devtool: 'source-map',
  module: {
    rules: [
      // `assetRelocatorRule` is deliberately absent here: see webpack.rules.ts.
      nativeAddonRule,
      typescriptRule,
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
                plugins: [tailwindcssPostcss({ base: process.cwd() })],
              },
            },
          },
        ],
      },
      {
        test: /\.(woff2?|eot|ttf|otf)$/i,
        type: 'asset/resource',
        generator: {
          filename: 'fonts/[name][ext]',
        },
      },
    ],
  },
  plugins: [new DevelopmentCspPlugin()],
  resolve: {
    extensions: ['.js', '.ts', '.jsx', '.tsx', '.css', '.json'],
    extensionAlias: {
      '.ts': ['.ts', '.tsx', '.js'],
      '.js': ['.js', '.ts', '.tsx'],
    },
    fullySpecified: false,
  },
};
