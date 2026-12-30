import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

// Runs the mocha suite under node:test for the nightly maintenance bots. `npm test` uses mocha.
// It skips tests that the bots quarantined as flaky. Extra flags are passed to Node.
const require = createRequire(import.meta.url);
const { readQuarantine } = require('./quarantine.cjs');
const OPTIONS = ['--import', './test/node-test.mjs', '--test'];
const TESTS = ['test/**/*.test.ts'];
const QUARANTINE = '.ss-bot/quarantine.json';

const { names, count, escaped } = readQuarantine(QUARANTINE, 'node');
if (count > 0) {
  console.warn(`Quarantined node tests skipped (${count}): ${names.join(', ')} (see ${QUARANTINE})`);
}
const extraArgs = process.argv.slice(2).filter((arg) => arg !== '--quarantined-only');
const quarantinedOnly = process.argv.includes('--quarantined-only');
const patternOption = quarantinedOnly ? '--test-name-pattern' : '--test-skip-pattern';
// Node matches the full describe chain and test name.
const patterns = escaped.map((name) => `${patternOption}=^${name}$`);

if (!quarantinedOnly || patterns.length > 0) {
  // Node stops parsing options at the first test path.
  const result = spawnSync(process.execPath, [...OPTIONS, ...patterns, ...extraArgs, ...TESTS], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
