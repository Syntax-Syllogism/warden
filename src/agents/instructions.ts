import { constants } from 'node:fs';
import { chmod, lstat, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const start = '<!-- warden:agents:start -->';
const end = '<!-- warden:agents:end -->';
const instructions = [
  start,
  '## Salesforce user access with Warden',
  '',
  '- Pass an explicit `--target-org <alias>` and check command flags with `sf warden <command> --help`.',
  '- Use `sf warden access` and `sf warden diff` to inspect access. Use `sf warden snapshot` to save a restore point.',
  '- Preview access changes with `--dry-run` and review the plan before applying it.',
  '- Load the `warden` skill for examples, supported inputs, and failure handling.',
  end,
];

type InstructionsFile = { text: string; mode: number; ino: number; dev: number };

async function readInstructions(path: string): Promise<InstructionsFile | undefined> {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error(`${path} must be a regular file. Move or resolve it before retrying.`);

  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const { mode, ino, dev } = await file.stat();
    if (ino !== entry.ino || dev !== entry.dev) throw new Error(`${path} changed while being opened. Retry setup.`);
    const bytes = await file.readFile();
    try {
      return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), mode, ino, dev };
    } catch (cause) {
      throw new Error(`${path} is not valid UTF-8. Save it as UTF-8 before retrying.`, { cause });
    }
  } finally {
    await file.close();
  }
}

function renderInstructions(text: string): string {
  const newline = text.match(/\r?\n/)?.[0] ?? '\n';
  const block = instructions.join(newline);
  const starts = text.split(start).length - 1;
  const ends = text.split(end).length - 1;
  if (starts === 0 && ends === 0) {
    const hasBody = text.length > 0 && text !== '\uFEFF';
    const separator =
      hasBody && !text.endsWith(newline + newline) ? (text.endsWith('\n') ? newline : newline.repeat(2)) : '';
    return text + separator + block + newline;
  }

  const opening = /^[ \t\uFEFF]*<!-- warden:agents:start -->[ \t]*$/m.exec(text);
  const closing = /^[ \t]*<!-- warden:agents:end -->[ \t]*$/m.exec(text);
  if (starts !== 1 || ends !== 1 || !opening || !closing || opening.index >= closing.index) {
    throw new Error('AGENTS.md has malformed or duplicate Warden markers. Repair the Warden block before retrying.');
  }
  const index = opening[0].startsWith('\uFEFF') ? opening.index + 1 : opening.index;
  return text.slice(0, index) + block + text.slice(closing.index + closing[0].length);
}

export async function prepareInstructions(path: string): Promise<() => Promise<void>> {
  const original = await readInstructions(path);
  const prepared = renderInstructions(original?.text ?? '');
  return async () => {
    const current = await readInstructions(path);
    const text = current?.text === original?.text ? prepared : renderInstructions(current?.text ?? '');
    if (text === current?.text) return;

    const tempDirectory = await mkdtemp(join(dirname(path), '.warden-agents-'));
    const temporaryFile = join(tempDirectory, 'AGENTS.md');
    try {
      await writeFile(temporaryFile, text, { flag: 'wx' });
      if (current) await chmod(temporaryFile, current.mode & 0o7777);
      const latest = await readInstructions(path);
      if (!isDeepStrictEqual(latest, current)) {
        throw new Error(`${path} changed while preparing the write. Retry setup.`);
      }
      await rename(temporaryFile, path);
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  };
}
