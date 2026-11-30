import { Messages } from '@salesforce/core';
import { expect } from 'chai';
import { renderLifecycleResult, renderMessages, type LifecycleResult } from '@syntax-syllogism/warden-core';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);

// Notice keys that warden-core's lifecycle renderer can request, per command bundle.
// `renderMessages(key)` falls back to the key itself for unknown keys, so the final
// assertion keeps this table honest when warden-core renames or drops a key.
const sharedLifecycleKeys = [
  'alreadyFrozen',
  'alreadyInactive',
  'deactivated',
  'frozen',
  'info.summary',
  'removedPermissionSet',
  'removedPermissionSetGroup',
  'removedPermissionSetLicense',
  'removedPublicGroupMember',
  'removedQueueMember',
  'skippedDeactivate',
  'skippedFreeze',
  'skippedPermissionSetGroups',
  'skippedPermissionSetLicenses',
  'skippedPermissionSets',
  'skippedProfileOwnedPermissionSets',
  'skippedPublicGroups',
  'skippedQueues',
  'snapshotWritten',
  'wouldDeactivate',
  'wouldFreeze',
  'wouldRemovePermissionSet',
  'wouldRemovePermissionSetGroup',
  'wouldRemovePermissionSetLicense',
  'wouldRemovePublicGroupMember',
  'wouldRemoveQueueMember',
];

const bundleKeys: Record<string, string[]> = {
  'warden.strip': [...sharedLifecycleKeys, 'alreadyAbsent', 'keptByOtherPersona'],
  'warden.freeze': ['alreadyFrozen', 'frozen', 'info.summary', 'wouldFreeze'],
  'warden.unfreeze': ['alreadyUnfrozen', 'info.summary', 'unfrozen', 'wouldUnfreeze'],
  'warden.snapshot': ['info.summary', 'snapshotWritten'],
  'warden.restore': [
    'activated',
    'addedPublicGroupMember',
    'addedQueueMember',
    'assignedPermissionSet',
    'assignedPermissionSetGroup',
    'assignedPermissionSetLicense',
    'info.summary',
    'unfrozen',
    'wouldActivate',
    'wouldAddPublicGroupMember',
    'wouldAddQueueMember',
    'wouldAssignPermissionSet',
    'wouldAssignPermissionSetGroup',
    'wouldAssignPermissionSetLicense',
    'wouldUnfreeze',
  ],
};

describe('warden-core message keys', () => {
  for (const [bundle, keys] of Object.entries(bundleKeys)) {
    it(`${bundle} defines every key warden-core can request`, () => {
      const messages = Messages.loadMessages('@syntax-syllogism/warden', bundle);
      const missing = keys.filter((key) => {
        try {
          messages.getMessage(key);
          return false;
        } catch {
          return true;
        }
      });
      expect(missing, `missing from messages/${bundle}.md`).to.deep.equal([]);
    });
  }

  it('only lists keys that warden-core still knows', () => {
    const unknown = [...new Set(Object.values(bundleKeys).flat())].filter((key) => renderMessages(key) === key);
    expect(unknown).to.deep.equal([]);
  });

  it('renders persona strip notices for shared and already-absent grants', () => {
    const messages = Messages.loadMessages('@syntax-syllogism/warden', 'warden.strip');
    const result = {
      summary: { total: 1, changed: 1, unchanged: 0, failed: 0 },
      users: [
        {
          key: 'Username:a@example.com',
          status: 'planned',
          actions: [],
          skipped: [
            { key: 'keptByOtherPersona', detail: 'Shared_PS (Shared) (kept by support)' },
            { key: 'alreadyAbsent', detail: 'Gone_PS' },
          ],
          warnings: [],
          errors: [],
        },
      ],
      warnings: [],
    } as unknown as LifecycleResult;
    const output = renderLifecycleResult(result, messages.getMessage.bind(messages));
    expect(output).to.contain('Kept Shared_PS (Shared) (kept by support).');
    expect(output).to.contain('Already absent: Gone_PS.');
  });
});
