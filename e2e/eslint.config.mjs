import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Standalone config for `pnpm e2e:lint` (run from this folder). The API's own eslint.config.mjs ignores `e2e/**`.
export default tseslint.config(
  { ignores: ['.stack/**', 'playwright-report/**', 'test-results/**', 'blob-report/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
    },
  },
  {
    // Type-aware rules where a forgotten `await` silently turns an assertion into a no-op
    files: ['tests/**/*.ts', 'lib/**/*.ts', 'stack/**/*.ts', 'playwright.config.ts'],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { arguments: false } }],
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      // Flakiness guards: wait for conditions (web-first assertions, locators), never for time
      'no-restricted-syntax': [
        'error',
        { selector: "CallExpression[callee.property.name='waitForTimeout']", message: 'Do not sleep: assert on the condition you are waiting for.' },
        { selector: "CallExpression[callee.property.name='pause']", message: 'Remove page.pause() before committing.' },
        { selector: "MemberExpression[property.name='only'][object.name='test']", message: 'Remove test.only before committing.' },
        { selector: "CallExpression[callee.object.name='test'][callee.property.name='only']", message: 'Remove test.only before committing.' },
      ],
    },
  },
);
