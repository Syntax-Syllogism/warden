import salesforce from '@salesforce/dev-scripts/sfEslintConfig';
import sfPlugin from 'eslint-plugin-sf-plugin';

export default [
  ...salesforce,
  ...sfPlugin.configs.recommended,
  { rules: { 'header/header': 'off' } },
  {
    files: ['src/commands/**/*.ts'],
    // WardenCommand extends SfCommand and preserves Warden's shared JSON and error behavior.
    rules: { 'sf-plugin/only-extend-SfCommand': 'off' },
  },
];
