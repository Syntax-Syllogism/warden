import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';

const require = createRequire(import.meta.url);
type QuarantineResult = { adapter: string; names: string[]; escaped: string[]; count: number; grep?: string };
const { readQuarantine } = require('../../scripts/quarantine.cjs') as {
  readQuarantine: (path: string, adapter: string) => QuarantineResult;
};

describe('test quarantine helper', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'warden-quarantine-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const load = async (tests: Array<{ adapter: string; name: string }>) => {
    const path = join(directory, 'quarantine.json');
    await writeFile(path, JSON.stringify({ version: 1, tests }));
    return path;
  };

  it('filters by adapter and returns the skipped names', async () => {
    const path = await load([
      { adapter: 'mocha', name: 'suite flaky' },
      { adapter: 'node', name: 'suite node only' },
      { adapter: 'vitest', name: 'suite other adapter' },
    ]);
    const mocha = readQuarantine(path, 'mocha');
    const node = readQuarantine(path, 'node');

    expect(mocha.count).to.equal(1);
    expect(mocha.names).to.deep.equal(['suite flaky']);
    expect(node.count).to.equal(1);
    expect(node.names).to.deep.equal(['suite node only']);
    const pattern = new RegExp(mocha.grep as string);
    expect(pattern.test('suite flaky')).to.equal(false);
    expect(pattern.test('suite flaky too')).to.equal(true);
    expect(pattern.test('suite node only')).to.equal(true);
  });

  it('escapes regular expression characters in excluded names', async () => {
    const name = 'suite reads (a|b) [1] $x^ *+? {2} a.b \\ done';
    const path = await load([{ adapter: 'mocha', name }]);
    const { escaped, grep } = readQuarantine(path, 'mocha');
    expect(escaped).to.deep.equal([name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')]);
    const pattern = new RegExp(grep as string);
    expect(pattern.test(name)).to.equal(false);
    expect(pattern.test(name.replace('a.b', 'axb'))).to.equal(true);
  });

  it('returns an empty result when the file or list is missing', async () => {
    expect(readQuarantine(join(directory, 'missing.json'), 'mocha')).to.deep.equal({
      adapter: 'mocha',
      names: [],
      escaped: [],
      count: 0,
      grep: undefined,
    });
    const empty = readQuarantine(await load([]), 'node');
    expect(empty.count).to.equal(0);
    expect(empty.names).to.deep.equal([]);
    expect(empty.grep).to.equal(undefined);
  });
});
