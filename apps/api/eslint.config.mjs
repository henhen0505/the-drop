import rootConfig from '../../eslint.config.mjs';

/**
 * Guards against the log-leak patterns found in BFD-1: an error's message can quote a request
 * body or SQL parameters, and a raw catch variable under any key other than err/error bypasses the
 * error serializer. Log `{ err }` and let utils/logger.ts serialize it.
 */
const LOGGER_CALL = "CallExpression[callee.object.name='logger']";

export default [
  ...rootConfig,
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: `${LOGGER_CALL} MemberExpression[property.name='message']`,
          message:
            'Do not log an error message in any form (argument, concatenation, template, property); log { err } instead.',
        },
        {
          selector: `${LOGGER_CALL} CallExpression[callee.name='String']`,
          message: 'Do not stringify an error into a log line; log { err } instead.',
        },
        {
          // `${err}` and err.toString() call Error.prototype.toString, which carries query params.
          selector: `${LOGGER_CALL} TemplateLiteral > Identifier[name=/^(e|err|error)$/]`,
          message: 'Do not interpolate an error into a log line; log { err } instead.',
        },
        {
          selector: `${LOGGER_CALL} CallExpression[callee.property.name='toString'][callee.object.name=/^(e|err|error)$/]`,
          message: 'Do not stringify an error into a log line; log { err } instead.',
        },
        {
          selector: `${LOGGER_CALL} > ObjectExpression > Property[key.name!=/^(err|error)$/][value.type='Identifier'][value.name=/^(e|err|error)$/]`,
          message: 'Log a caught error under the err (or error) key so the error serializer runs.',
        },
      ],
    },
  },
];
