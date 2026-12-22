/* eslint-disable camelcase */
import { Messages, SfError } from '@salesforce/core';
import { Flags } from '@salesforce/sf-plugins-core';
import { renderProvisionCsv, renderProvisionHuman } from '@syntax-syllogism/warden-core';
import type { ProvisionResult } from '@syntax-syllogism/warden-core';
import { RUN_MODE } from '../../userShared/orgPicklists.js';
import { confirmWithTimeout } from '../../userShared/prompting.js';
import { planProvisionRequest } from '../../userShared/provisionRequest.js';
import { outputFlags } from '../../userShared/outputFlags.js';
import {
  buildProvenance,
  captureProvisioningWrites,
  detectConnectedPackage,
  saveRun,
} from '../../userShared/orgWrites.js';
import {
  apiVersionFlag,
  assertInteractiveAllowed,
  csvListDelimiterFlag,
  dryRunFlag,
  flagWasSupplied,
  inputFormatFlag,
  interactiveFlag,
  requireFlagValue,
  requireTargetOrg,
  resolveFlagsInteractively,
  resolveOrgInteractively,
  targetOrgFlag,
  type InteractiveParse,
  type InteractivePrompt,
} from '../../userShared/targetFlags.js';
import {
  effectiveInputFormat,
  promptBoolean,
  promptExistingFile,
  promptInputFormatForPath,
  promptOptionalApiVersion,
  promptOptionalExistingFile,
  promptOptionalText,
  promptOrgAlias,
  promptOutputFormat,
  promptText,
} from '../../userShared/prompting.js';
import { rethrowLegacyPersonaDefinitionError, WardenCommand } from '../../wardenCommand.js';
import { applyProvisionWithAudit, insufficientLicenseError } from '../../userShared/provisionLedger.js';
import { createBaseVersionCheck } from '../../userShared/basePackageVersion.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@syntax-syllogism/warden', 'warden.provision');

export default class UserProvision extends WardenCommand<ProvisionResult> {
  public static readonly summary = messages.getMessage('summary');
  public static readonly description = messages.getMessage('description');
  public static readonly examples = messages.getMessages('examples');

  public static readonly flags = {
    ...WardenCommand.flags,
    'target-org': targetOrgFlag,
    'users-def': Flags.file({ exists: true, summary: messages.getMessage('flags.users-def.summary') }),
    'personas-def': Flags.file({
      exists: true,
      summary: messages.getMessage('flags.personas-def.summary'),
    }),
    'persona-source': Flags.string({
      options: ['file', 'org'] as const,
      summary: messages.getMessage('flags.persona-source.summary'),
    }),
    'related-def': Flags.file({
      exists: true,
      summary: messages.getMessage('flags.related-def.summary'),
    }),
    'external-id': Flags.string({
      aliases: ['match-field'],
      summary: messages.getMessage('flags.external-id.summary'),
    }),
    'input-format': inputFormatFlag,
    'csv-list-delimiter': csvListDelimiterFlag,
    'fuzzy-username': Flags.boolean({ default: false, summary: messages.getMessage('flags.fuzzy-username.summary') }),
    'no-prompt': Flags.boolean({ default: false, summary: messages.getMessage('flags.no-prompt.summary') }),
    'dry-run': dryRunFlag,
    'cleanup-on-failure': Flags.boolean({
      default: false,
      summary: messages.getMessage('flags.cleanup-on-failure.summary'),
      description: messages.getMessage('flags.cleanup-on-failure.description'),
    }),
    'fail-on-insufficient-license': Flags.boolean({
      default: false,
      summary: messages.getMessage('flags.fail-on-insufficient-license.summary'),
    }),
    'log-to-org': Flags.boolean({
      default: false,
      allowNo: true,
      summary: messages.getMessage('flags.log-to-org.summary'),
    }),
    'log-detail': Flags.string({
      options: ['summary', 'full'] as const,
      default: 'summary',
      summary: messages.getMessage('flags.log-detail.summary'),
    }),
    ...outputFlags,
    'api-version': apiVersionFlag,
    interactive: interactiveFlag,
  };

