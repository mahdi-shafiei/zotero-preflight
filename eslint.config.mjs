// Rule 2 of the engineering standard: no function above complexity 10, and none longer than 50
// lines once blank lines and comments are left out. scripts/lint.sh runs this over every tracked
// JavaScript file outside tests/, and CI fails on any finding.
//
// There are no exceptions. Inline configuration is switched off, so an `eslint-disable` comment
// cannot excuse a function; the only way past a finding is to split it. That is the same decision
// tests/docstring-contract.test.js records against a baseline of tolerated findings.
export default [
  {
    ignores: ['tests/**', 'dist/**', 'tools/lint/node_modules/**']
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    linterOptions: {
      noInlineConfig: true
    },
    rules: {
      complexity: ['error', 10],
      'max-lines-per-function': ['error', { max: 50, skipBlankLines: true, skipComments: true }]
    }
  }
];
