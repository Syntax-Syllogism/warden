// Mocha starts the ts-node loader in a child process. Load the test types there.
process.env.TS_NODE_PROJECT ??= 'test/tsconfig.json';

module.exports = {
  require: ['ts-node/register'],
  'watch-extensions': 'ts',
  recursive: true,
  reporter: 'spec',
  timeout: 600000,
  'node-option': ['loader=ts-node/esm'],
};
