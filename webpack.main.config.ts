import type { Configuration } from 'webpack';
import { rules } from './webpack.rules.ts';

/**
 * Forge 8 emits the Electron main-process bundle as index.cjs. The explicit
 * .cjs package entry keeps the CommonJS boundary unambiguous even though the
 * source package uses "type": "module"; no marker manifest or repair hook is
 * required.
 */
export const mainConfig: Configuration = {
  entry: './src/desktop/main.ts',
  target: 'electron-main',
  externals: {
    'node:sqlite': 'commonjs2 node:sqlite',
    electron: 'commonjs2 electron',
  },
  module: {
    rules,
  },
  resolve: {
    extensions: ['.js', '.ts', '.jsx', '.tsx', '.json'],
    extensionAlias: {
      '.ts': ['.ts', '.js'],
      '.js': ['.js', '.ts'],
    },
    fullySpecified: false,
  },
};
