import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'phone-beta/**',
      'dist-subscription/**',
      'phone-subscription/**',
      'coverage/**',
      'supabase/functions/*/**',
      '!supabase/functions/_shared/**',
      'supabase/functions/_shared/runtime.ts',
      'supabase/functions/tests/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}', 'supabase/functions/_shared/plan-schema/**/*.ts', 'vite.config.ts'],
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  }
);
