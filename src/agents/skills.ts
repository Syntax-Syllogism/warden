import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const skill = 'warden';
export const skillsVersion = '1.11.0';
const skillSource = fileURLToPath(new URL('../../skills', import.meta.url));
const missingNpx = 'Install Node.js 22.20 or later with npm and make npx available on PATH, then retry.';

export type SkillsInstallOutcome =
  | { status: 'installed' }
  | { status: 'cancelled' }
  | { status: 'failed'; message: string }
  | { status: 'unconfirmed'; message: string };

type SkillsJsonEntry = {
  name?: unknown;
  status?: unknown;
  error?: unknown;
  reason?: unknown;
};

/** Parse the JSON array printed to stdout by `skills add --json`. */
export function parseSkillsJsonResult(stdout: string, expectedSkill: string): SkillsInstallOutcome {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {
      status: 'unconfirmed',
      message: 'The skills CLI did not return JSON confirmation. See its output above and retry.',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      status: 'unconfirmed',
      message: 'The skills CLI returned invalid JSON output. See its output above and retry.',
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      status: 'unconfirmed',
      message: 'The skills CLI did not return a JSON result array. See its output above and retry.',
    };
  }
  const entries = parsed.filter(
    (entry): entry is SkillsJsonEntry => typeof entry === 'object' && entry !== null && !Array.isArray(entry)
  );
  if (entries.some((entry) => entry.status === 'cancelled')) {
    return { status: 'cancelled' };
  }
  const match = entries.find((entry) => entry.name === expectedSkill);
  if (!match) {
    const failed = entries.find((entry) => entry.status === 'failed');
    if (failed) {
      const detail = typeof failed.error === 'string' && failed.error ? `: ${failed.error}` : '';
      return { status: 'failed', message: `The skills CLI reported failure${detail}.` };
    }
    return {
      status: 'unconfirmed',
      message: 'The skills CLI did not confirm installation. See its output above and retry.',
    };
  }
  if (match.status === 'installed') return { status: 'installed' };
  if (match.status === 'failed') {
    const detail = typeof match.error === 'string' && match.error ? `: ${match.error}` : '';
    return { status: 'failed', message: `The skills CLI failed to install the ${expectedSkill} skill${detail}.` };
  }
  const reason = typeof match.reason === 'string' && match.reason ? ` (${match.reason})` : '';
  return {
    status: 'unconfirmed',
    message: `The skills CLI did not confirm installation${reason}. See its output above and retry.`,
  };
}

/**
 * Fallback parser for interactive runs without --yes. skills@1.11.0 rejects
 * --json unless --yes is passed, and exits 0 when a terminal user declines.
 */
export function parseInteractiveOutput(output: string): { installed: boolean; cancelled: boolean } {
  const clean = stripVTControlCharacters(output);
  return {
    installed: /(?:^|\n)[◇o] +Installed 1 skill(?:\s|$)/.test(clean),
    cancelled: /(?:^|\n)[■x└—] +Installation cancelled(?:\s|$)/.test(clean),
  };
}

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
  const useJsonOutput = yes;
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
  if (useJsonOutput) args.push('--json');

  await new Promise<void>((complete, fail) => {
    const child = spawn(executable, args, { cwd: directory, stdio: ['inherit', 'pipe', 'inherit'], windowsHide: true });
    let stdout = '';
    let tail = '';
    let installed = false;
    let cancelled = false;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (useJsonOutput) {
        stdout += chunk;
        return;
      }
      (json ? process.stderr : process.stdout).write(chunk);
      const parsed = parseInteractiveOutput(tail + chunk);
      installed ||= parsed.installed;
      cancelled ||= parsed.cancelled;
      tail = (tail + chunk).slice(-160);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      fail(error.code === 'ENOENT' ? new Error(missingNpx, { cause: error }) : error);
    });
    child.once('close', (code, signal) => {
      if (cancelled || signal === 'SIGINT' || code === 130) {
        fail(new Error('Skill installation was cancelled.'));
        return;
      }
      if (signal) {
        fail(new Error(`The skills CLI was interrupted by ${signal}.`));
        return;
      }
      if (code !== 0) {
        fail(new Error(`The skills CLI exited with status ${String(code)}. See its output above and retry.`));
        return;
      }
      if (useJsonOutput) {
        const outcome = parseSkillsJsonResult(stdout, skill);
        if (outcome.status === 'installed') complete();
        else if (outcome.status === 'cancelled') fail(new Error('Skill installation was cancelled.'));
        else fail(new Error(outcome.message));
        return;
      }
      if (!installed) {
        fail(new Error('The skills CLI did not confirm installation. See its output above and retry.'));
        return;
      }
      complete();
    });
  });
}
