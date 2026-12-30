const { readQuarantine } = require('./scripts/quarantine.cjs');

// Skip tests that the nightly maintenance bots quarantined as flaky.
const QUARANTINE = '.ss-bot/quarantine.json';
const { names, count, grep } = readQuarantine(QUARANTINE, 'mocha');
if (count > 0) {
  console.warn(`Quarantined mocha tests skipped (${count}): ${names.join(', ')} (see ${QUARANTINE})`);
}

// Mocha starts the ts-node loader in a child process. Load the test types there.
process.env.TS_NODE_PROJECT ??= 'test/tsconfig.json';

module.exports = {
  require: ['ts-node/register'],
  'watch-extensions': 'ts',
  recursive: true,
  reporter: 'spec',
  timeout: 600000,
  'node-option': ['loader=ts-node/esm'],
  ...(grep && { grep }),
};