  // eslint-disable-next-line complexity
  public async run(): Promise<ProvisionResult> {
    const parsed = await this.parse(UserProvision);
    let { flags } = parsed;
    assertInteractiveAllowed(flags.interactive, !this.jsonEnabled());
    let context = this.resolveOutputContext(flags);
    if (flags.interactive) {
      const parsedInteractive = parsed as InteractiveParse<typeof flags>;
      // The interactive summary confirmation replaces the downstream operation gate.
      flags['no-prompt'] = true;
      const prompts: InteractivePrompt[] = [];
      if (!flagWasSupplied(parsedInteractive, flags, ['users-def'])) {
        prompts.push({ key: 'users-def', prompt: (): Promise<string> => promptExistingFile('Users definition file') });
      }
      if (!flagWasSupplied(parsedInteractive, flags, ['personas-def'])) {
        prompts.push({ key: 'personas-def', prompt: () => promptOptionalExistingFile('Personas definition file') });
      }
      if (!flagWasSupplied(parsedInteractive, flags, ['external-id'])) {
        prompts.push({ key: 'external-id', prompt: () => promptOptionalText('External ID field') });
      }
      prompts.push({
        key: 'input-format',
        prompt: (resolvedFlags) => promptInputFormatForPath(resolvedFlags['users-def']),
      });
      prompts.push({
        key: 'related-def',
        when: (resolvedFlags) => effectiveInputFormat(resolvedFlags) !== 'csv',
        prompt: () => promptOptionalExistingFile('Related record definition file'),
      });
      prompts.push({
        key: 'csv-list-delimiter',
        when: (resolvedFlags) => effectiveInputFormat(resolvedFlags) === 'csv',
        prompt: () => promptText('CSV list delimiter', ';'),
      });
      if (!flagWasSupplied(parsedInteractive, flags, ['fuzzy-username'])) {
        prompts.push({
          key: 'fuzzy-username',
          prompt: () => promptBoolean('Allow fuzzy usernames?', flags['fuzzy-username']),
        });
      }
      if (!flagWasSupplied(parsedInteractive, flags, ['dry-run'])) {
        prompts.push({ key: 'dry-run', prompt: () => promptBoolean('Dry run?', flags['dry-run']) });
      }
      if (!flagWasSupplied(parsedInteractive, flags, ['fail-on-insufficient-license'])) {
        prompts.push({
          key: 'fail-on-insufficient-license',
          prompt: () => promptBoolean('Fail when licenses are insufficient?', flags['fail-on-insufficient-license']),
        });
      }
      if (!flags['target-org']) flags['target-org'] = await resolveOrgInteractively(undefined, promptOrgAlias);
      prompts.push(
        { key: 'output', prompt: promptOutputFormat },
        { key: 'output-file', prompt: () => promptOptionalText('Output file path') },
        { key: 'api-version', prompt: () => promptOptionalApiVersion(flags['api-version']) }
      );
      const resolved = await resolveFlagsInteractively(parsedInteractive, prompts, {
        log: (message) => this.log(message),
        confirm: () => this.confirm({ message: 'Proceed with these values?' }),
        validate: (resolvedFlags) => {
          if (resolvedFlags['related-def'] && effectiveInputFormat(resolvedFlags) === 'csv') {
            throw new SfError(messages.getMessage('errorRelatedRequiresJson'));
          }
        },
      });
      flags = resolved.flags;
      if (!resolved.confirmed) {
        return { summary: { total: 0, created: 0, updated: 0, failed: 0, warnings: 0 }, users: [] };
      }
      context = this.resolveOutputContext(flags);
    }
    const targetOrg = requireTargetOrg(flags['target-org']);
    const usersPath = requireFlagValue(flags['users-def'], '--users-def');
    if (flags['related-def'] && effectiveInputFormat(flags) === 'csv') {
      throw new SfError(messages.getMessage('errorRelatedRequiresJson'));
    }
    const logToOrg = flags['log-to-org'] === true;
    const logDetail = flags['log-detail'] === 'full' ? 'full' : 'summary';
    const conn = targetOrg.getConnection(flags['api-version'] ?? undefined);
    // Connected writes are intentionally composed around the core use case. Core remains
    // responsible for provisioning policy and DML; this adapter only observes successful
    // assignment inserts and persists optional audit records.
    const connectedPackage = flags['dry-run'] ? undefined : await detectConnectedPackage(conn);
    const capturedWrites = connectedPackage?.ledgerAvailable ? captureProvisioningWrites(conn) : undefined;

    if (flags['dry-run'] && flags['cleanup-on-failure']) {
      this.warn(messages.getMessage('warning.cleanupIgnoredInDryRun'));
    }
    const planned = await planProvisionRequest(
      capturedWrites?.connection ?? conn,
      {
        usersDef: usersPath,
        personasDef: flags['personas-def'],
        personaSource: flags['persona-source'] as 'file' | 'org' | undefined,
        relatedDef: flags['related-def'],
        externalId: flags['external-id'],
        inputFormat: flags['input-format'] as 'json' | 'csv' | undefined,
        csvListDelimiter: flags['csv-list-delimiter'],
        fuzzyUsername: flags['fuzzy-username'],
        cleanupOnFailure: flags['cleanup-on-failure'],
      },
      {
        relatedDefinitionRequiresJson: () => new SfError(messages.getMessage('errorRelatedRequiresJson')),
        invalidDefinition: (path, error) => messages.getMessage('errorInvalidJson', [path, error]),
        invalidPersonaDefinition: (error, personasPath) =>
          rethrowLegacyPersonaDefinitionError(
            error,
            personasPath,
            messages.getMessage('errorInvalidPersonaDefinition')
          ),
        personasWithoutDefinition: (identity) => messages.getMessage('errorPersonasWithoutDefinition', [identity]),
      }
    );
    const { core: plan, personasDoc: ledgerPersonasDoc, personaSourceLabel } = planned;
    if (plan.warnings.length > 0 && context.interactive) {
      await this.acknowledgeWarnings(plan.warnings, flags['no-prompt'] || Boolean(flags.interactive));
    }
    let runId: string | undefined;
    const checkBaseVersion = createBaseVersionCheck(conn, (message) => this.warn(message));
    if (logToOrg && connectedPackage?.runAvailable) {
      await checkBaseVersion();
      const provenance = buildProvenance({
        definitionPath: flags['personas-def'] ?? usersPath,
      });
      runId = await saveRun(
        conn,
        {
          wdn_Mode__c: RUN_MODE.Apply,
          wdn_Scope__c: [usersPath, flags['personas-def']].filter(Boolean).join(', '),
          wdn_Planned_Count__c: 0,
          wdn_Applied_Count__c: 0,
          wdn_Error_Count__c: 0,
          wdn_Source_System__c: provenance.sourceSystem,
          wdn_Cli_Version__c: provenance.cliVersion,
          wdn_Invoking_User__c: provenance.invokingUser,
          wdn_Ci_Job__c: provenance.ciJob,
          wdn_Definition_Path__c: provenance.definitionPath,
          wdn_Definition_Sha__c: provenance.definitionSha,
        },
        (message) => this.warn(message)
      );
    }
    const getMessage = messages.getMessage.bind(messages);
    const output = flags['dry-run']
      ? plan.preview
      : await applyProvisionWithAudit(conn, plan, {
          capture: capturedWrites ?? (runId ? captureProvisioningWrites(conn) : undefined),
          ledgerAvailable: connectedPackage?.ledgerAvailable,
          personasDoc: ledgerPersonasDoc,
          run: runId ? { id: runId, logDetail } : undefined,
          warn: (message) => this.warn(message),
          checkBaseVersion,
          getMessage,
        });

    const result = { ...output, personaSource: personaSourceLabel };
    const csv = renderProvisionCsv(output);
    if (!context.jsonOutput) {
      this.warnUserFailures(output);
      this.warnLicenseShortfalls(output);
    }
    await this.emitResult(context, {
      result,
      csv,
      human: renderProvisionHuman(output, personaSourceLabel, messages.getMessage.bind(messages)),
    });
    if (output.summary.failed > 0) process.exitCode = 1;
    if (flags['fail-on-insufficient-license']) {
      const error = insufficientLicenseError(output, getMessage, SfError);
      if (error) throw error;
    }
    return result;
  }

  private async acknowledgeWarnings(warnings: string[], noPrompt: boolean): Promise<void> {
    for (const warning of warnings) this.warn(warning);
    if (noPrompt) return;
    const { confirmed } = await confirmWithTimeout(
      (message) => this.confirm({ message }),
      messages.getMessage('promptWarningsContinue')
    );
    if (!confirmed) {
      this.warn(messages.getMessage('warningPromptTimeout'));
      throw new SfError(messages.getMessage('errorPromptDeclined'));
    }
  }

  private warnUserFailures(output: ProvisionResult): void {
    for (const user of output.users) {
      if (user.errors.length > 0)
        this.warn(messages.getMessage('warningUserFailed', [user.key, user.errors.join('; ')]));
    }
  }

  private warnLicenseShortfalls(output: ProvisionResult): void {
    for (const license of output.licenses ?? []) {
      if (license.shortfall > 0)
        this.warn(messages.getMessage('warningInsufficientLicense', [license.licenseName, license.shortfall]));
    }
  }
}
