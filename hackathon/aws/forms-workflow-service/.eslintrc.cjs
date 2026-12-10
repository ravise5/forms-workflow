// Linted with the repository's rules (hackathon/.eslintrc.cjs). In its own repository, use the
// consumer template's ESLint setup instead.
module.exports = {
  env: { node: true, mocha: true },
  rules: {
    // the consumer template's for...of loops
    'no-restricted-syntax': 'off',
    // resolved from this folder's node_modules after `npm install`
    'import/no-unresolved': ['error', { ignore: ['^@aemformssubmission/', '^@forms-workflow/', '^@adobe/', '^@aws-sdk/', '^sinon$'] }],
  },
};
