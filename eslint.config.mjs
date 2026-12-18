import tseslint from '@typescript-eslint/eslint-plugin'
import tsParser from '@typescript-eslint/parser'

export default [
  {
    ignores: ['coverage/**', 'dist/**', 'logs/**', 'node_modules/**'],
  },
  {
    files: ['src/**/*.ts', 'tests/**/*.ts', 'prisma/**/*.ts', 'jest.config.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      '@typescript-eslint/no-wrapper-object-types': 'off',
      'no-console': ['error', { allow: ['warn', 'error'] }],
      // #985: a silent catch {} hides operational failures. Log at
      // debug/warn with context, or leave a comment on the line directly
      // above the catch explaining why it's intentionally a no-op.
      'no-empty': ['error', { allowEmptyCatch: false }],
      // #347: Flag wei-based amount math (parseInt/1e18) which assumes ERC-20 weights
      // but does not match Decimal(36,18) token amounts. Use amountToHumanUnits instead.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'BinaryExpression[operator="/"] > MemberExpression > Literal[value=18]',
          message:
            'Division by 1e18 assumes wei (ERC-20) but platform uses Decimal(36,18). Use amountToHumanUnits(amount, decimals) from rebalanceCost.ts instead.',
        },
        {
          selector:
            'CallExpression[callee.name="parseInt"][arguments.length=1]',
          message:
            'parseInt without radix is unsafe. For Decimal amounts use amountToHumanUnits(amount, decimals) from rebalanceCost.ts.',
        },
      ],
    },
  },
]
