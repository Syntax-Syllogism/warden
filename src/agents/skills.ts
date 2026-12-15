import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const skill = 'warden';
const skillsVersion = '1.11.0';
const skillSource = fileURLToPath(new URL('../../skills', import.meta.url));
const missingNpx = 'Install Node.js 22.20 or later with npm and make npx available on PATH, then retry.';

function npxInvocation(): { executable: string; prefix: string[] } {
  if (process.platform !== 'win32') return { executable: 'npx', prefix: [] };

  // npm's Windows distribution exposes npx.cmd. Launch its JavaScript entry
  // point directly so paths and flags pass through without cmd.exe parsing.
  for (const rawDirectory of (process.env.PATH ?? '').split(delimiter)) {
    const directory = rawDirectory.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(directory) || !existsSync(join(directory, 'npx.cmd'))) continue;
    const script = join(directory, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    if (existsSync(script)) {
      const node = join(directory, 'node.exe');
      return { executable: existsSync(node) ? node : process.execPath, prefix: [script] };
    }
  }
  throw new Error(missingNpx);
}

export async function installSkill(
  directory: string,
  { agent, yes, json }: { agent?: string; yes: boolean; json: boolean }
): Promise<void> {
  if (!existsSync(join(skillSource, skill, 'SKILL.md'))) {
    throw new Error('The bundled Warden skill is missing. Reinstall the Warden plugin and retry.');
  }
  const { executable, prefix } = npxInvocation();
  const args = [
    ...prefix,
    '--yes',
    `skills@${skillsVersion}`,
    'add',
    skillSource,
    '--skill',
    skill,
    '--project',
    '--copy',
    '--no-lockfile',
    '--no-gitignore',
    '--no-config',
    '--no-telemetry',
  ];
  if (agent) args.push('--agent', agent);
  if (yes) args.push('--yes');

  await new Promise<void>((complete, fail) => {
    const child = spawn(executable, args, { cwd: directory, stdio: ['inherit', 'pipe', 'inherit'], windowsHide: true });
    let tail = '';
    let installed = false;
    let cancelled = false;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      (json ? process.stderr : process.stdout).write(chunk);
      // The pinned CLI returns zero when a terminal user declines. Require
      // its install summary as well as a successful exit before writing.
      const output = stripVTControlCharacters(tail + chunk);
      installed ||= /(?:^|\n)[◇o] +Installed 1 skill(?:\s|$)/.test(output);
      cancelled ||= /(?:^|\n)[■x└—] +Installation cancelled(?:\s|$)/.test(output);
      tail = (tail + chunk).slice(-160);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      fail(error.code === 'ENOENT' ? new Error(missingNpx, { cause: error }) : error);
    });
    child.once('close', (code, signal) => {
      if (cancelled || signal === 'SIGINT' || code === 130) fail(new Error('Skill installation was cancelled.'));
      else if (signal) fail(new Error(`The skills CLI was interrupted by ${signal}.`));
      else if (code !== 0)
        fail(new Error(`The skills CLI exited with status ${String(code)}. See its output above and retry.`));
      else if (!installed)
        fail(new Error('The skills CLI did not confirm installation. See its output above and retry.'));
      else complete();
    });
  });
}
