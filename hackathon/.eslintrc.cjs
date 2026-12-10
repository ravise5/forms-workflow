// The hackathon services are a separate Node package; they extend the repository's rules.
module.exports = {
  env: { node: true, browser: false, es2022: true },
  rules: {
    'max-len': ['error', { code: 140, ignoreStrings: true, ignoreTemplateLiterals: true }],
    'import/prefer-default-export': 'off',
    // the laptop demo imports the runtime package (packages/workflow-runtime) by path, so
    // `npm start` needs nothing installed; the Lambdas use its package name
    'import/no-relative-packages': 'off',
  },
};
