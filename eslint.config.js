import neostandard from 'neostandard'

export default [
  ...neostandard({
    ignores: ['coverage/**', 'lcov.info']
  }),
  {
    languageOptions: {
      ecmaVersion: 2026
    }
  }
]
