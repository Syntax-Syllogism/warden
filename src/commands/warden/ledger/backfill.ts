import { Flags } from '@salesforce/sf-plugins-core';
import { Messages } from '@salesforce/core';
import { backfillLedgerTargetApiNames, type LedgerBackfillResult } from '../../../userShared/ledgerBackfill.js';
import { apiVersionFlag, requireTargetOrg, targetOrgFlag } from '../../../userShared/targetFlags.js';
import { WardenCommand } from '../../../wardenCommand.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@syntax-syllogism/warden', 'warden.ledger.backfill');

export default class LedgerBackfill extends WardenCommand<LedgerBackfillResult> {
  public static readonly summary = messages.getMessage('summary');
  public static readonly description = messages.getMessage('description');
  public static readonly examples = messages.getMessages('examples');

  public static readonly flags = {
    ...WardenCommand.flags,
    'target-org': targetOrgFlag,
    'api-version': apiVersionFlag,
    'dry-run': Flags.boolean({
      summary: messages.getMessage('flags.dry-run.summary'),
      default: false,
    }),
  };

  public async run(): Promise<LedgerBackfillResult> {
    const { flags } = await this.parse(LedgerBackfill);
    const targetOrg = requireTargetOrg(flags['target-org']);
    const conn = targetOrg.getConnection(flags['api-version']);
    const result = await backfillLedgerTargetApiNames(conn, { dryRun: flags['dry-run'] });

    if (!this.jsonEnabled()) {
      const mode = result.dryRun ? 'Dry run' : 'Backfill complete';
      this.log(
        `${mode}: scanned ${result.scanned} row(s), matched ${result.matched}, updated ${result.updated}, unmatched ${result.unmatched.length}, failed ${result.failed.length}.`
      );
      if (result.unmatched.length > 0) {
        this.log(
          `Left blank (target not found): ${result.unmatched
            .map((row) => `${row.id} (${row.type}: ${row.targetId})`)
            .join(', ')}`
        );
      }
      if (result.failed.length > 0) {
        this.log(`Failed updates: ${result.failed.map((row) => `${row.id} (${row.error})`).join('; ')}`);
      }
    }

    if (result.failed.length > 0) {
      process.exitCode = 1;
    }

    return result;
  }
}
