// Runs this mocha suite under node:test, which the nightly ss-maint bots use. `npm test` still runs mocha.
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

process.env.TS_NODE_PROJECT ??= 'test/tsconfig.json';
// The bots only need behaviour; `npm test` type-checks separately.
process.env.TS_NODE_TRANSPILE_ONLY ??= 'true';
// Transpiling file by file, TypeScript 6 asks for a rootDir that only matters for emitted files.
process.env.TS_NODE_IGNORE_DIAGNOSTICS ??= '5011';
// Mocha hooks read the test they run for from `this.currentTest`.
const eachHook = (hook) => (fn, options) =>
  hook((context) => fn.call({ currentTest: { title: context.name } }), options);
Object.assign(globalThis, {
  after,
  afterEach: eachHook(afterEach),
  before,
  beforeEach: eachHook(beforeEach),
  describe,
  it,
});
// Commands under test set an exit code. Mocha ignores it, but node:test would fail the file.
after(() => {
  process.exitCode = undefined;
});
register('ts-node/esm', pathToFileURL(`${process.cwd()}/`));
