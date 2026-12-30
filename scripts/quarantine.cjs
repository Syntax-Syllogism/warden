const { existsSync, readFileSync } = require('node:fs');

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Read `.ss-bot/quarantine.json` and select entries for one test adapter.
 * Returns the raw names for reporting, regex-escaped names, and a mocha grep that excludes exactly those full titles.
 */
const readQuarantine = (path, adapter) => {
  const entries = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).tests : [];
  const names = entries.filter((entry) => entry.adapter === adapter).map(({ name }) => name);
  const escaped = names.map(escapeRegExp);
  return {
    adapter,
    names,
    escaped,
    count: names.length,
    grep: escaped.length > 0 ? `^(?!(?:${escaped.join('|')})$)` : undefined,
  };
};

module.exports = { readQuarantine, escapeRegExp };
