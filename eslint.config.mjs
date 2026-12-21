import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

// The Node globals the tests use; listed here because the `globals` package is not a dependency.
const nodeGlobals = Object.fromEntries(
  [
    'process',
    'Buffer',
    'global',
    'console',
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    'setImmediate',
    'clearImmediate',
    'queueMicrotask',
    'URL',
    'TextEncoder',
    'TextDecoder',
    'MessageChannel',
    'ReadableStream',
    'Request',
    'Response',
    'Headers',
  ].map((name) => [name, 'readonly']),
);

export default defineConfig(
  globalIgnores(['built/', 'vendor/']),
  {
    files: ['**/*.{js,mjs,cjs,ts,mts,cts}'],

    extends: [js.configs.recommended, tseslint.configs.strict],
  },
  {
    // The Electron checks stay CommonJS: they run under Electron, not under Node's test runner.
    files: ['test/**/*.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { ...nodeGlobals, require: 'readonly', module: 'readonly', __dirname: 'readonly' },
    },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    files: ['test/**/*.mts'],
    languageOptions: { sourceType: 'module', globals: nodeGlobals },
  },
);
