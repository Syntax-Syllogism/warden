import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { installSkill, skillsVersion } from '../src/agents/skills.js';

const skillSource = fileURLToPath(new URL('../skills', import.meta.url));
const missingNpx = 'Install Node.js 22.20 or later with npm and make npx available on PATH, then retry.';
const baseArgs = [
  '--yes',
  `skills@${skillsVersion}`,
  'add',
  skillSource,
  '--skill',
  'warden',
  '--project',
  '--copy',
  '--no-lockfile',
  '--no-gitignore',
  '--no-config',
  '--no-telemetry',
];
const envNames = ['PATH', 'WARDEN_TEST_CALLS', 'WARDEN_TEST_MODE', 'WARDEN_TEST_NODE', 'WARDEN_TEST_STUB'];

function expectError(error: unknown, message: string): Error {
  expect(error, String(error)).to.be.instanceOf(Error);
  const failure = error as Error;
  expect(failure.name).to.equal('Error');
  expect(failure.message).to.equal(message);
  return failure;
}

async function expectFailure(promise: Promise<void>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).to.be.instanceOf(Error);
    return error as Error;
  }
  throw new Error('Expected installSkill to reject');
}

async function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`installSkill did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function captureWrites(run: () => Promise<void>): Promise<{ error: unknown; stdout: string; stderr: string }> {
  const stdoutDescriptor = Object.getOwnPropertyDescriptor(process, 'stdout');
  const stderrDescriptor = Object.getOwnPropertyDescriptor(process, 'stderr');
  let stdout = '';
  let stderr = '';
  const fakeStream = (append: (text: string) => void) =>
    ({
      write: (
        chunk: string | Uint8Array,
        encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
        callback?: (error?: Error | null) => void
      ) => {
        const encoding = typeof encodingOrCallback === 'string' ? encodingOrCallback : 'utf8';
        append(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(encoding));
        const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
        done?.();
        return true;
      },
    } as unknown as NodeJS.WriteStream);
  Object.defineProperty(process, 'stdout', {
    value: fakeStream((text) => {
      stdout += text;
    }),
    configurable: true,
    enumerable: stdoutDescriptor?.enumerable ?? true,
    writable: true,
  });
  Object.defineProperty(process, 'stderr', {
    value: fakeStream((text) => {
      stderr += text;
    }),
    configurable: true,
    enumerable: stderrDescriptor?.enumerable ?? true,
    writable: true,
  });
  let error: unknown;
  try {
    await run();
  } catch (caught) {
    error = caught;
  } finally {
    if (stdoutDescriptor) Object.defineProperty(process, 'stdout', stdoutDescriptor);
    if (stderrDescriptor) Object.defineProperty(process, 'stderr', stderrDescriptor);
  }
  return { error, stdout, stderr };
}

describe('warden skill installation', () => {
  let fixture: string;
  let project: string;
  let calls: string;
  let launcher: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
    fixture = realpathSync.native(mkdtempSync(join(tmpdir(), 'warden skills ')));
    project = join(fixture, 'project');
    mkdirSync(project);
    calls = join(fixture, 'calls.json');
    launcher = join(fixture, 'bin');
    mkdirSync(launcher);
    const stub = `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (process.env.WARDEN_TEST_CALLS) {
        fs.writeFileSync(process.env.WARDEN_TEST_CALLS, JSON.stringify({ cwd: process.cwd(), args }));
      }
      const mode = process.env.WARDEN_TEST_MODE || 'installed';
      const isJson = args.includes('--json');
      if (mode === 'installed') {
        console.log(isJson ? JSON.stringify([{ name: 'warden', status: 'installed' }]) : 'o  Installed 1 skill ----+');
        return;
      }
      if (mode === 'installed-split') {
        process.stdout.write('o  Installed 1 ski');
        setTimeout(() => process.stdout.write('ll ----+\\n'), 30);
        return;
      }
      if (mode === 'cancelled') {
        console.log(isJson ? JSON.stringify([{ name: 'warden', status: 'cancelled' }]) : '■  Installation cancelled');
        return;
      }
      if (mode === 'failed-json') {
        console.log(JSON.stringify([{ name: 'warden', status: 'failed', error: 'copy denied' }]));
        return;
      }
      if (mode === 'invalid-json') {
        console.log('not json at all');
        return;
      }
      if (mode === 'incomplete-json') {
        console.log('[]');
        return;
      }
      if (mode === 'unconfirmed') {
        console.log('nothing to see');
        return;
      }
      if (mode === 'exit-7') process.exit(7);
      if (mode === 'exit-130') process.exit(130);
      if (mode === 'signal') {
        process.kill(process.pid, 'SIGTERM');
        setTimeout(() => {}, 5000);
        return;
      }
      if (mode === 'sigint') {
        process.kill(process.pid, 'SIGINT');
        setTimeout(() => {}, 5000);
        return;
      }
      throw new Error('Unknown test mode: ' + mode);
    `;
    let stubPath: string;
    if (process.platform === 'win32') {
      const bin = join(launcher, 'node_modules', 'npm', 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(launcher, 'npx.cmd'), '@exit /b 99\r\n');
      stubPath = join(bin, 'npx-cli.js');
      writeFileSync(stubPath, stub);
    } else {
      stubPath = join(fixture, 'stub.cjs');
      writeFileSync(stubPath, stub);
      writeFileSync(join(launcher, 'npx'), '#!/bin/sh\nexec "$WARDEN_TEST_NODE" "$WARDEN_TEST_STUB" "$@"\n', {
        mode: 0o755,
      });
    }
    process.env.WARDEN_TEST_CALLS = calls;
    process.env.WARDEN_TEST_NODE = process.execPath;
    process.env.WARDEN_TEST_STUB = stubPath;
    process.env.PATH = launcher + delimiter + (savedEnv.PATH ?? '');
  });

  afterEach(() => {
    for (const name of envNames) {
      const value = savedEnv[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(fixture, { recursive: true, force: true });
  });

  function install(
    mode: string,
    options: { agent?: string; yes: boolean; json: boolean },
    directory = project
  ): Promise<void> {
    process.env.WARDEN_TEST_MODE = mode;
    return withTimeout(installSkill(directory, options), 5000);
  }

  function invocation(): { cwd: string; args: string[] } {
    return JSON.parse(readFileSync(calls, 'utf8')) as { cwd: string; args: string[] };
  }

  it('passes the bundled skill, copy flags and optional agent to the skills CLI', async () => {
    const withAgent = await captureWrites(() => install('installed', { agent: 'claude-code', yes: true, json: true }));
    expect(withAgent.error).to.equal(undefined);
    expect(withAgent.stdout).to.equal('');
    expect(withAgent.stderr).to.equal('');
    expect(invocation()).to.deep.equal({
      cwd: project,
      args: [...baseArgs, '--agent', 'claude-code', '--yes', '--json'],
    });

    const withoutAgent = await captureWrites(() => install('installed', { yes: true, json: true }));
    expect(withoutAgent.error).to.equal(undefined);
    expect(withoutAgent.stdout).to.equal('');
    expect(withoutAgent.stderr).to.equal('');
    expect(invocation()).to.deep.equal({ cwd: project, args: [...baseArgs, '--yes', '--json'] });
  });

  it('parses JSON install outcomes and reports each failure verbatim', async () => {
    const cases: Array<[string, string]> = [
      ['cancelled', 'Skill installation was cancelled.'],
      ['failed-json', 'The skills CLI failed to install the warden skill: copy denied.'],
      ['invalid-json', 'The skills CLI returned invalid JSON output. See its output above and retry.'],
      ['incomplete-json', 'The skills CLI did not confirm installation. See its output above and retry.'],
    ];
    for (const [mode, message] of cases) {
      // eslint-disable-next-line no-await-in-loop
      const captured = await captureWrites(() => install(mode, { yes: true, json: true }));
      expectError(captured.error, message);
      expect(captured.stdout).to.equal('');
      expect(captured.stderr).to.equal('');
      expect(invocation().args).to.deep.equal([...baseArgs, '--yes', '--json']);
    }
  });

  it('streams interactive output to stdout and accepts an installed confirmation split across chunks', async () => {
    const captured = await captureWrites(() => install('installed-split', { yes: false, json: false }));
    expect(captured.error).to.equal(undefined);
    expect(captured.stdout).to.equal('o  Installed 1 skill ----+\n');
    expect(captured.stderr).to.equal('');
    expect(invocation()).to.deep.equal({ cwd: project, args: baseArgs });
  });

  it('streams interactive output to stderr for JSON callers without --yes and reports cancellation', async () => {
    const captured = await captureWrites(() => install('cancelled', { yes: false, json: true }));
    expectError(captured.error, 'Skill installation was cancelled.');
    expect(captured.stdout).to.equal('');
    expect(captured.stderr).to.equal('■  Installation cancelled\n');
    expect(invocation()).to.deep.equal({ cwd: project, args: baseArgs });
  });

  it('requires an installed confirmation from interactive output', async () => {
    const captured = await captureWrites(() => install('unconfirmed', { yes: false, json: false }));
    expectError(captured.error, 'The skills CLI did not confirm installation. See its output above and retry.');
    expect(captured.stdout).to.equal('nothing to see\n');
    expect(captured.stderr).to.equal('');
  });

  it('reports exit statuses and treats exit 130 or a signal as interrupted installation', async () => {
    const cancelled = await captureWrites(() => install('exit-130', { yes: true, json: true }));
    expectError(cancelled.error, 'Skill installation was cancelled.');
    expect(cancelled.stdout).to.equal('');
    expect(cancelled.stderr).to.equal('');

    const failed = await captureWrites(() => install('exit-7', { yes: true, json: true }));
    expectError(failed.error, 'The skills CLI exited with status 7. See its output above and retry.');

    if (process.platform !== 'win32') {
      const interrupted = await captureWrites(() => install('signal', { yes: true, json: true }));
      expectError(interrupted.error, 'The skills CLI was interrupted by SIGTERM.');

      const sigint = await captureWrites(() => install('sigint', { yes: true, json: true }));
      expectError(sigint.error, 'Skill installation was cancelled.');
    }
  });

  it('explains missing npx guidance and propagates other spawn errors unchanged', async () => {
    process.env.PATH = fixture;
    const missing = await expectFailure(install('installed', { yes: true, json: true }));
    expectError(missing, missingNpx);
    if (process.platform !== 'win32') {
      expect(missing.cause).to.have.property('code', 'ENOENT');

      const npx = join(launcher, 'npx');
      writeFileSync(npx, '#!/bin/sh\nexit 0\n');
      chmodSync(npx, 0o644);
      process.env.PATH = launcher;
      const denied = await expectFailure(install('installed', { yes: true, json: true }));
      expectError(denied, 'spawn npx EACCES');
      expect(denied).to.have.property('code', 'EACCES');
      expect(denied.cause).to.equal(undefined);
    }
  });
});

describe('warden skill npx resolution on Windows', () => {
  const hostPlatform = process.platform;
  let fixture: string;
  let project: string;
  let calls: string;
  let savedEnv: Record<string, string | undefined>;
  let savedPlatform: PropertyDescriptor | undefined;

  const stub = `
    const fs = require('node:fs');
    fs.writeFileSync(process.env.WARDEN_TEST_CALLS, JSON.stringify({
      cwd: process.cwd(),
      args: process.argv.slice(2),
      script: process.argv[1],
      execPath: process.execPath,
      nodeWrapper: process.env.WARDEN_TEST_NODE_WRAPPER === '1',
    }));
    console.log(JSON.stringify([{ name: 'warden', status: 'installed' }]));
  `;

  beforeEach(() => {
    savedEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
    fixture = realpathSync.native(mkdtempSync(join(tmpdir(), 'warden npx ')));
    project = join(fixture, 'project');
    mkdirSync(project);
    calls = join(fixture, 'calls.json');
    process.env.WARDEN_TEST_CALLS = calls;
    process.env.WARDEN_TEST_NODE = process.execPath;
    savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });

  afterEach(() => {
    if (savedPlatform) Object.defineProperty(process, 'platform', savedPlatform);
    for (const name of envNames) {
      const value = savedEnv[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(fixture, { recursive: true, force: true });
  });

  function makeNpmDirectory(
    name: string,
    { npxCmd = true, script = true } = {}
  ): {
    directory: string;
    script: string;
  } {
    const directory = join(fixture, name);
    mkdirSync(directory, { recursive: true });
    if (npxCmd) writeFileSync(join(directory, 'npx.cmd'), '@exit /b 99\r\n');
    const scriptPath = join(directory, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    if (script) {
      mkdirSync(join(directory, 'node_modules', 'npm', 'bin'), { recursive: true });
      writeFileSync(scriptPath, stub);
    }
    return { directory, script: scriptPath };
  }

  function addNodeExecutable(directory: string): string {
    const node = join(directory, 'node.exe');
    if (hostPlatform === 'win32') {
      try {
        linkSync(process.execPath, node);
      } catch {
        copyFileSync(process.execPath, node);
      }
    } else {
      writeFileSync(node, '#!/bin/sh\nWARDEN_TEST_NODE_WRAPPER=1 exec "$WARDEN_TEST_NODE" "$@"\n', {
        mode: 0o755,
      });
    }
    return node;
  }

  function samePath(actual: string, expected: string): boolean {
    return hostPlatform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  }

  function readCalls(): {
    cwd: string;
    args: string[];
    script: string;
    execPath: string;
    nodeWrapper: boolean;
  } {
    return JSON.parse(readFileSync(calls, 'utf8')) as {
      cwd: string;
      args: string[];
      script: string;
      execPath: string;
      nodeWrapper: boolean;
    };
  }

  it('prefers node.exe from a quoted PATH directory that holds npx.cmd and the npm script', async () => {
    const missing = join(fixture, 'without npx');
    mkdirSync(missing);
    const broken = makeNpmDirectory('broken npm dir', { script: false });
    const npm = makeNpmDirectory('quoted npm dir');
    const node = addNodeExecutable(npm.directory);
    process.env.PATH = [missing, 'relative-bin', broken.directory, `"${npm.directory}"`].join(delimiter);

    await withTimeout(installSkill(project, { yes: true, json: true }), 5000);
    const invocation = readCalls();
    expect(invocation.cwd).to.equal(project);
    expect(invocation.args).to.deep.equal([...baseArgs, '--yes', '--json']);
    expect(samePath(invocation.script, npm.script)).to.equal(true);
    expect(samePath(invocation.execPath, hostPlatform === 'win32' ? node : process.execPath)).to.equal(true);
    expect(invocation.nodeWrapper).to.equal(hostPlatform !== 'win32');
  });

  it('falls back to the running node executable when node.exe is missing beside npx.cmd', async () => {
    const npm = makeNpmDirectory('npm without node');
    process.env.PATH = npm.directory;

    await withTimeout(installSkill(project, { yes: true, json: true }), 5000);
    const invocation = readCalls();
    expect(invocation.cwd).to.equal(project);
    expect(invocation.args).to.deep.equal([...baseArgs, '--yes', '--json']);
    expect(samePath(invocation.script, npm.script)).to.equal(true);
    expect(samePath(invocation.execPath, process.execPath)).to.equal(true);
    expect(invocation.nodeWrapper).to.equal(false);
  });

  it('skips invalid PATH entries and npm directories without a script before reporting missing npx', async () => {
    const missing = join(fixture, 'without npx');
    mkdirSync(missing);
    const scriptOnly = makeNpmDirectory('script without cmd', { npxCmd: false });
    const broken = makeNpmDirectory('broken npm dir', { script: false });
    process.env.PATH = [missing, 'relative-bin', broken.directory, scriptOnly.directory].join(delimiter);

    const error = await expectFailure(installSkill(project, { yes: true, json: true }));
    expectError(error, missingNpx);
    expect(existsSync(calls)).to.equal(false);
  });

  it('reports missing npx when PATH is unset', async () => {
    delete process.env.PATH;

    const error = await expectFailure(installSkill(project, { yes: true, json: true }));
    expectError(error, missingNpx);
    expect(existsSync(calls)).to.equal(false);
  });
});
