import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(globalIgnores(['built/']), {
  files: ['**/*.{js,mjs,cjs,ts,mts,cts}'],

  extends: [
    js.configs.recommended,
    tseslint.configs.strict,
  ],
});
