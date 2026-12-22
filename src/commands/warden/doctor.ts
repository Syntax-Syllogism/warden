import { Messages } from '@salesforce/core';
import { apiVersionFlag, requireTargetOrg, targetOrgFlag } from '../../userShared/targetFlags.js';
import { checkWriteAccessPreflight, type WriteAccessPreflightResult } from '../../userShared/sharingPreflight.js';
import { WardenCommand } from '../../wardenCommand.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@syntax-syllogism/warden', 'warden.doctor');

export default class Doctor extends WardenCommand<WriteAccessPreflightResult> {
  public static readonly summary = messages.getMessage('summary');
  public static readonly description = messages.getMessage('description');

  public static readonly flags = {
    ...WardenCommand.flags,
    'target-org': targetOrgFlag,
    'api-version': apiVersionFlag,
  };

  public async run(): Promise<WriteAccessPreflightResult> {
    const { flags } = await this.parse(Doctor);
    const targetOrg = requireTargetOrg(flags['target-org']);
    const conn = targetOrg.getConnection(flags['api-version']);
    const result = await checkWriteAccessPreflight(conn);

    if (!this.jsonEnabled()) {
      const label =
        result.status === 'ok'
          ? 'OK'
          : result.status === 'not-applicable'
          ? 'N/A'
          : result.status === 'unavailable'
          ? 'UNAVAILABLE'
          : 'ERROR';
      this.log(`[${label}] ${result.message}`);
      if (result.hint) this.log(result.hint);
    }

    if (result.status === 'missing-membership' || result.status === 'missing-group') {
      process.exitCode = 1;
    }

    return result;
  }
}
