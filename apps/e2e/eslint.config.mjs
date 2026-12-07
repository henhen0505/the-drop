import rootConfig from '../../eslint.config.mjs';

export default [
  ...rootConfig,
  {
    ignores: ['test-results/**', 'playwright-report/**', '.run/**'],
  },
];
