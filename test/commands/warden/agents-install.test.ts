import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from 'chai';
import { parseInteractiveOutput, parseSkillsJsonResult, skillsVersion } from '../../../src/agents/skills.js';

const opening = '<!-- warden:agents:start -->';
const closing = '<!-- warden:agents:end -->';
const repo = process.cwd();

describe('warden agents install', () => {
  let fixture: string;
  let project: string;
  let agents: string;
  let calls: string;
  let launcher: string;
  let preload: string;

  beforeEach(() => {
    // Windows runners hand out 8.3 temp paths, while the command reports the long form.
    fixture = realpathSync.native(mkdtempSync(join(tmpdir(), 'warden setup ')));
    project = join(fixture, 'target project');
    mkdirSync(project);
    agents = join(project, 'AGENTS.md');
    calls = join(fixture, 'npx.json');
    launcher = join(fixture, 'fake npm');
    mkdirSync(launcher);
    const stub = `
      const fs = require('node:fs');
      const path = require('node:path');
      const args = process.argv.slice(2);
      fs.writeFileSync(process.env.WARDEN_TEST_CALLS, JSON.stringify({ cwd: process.cwd(), args }));
      const mode = process.env.WARDEN_TEST_MODE;
      const isJson = args.includes('--json');
      if (mode === 'cancel') {
        if (isJson) {
          console.log(JSON.stringify([{ name: 'warden', status: 'cancelled' }]));
        } else {
          console.log('■  Installation cancelled');
        }
        process.exit(0);
      }
      if (mode === 'fail') process.exit(7);
      if (mode === 'exit-130') process.exit(130);
      if (mode === 'sigint') {
        process.kill(process.pid, 'SIGINT');
        setTimeout(() => {}, 5000);
        return;
      }
      if (mode === 'fail-json') {
        console.log(JSON.stringify([{ name: 'warden', status: 'failed', error: 'copy denied' }]));
        process.exit(0);
      }
      if (mode === 'malformed-json') {
        console.log('not json at all');
        process.exit(0);
      }
      if (mode === 'incomplete') {
        if (isJson) console.log('[]');
        process.exit(0);
      }
      if (mode === 'edit') fs.appendFileSync('AGENTS.md', 'Edited while skills ran\\r\\n');
      if (mode === 'block-write') fs.mkdirSync('AGENTS.md');
      const skill = args[args.indexOf('--skill') + 1];
      const agent = args[args.indexOf('--agent') + 1];
      const target = path.join(agent === 'claude-code' ? '.claude' : '.agents', 'skills', skill);
      fs.mkdirSync(target, { recursive: true });
      fs.copyFileSync(path.join(args[3], skill, 'SKILL.md'), path.join(target, 'SKILL.md'));
      if (isJson) {
        console.log(JSON.stringify([{ name: skill, status: 'installed', path: path.resolve(target), scope: 'project', agents: [agent || 'codex'], mode: 'copy' }]));
      } else {
        console.log('o  Installed 1 skill ----+');
      }
    `;
    if (process.platform === 'win32') {
      const npm = join(launcher, 'node_modules', 'npm', 'bin');
      mkdirSync(npm, { recursive: true });
      writeFileSync(join(launcher, 'npx.cmd'), '@exit /b 99\r\n');
      writeFileSync(join(npm, 'npx-cli.js'), stub);
    } else {
      writeFileSync(join(launcher, 'npx'), `#!/bin/sh\nexec "$WARDEN_TEST_NODE" "$WARDEN_TEST_STUB" "$@"\n`, {
        mode: 0o755,
      });
      writeFileSync(join(fixture, 'stub.cjs'), stub);
    }

    preload = join(fixture, 'no-org.mjs');
    writeFileSync(
      preload,
      `import { Org, Connection } from ${JSON.stringify(import.meta.resolve('@salesforce/core'))};
       const unexpected = () => { throw new Error('Agent setup must never access Salesforce'); };
       Org.create = Connection.create = unexpected;
       Org.prototype.getConnection = Connection.prototype.query = Connection.prototype.request = unexpected;`
    );
  });

  afterEach(() => rmSync(fixture, { recursive: true, force: true }));

  function run(args: string[], { cwd = project, mode = '', hasNpx = true } = {}) {
    const child = spawnSync(
      process.execPath,
      [
        '--loader',
        import.meta.resolve('ts-node/esm'),
        '--import',
        pathToFileURL(preload).href,
        join(repo, 'bin/dev.js'),
        ...args,
      ],
      {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          PATH: hasNpx ? launcher + delimiter + process.env.PATH : fixture,
          WARDEN_TEST_CALLS: calls,
          WARDEN_TEST_MODE: mode,
          WARDEN_TEST_NODE: process.execPath,
          WARDEN_TEST_STUB: join(fixture, 'stub.cjs'),
          TS_NODE_PROJECT: join(repo, 'tsconfig.json'),
          TS_NODE_TRANSPILE_ONLY: 'true',
          SF_DISABLE_LOG_FILE: 'true',
          FORCE_COLOR: '0',
          NODE_V8_COVERAGE: undefined,
        },
      }
    );
    expect(child.error, child.error?.stack).to.equal(undefined);
    return { status: child.status, stdout: child.stdout, output: child.stdout + child.stderr };
  }

  const command = ['warden', 'agents', 'install'];
  const unattended = [...command, '--agent', 'codex', '--yes'];

  it('matches the last smoke-verified skills CLI version', () => {
    const verified = JSON.parse(
      readFileSync(join(repo, 'test', 'commands', 'warden', 'fixtures', 'skills-cli-verified.json'), 'utf8')
    ) as { verifiedVersion: string };
    expect(skillsVersion).to.equal(verified.verifiedVersion);
  });

  it('parses skills CLI JSON outcomes and interactive fallback lines', () => {
    expect(parseSkillsJsonResult(JSON.stringify([{ name: 'warden', status: 'installed' }]), 'warden')).to.deep.equal({
      status: 'installed',
    });
    expect(parseSkillsJsonResult(JSON.stringify([{ name: 'warden', status: 'cancelled' }]), 'warden')).to.deep.equal({
      status: 'cancelled',
    });
    expect(
      parseSkillsJsonResult(JSON.stringify([{ name: 'warden', status: 'failed', error: 'boom' }]), 'warden')
    ).to.deep.equal({ status: 'failed', message: 'The skills CLI failed to install the warden skill: boom.' });
    expect(parseSkillsJsonResult('', 'warden').status).to.equal('unconfirmed');
    expect(parseSkillsJsonResult('{bad', 'warden').status).to.equal('unconfirmed');
    expect(parseSkillsJsonResult('[]', 'warden').status).to.equal('unconfirmed');
    expect(parseInteractiveOutput('o  Installed 1 skill ----+')).to.deep.equal({ installed: true, cancelled: false });
    expect(parseInteractiveOutput('■  Installation cancelled')).to.deep.equal({ installed: false, cancelled: true });
  });

  it('shows help without npx or org access', () => {
    const result = run([...command, '--help'], { hasNpx: false });
    expect(result.status, result.output).to.equal(0);
    expect(result.stdout).to.include('--directory').and.include('--agent').and.include('--yes');
    expect(existsSync(calls)).to.equal(false);
    expect(existsSync(agents)).to.equal(false);
  });

  it('installs from the bundle into an explicit project with spaces and reruns cleanly', () => {
    const args = [...unattended, '--directory', 'target project', '--json'];
    const first = run(args, { cwd: fixture });
    expect(first.status, first.output).to.equal(0);
    expect(JSON.parse(first.stdout)).to.have.nested.property('result.instructionsPath', agents);
    expect(JSON.parse(readFileSync(calls, 'utf8'))).to.deep.equal({
      cwd: project,
      args: [
        '--yes',
        'skills@1.11.0',
        'add',
        join(repo, 'skills'),
        '--skill',
        'warden',
        '--project',
        '--copy',
        '--no-lockfile',
        '--no-gitignore',
        '--no-config',
        '--no-telemetry',
        '--agent',
        'codex',
        '--yes',
        '--json',
      ],
    });
    const skill = join(project, '.agents', 'skills', 'warden', 'SKILL.md');
    expect(readFileSync(skill, 'utf8')).to.include('name: warden');
    const contents = readFileSync(agents, 'utf8');
    expect(contents.split(opening)).to.have.length(2);
    const second = run(args, { cwd: fixture });
    expect(second.status, second.output).to.equal(0);
    expect(readFileSync(agents, 'utf8')).to.equal(contents);
    expect(readFileSync(skill, 'utf8')).to.equal(readFileSync(join(repo, 'skills', 'warden', 'SKILL.md'), 'utf8'));
    expect(existsSync(join(fixture, 'AGENTS.md'))).to.equal(false);
  });

  it('refreshes only the Warden block and preserves CRLF, mode, and edits made while skills runs', () => {
    const before =
      '\uFEFF# Local guidance\r\n\r\n<!-- other:start -->\r\nUse the other tool.\r\n<!-- other:end -->\r\n\r\n';
    const after = '\r\n\r\n# Team instructions\r\n';
    writeFileSync(agents, before + opening + '\r\nOld Warden text\r\n' + closing + after);
    if (process.platform !== 'win32') chmodSync(agents, 0o640);
    const mode = statSync(agents).mode;

    const result = run(unattended, { mode: 'edit' });
    expect(result.status, result.output).to.equal(0);
    const contents = readFileSync(agents, 'utf8');
    expect(contents.startsWith(before + opening + '\r\n')).to.equal(true);
    expect(contents.endsWith(closing + after + 'Edited while skills ran\r\n')).to.equal(true);
    expect(contents.replaceAll('\r\n', '')).not.to.include('\n');
    expect(contents).not.to.include('Old Warden text');
    expect(statSync(agents).mode).to.equal(mode);
  });

  it('appends to existing instructions and passes interactive selection through to skills', () => {
    writeFileSync(agents, '# Local guidance');
    const result = run([...command, '--agent', 'claude-code']);
    expect(result.status, result.output).to.equal(0);
    const invocation = JSON.parse(readFileSync(calls, 'utf8')) as { args: string[] };
    expect(invocation.args.slice(-2)).to.deep.equal(['--agent', 'claude-code']);
    expect(readFileSync(agents, 'utf8').startsWith(`# Local guidance\n\n${opening}\n`)).to.equal(true);
    expect(existsSync(join(project, '.claude', 'skills', 'warden', 'SKILL.md'))).to.equal(true);
  });

  it('rejects invalid flags, malformed markers and invalid UTF-8 before invoking npx', () => {
    for (const [args, contents, error] of [
      [[...command, '--agent=--global'], '# Guidance', 'one skills CLI agent ID'],
      [unattended, opening, 'malformed or duplicate'],
      [unattended, `${opening}\n${closing}\n${opening}\n${closing}`, 'malformed or duplicate'],
      [unattended, Buffer.from([0xff]), 'not valid UTF-8'],
    ] as const) {
      writeFileSync(agents, contents);
      const result = run([...args]);
      expect(result.status, result.output).to.not.equal(0);
      expect(result.output).to.include(error);
      expect(existsSync(calls)).to.equal(false);
      expect(readFileSync(agents)).to.deep.equal(typeof contents === 'string' ? Buffer.from(contents) : contents);
    }
  });

  it('explains invalid project paths before invoking npx', () => {
    writeFileSync(join(fixture, 'file.txt'), 'Not a project');
    for (const path of ['missing project', 'file.txt', join('file.txt', 'child')]) {
      const result = run([...unattended, '--directory', path], { cwd: fixture });
      expect(result.status, result.output).to.not.equal(0);
      expect(result.output)
        .to.include('The project path must exist and be a directory')
        .and.include(join(fixture, path))
        .and.include('Pass an existing directory to --directory');
      expect(result.output).not.to.match(/ENOENT|ENOTDIR/);
    }
    expect(existsSync(calls)).to.equal(false);
    expect(existsSync(join(fixture, 'AGENTS.md'))).to.equal(false);
  });

  it('leaves instructions alone on missing npx, cancellation, failure or unconfirmed install, then retries', () => {
    writeFileSync(agents, '# Keep this\n');
    const failureCases: Array<[readonly string[], { mode?: string; hasNpx?: boolean }, string]> = [
      [unattended, { hasNpx: false }, 'make npx available on PATH'],
      [unattended, { mode: 'cancel' }, 'installation was cancelled'],
      [[...command, '--agent', 'claude-code'], { mode: 'cancel' }, 'installation was cancelled'],
      [unattended, { mode: 'exit-130' }, 'installation was cancelled'],
      [unattended, { mode: 'fail' }, 'exited with status 7'],
      [unattended, { mode: 'fail-json' }, 'failed to install the warden skill: copy denied'],
      [unattended, { mode: 'malformed-json' }, 'invalid JSON output'],
      [unattended, { mode: 'incomplete' }, 'did not confirm installation'],
    ];
    if (process.platform !== 'win32') {
      failureCases.push([unattended, { mode: 'sigint' }, 'installation was cancelled']);
    }
    for (const [args, options, error] of failureCases) {
      const result = run([...args], options);
      expect(result.status, result.output).to.not.equal(0);
      expect(result.output).to.include(error).and.include('AGENTS.md was left unchanged');
      expect(readFileSync(agents, 'utf8')).to.equal('# Keep this\n');
      if (!args.includes('--yes') && options.mode === 'cancel') {
        const invocation = JSON.parse(readFileSync(calls, 'utf8')) as { args: string[] };
        expect(invocation.args).to.not.include('--json');
      }
    }
    const result = run(unattended);
    expect(result.status, result.output).to.equal(0);
    expect(readFileSync(agents, 'utf8').split(opening)).to.have.length(2);
  });

  it('reports a write failure after skill installation and finishes on retry', () => {
    const first = run(unattended, { mode: 'block-write' });
    expect(first.status, first.output).to.not.equal(0);
    expect(first.output).to.include('The Warden skill is installed, but AGENTS.md setup failed.');
    expect(existsSync(join(project, '.agents', 'skills', 'warden', 'SKILL.md'))).to.equal(true);
    rmSync(agents, { recursive: true });
    const retry = run(unattended);
    expect(retry.status, retry.output).to.equal(0);
    expect(readFileSync(agents, 'utf8').split(opening)).to.have.length(2);
  });
});
