import { realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Messages, SfError } from '@salesforce/core';
import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { prepareInstructions } from '../../../agents/instructions.js';
import { installSkill } from '../../../agents/skills.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@syntax-syllogism/warden', 'warden.agents.install');

type InstallResult = { instructionsPath: string; skill: string };

export default class AgentsInstall extends SfCommand<InstallResult> {
  public static readonly summary = messages.getMessage('summary');
  public static readonly description = messages.getMessage('description');
  public static readonly examples = messages.getMessages('examples');

  public static readonly flags = {
    agent: Flags.string({ summary: messages.getMessage('flags.agent.summary') }),
    directory: Flags.string({ summary: messages.getMessage('flags.directory.summary') }),
    yes: Flags.boolean({ summary: messages.getMessage('flags.yes.summary') }),
  };

  public async run(): Promise<InstallResult> {
    const { flags } = await this.parse(AgentsInstall);
    if (flags.agent !== undefined && !/^(?:[a-z0-9][a-z0-9-]*|\*)$/.test(flags.agent)) {
      throw new SfError('Pass one skills CLI agent ID such as codex, or quote "*" to select all agents.');
    }
    if (flags.directory === '') throw new SfError('Pass a project path to --directory.');
    const requested = resolve(flags.directory ?? process.cwd());
    let directory: string | undefined;
    try {
      const canonical = await realpath(requested);
      if ((await stat(canonical)).isDirectory()) directory = canonical;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) {
        throw error;
      }
    }
    if (!directory) {
      throw new SfError(
        `The project path must exist and be a directory: ${requested}. Pass an existing directory to --directory.`
      );
    }
    const instructionsPath = join(directory, 'AGENTS.md');
    const writeInstructions = await prepareInstructions(instructionsPath);

    try {
      await installSkill(directory, { agent: flags.agent, yes: flags.yes, json: this.jsonEnabled() });
    } catch (error) {
      throw new SfError(`Warden skill installation did not complete. AGENTS.md was left unchanged. ${String(error)}`);
    }

    try {
      await writeInstructions();
    } catch (error) {
      throw new SfError(
        `The Warden skill is installed, but AGENTS.md setup failed. Fix the issue and rerun setup. ${String(error)}`
      );
    }
    this.log(`Installed the Warden skill and configured ${instructionsPath}.`);
    return { instructionsPath, skill: 'warden' };
  }
}
