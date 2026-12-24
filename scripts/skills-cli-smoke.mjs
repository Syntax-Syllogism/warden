import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skillsSource = readFileSync(join(repo, 'src', 'agents', 'skills.ts'), 'utf8');
const versionMatch = /export const skillsVersion = '([^']+)'/.exec(skillsSource);
assert.ok(versionMatch, 'Could not read skillsVersion from src/agents/skills.ts');
const skillsVersion = versionMatch[1];

const args = process.argv.slice(2).filter((arg) => arg !== '--');
const unknownArgs = args.filter((arg) => arg !== '--candidate');
assert.equal(unknownArgs.length, 0, `Unknown arguments: ${unknownArgs.join(' ')}`);
const candidateMode = args.includes('--candidate');

const verified = JSON.parse(
  readFileSync(join(repo, 'test', 'commands', 'warden', 'fixtures', 'skills-cli-verified.json'), 'utf8')
);
if (!candidateMode) {
  assert.equal(
    verified.verifiedVersion,
    skillsVersion,
    `skillsVersion (${skillsVersion}) differs from verifiedVersion (${verified.verifiedVersion}). Run "node scripts/skills-cli-smoke.mjs --candidate" (or "yarn test:skills-cli-smoke --candidate") to verify the candidate, check interactive cancellation in a terminal, and update test/commands/warden/fixtures/skills-cli-verified.json.`
  );
}

const skillSourceDir = join(repo, 'skills');
const expectedSkillMd = readFileSync(join(skillSourceDir, 'warden', 'SKILL.md'), 'utf8');
const tempProject = mkdtempSync(join(tmpdir(), 'warden-skills-smoke-'));
const gitignorePath = join(tempProject, '.gitignore');
const initialGitignore = 'node_modules/\n';
writeFileSync(gitignorePath, initialGitignore, 'utf8');

const runAdd = () => {
  const result = spawnSync(
    'npx',
    [
      '--yes',
      `skills@${skillsVersion}`,
      'add',
      skillSourceDir,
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
    {
      cwd: tempProject,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    }
  );
  assert.equal(result.error, undefined, result.error?.stack);
  assert.equal(result.status, 0, `skills@${skillsVersion} exited ${result.status}:\n${result.stdout}\n${result.stderr}`);
  const parsed = JSON.parse(result.stdout);
  assert.ok(Array.isArray(parsed), `Expected JSON array on stdout, got: ${result.stdout}`);
  const entry = parsed.find((item) => item && item.name === 'warden');
  assert.ok(entry, `Expected warden entry in JSON output: ${result.stdout}`);
  assert.equal(entry.status, 'installed', `Expected status "installed", got: ${JSON.stringify(entry)}`);
};

try {
  runAdd();
  const installedSkillMd = join(tempProject, '.agents', 'skills', 'warden', 'SKILL.md');
  assert.equal(readFileSync(installedSkillMd, 'utf8'), expectedSkillMd, 'Installed SKILL.md does not match bundle');
  assert.equal(existsSync(join(tempProject, 'skills-lock.json')), false, 'skills-lock.json should not be created');
  assert.equal(readFileSync(gitignorePath, 'utf8'), initialGitignore, '.gitignore should not be modified');

  // Rerun in the same project to confirm idempotency.
  runAdd();
  assert.equal(readFileSync(installedSkillMd, 'utf8'), expectedSkillMd, 'SKILL.md changed on rerun');
  assert.equal(existsSync(join(tempProject, 'skills-lock.json')), false, 'skills-lock.json appeared on rerun');
  assert.equal(readFileSync(gitignorePath, 'utf8'), initialGitignore, '.gitignore changed on rerun');

  if (candidateMode && verified.verifiedVersion !== skillsVersion) {
    console.log(
      `skills@${skillsVersion} candidate smoke check passed. Verify interactive cancellation in a terminal, then update verifiedVersion from ${verified.verifiedVersion} to ${skillsVersion} in test/commands/warden/fixtures/skills-cli-verified.json.`
    );
  } else {
    console.log(`skills@${skillsVersion} smoke check passed.`);
  }
} finally {
  rmSync(tempProject, { recursive: true, force: true });
}
