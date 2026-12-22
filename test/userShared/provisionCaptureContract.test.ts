import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Connection } from '@salesforce/core';
import { expect } from 'chai';
import { captureProvisioningWrites } from '../../src/userShared/orgWrites.js';
import { applyProvisionWithAudit } from '../../src/userShared/provisionLedger.js';
import { applyProvisionRequest, planProvisionRequest } from '../../src/userShared/provisionRequest.js';
import { installedWardenBaseTooling } from '../fixtures/wardenBaseTooling.js';

const username = 'audit-contract@example.test';
const userId = '005000000000001AAA';
const permissionSetId = '0PS000000000001AAA';
const permissionSetGroupId = '0PG000000000001AAA';
const publicGroupId = '00G000000000001AAA';
const queueId = '00G000000000002AAA';
const groups = [
  { Id: publicGroupId, DeveloperName: 'Support_Users', Name: 'Support Users', Type: 'Regular' },
  { Id: queueId, DeveloperName: 'Support_Queue', Name: 'Support Queue', Type: 'Queue' },
];

const rowsByObject: Record<string, Array<Record<string, unknown>>> = {
  user: [{ Id: userId, Username: username, IsActive: true }],
  permissionset: [{ Id: permissionSetId, Name: 'Support_Permissions', Label: 'Support Permissions' }],
  permissionsetgroup: [{ Id: permissionSetGroupId, DeveloperName: 'Support_Access', MasterLabel: 'Support Access' }],
};

const makeConnection = (includeGroupType = false): Connection =>
  ({
    tooling: installedWardenBaseTooling,
    describe: async () => ({ fields: [{ name: 'Username', filterable: true, updateable: true }] }),
    query: async (soql: string) => {
      const match = /\bSELECT\s+([\s\S]+?)\s+FROM\s+(\w+)/i.exec(soql);
      const object = match?.[2].toLowerCase();
      if (object !== 'group') return { records: rowsByObject[object ?? ''] ?? [] };

      // Model the Group filter and projection. Salesforce returns Type only if selected.
      const typeFilter = /\bType\s*=\s*'(Queue|Regular)'/i.exec(soql)?.[1];
      const records = groups.filter((group) => !typeFilter || group.Type.toLowerCase() === typeFilter.toLowerCase());
      const selectsType = match?.[1].split(',').some((field) => field.trim().toLowerCase() === 'type');
      return {
        records:
          includeGroupType || selectsType
            ? records
            : records.map(({ Id, DeveloperName, Name }) => ({ Id, DeveloperName, Name })),
      };
    },
    sobject: () => ({
      create: async (records: unknown[]) => records.map(() => ({ success: true })),
      update: async (records: unknown[]) => records.map(() => ({ success: true, id: userId })),
    }),
  } as unknown as Connection);

const planRequest = async (connection: Connection): ReturnType<typeof planProvisionRequest> => {
  const dir = await mkdtemp(join(tmpdir(), 'warden-capture-contract-'));
  const usersDef = join(dir, 'users.json');
  const personasDef = join(dir, 'personas.json');
  try {
    await Promise.all([
      writeFile(usersDef, JSON.stringify({ users: [{ Username: username, personas: ['support'] }] })),
      writeFile(
        personasDef,
        JSON.stringify({
          personas: {
            support: {
              permissionSets: ['Support_Permissions'],
              permissionSetGroups: ['Support_Access'],
              publicGroups: ['Support_Users'],
              queues: ['Support_Queue'],
            },
          },
        })
      ),
    ]);
    return await planProvisionRequest(
      connection,
      { usersDef, personasDef, externalId: 'Username' },
      {
        relatedDefinitionRequiresJson: () => new Error('Expected JSON definitions'),
        invalidDefinition: (path, detail) => `${path}: ${detail}`,
        invalidPersonaDefinition: (error) => {
          throw error;
        },
        personasWithoutDefinition: (identity) => `Missing persona definition for ${identity}`,
      }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe('provisioning capture contract with warden-core', () => {
  for (const includeGroupType of [true, false]) {
    it(`captures all grant types from real core planning and apply ${
      includeGroupType ? 'when Group rows include Type' : 'with Salesforce Group field projection'
    }`, async () => {
      const capture = captureProvisioningWrites(makeConnection(includeGroupType));
      const plan = await planRequest(capture.connection);
      await applyProvisionRequest(capture.connection, plan.core, (key) => key);

      expect(capture.state.grants).to.have.deep.members([
        { userId, type: 'Permission Set', targetId: permissionSetId },
        { userId, type: 'Permission Set Group', targetId: permissionSetGroupId },
        { userId, type: 'Public Group', targetId: publicGroupId },
        { userId, type: 'Queue', targetId: queueId },
      ]);
    });
  }

  it('warns once when a combined Group query omits Type', async () => {
    const connection = makeConnection();
    const plan = await planRequest(connection);
    const capture = captureProvisioningWrites(connection);
    await capture.connection.query("SELECT Id, DeveloperName, Name FROM Group WHERE Type IN ('Queue','Regular')");

    const warnings: string[] = [];
    await applyProvisionWithAudit(connection, plan.core, {
      capture,
      warn: (message) => warnings.push(message),
      getMessage: (key) => key,
    });

    expect(
      capture.state.grants.filter(({ targetId }) => targetId === queueId || targetId === publicGroupId)
    ).to.have.deep.members([
      { userId, type: 'Public Group', targetId: publicGroupId },
      { userId, type: 'Public Group', targetId: queueId },
    ]);
    expect(warnings).to.deep.equal([
      'Warden could not determine the group type for 2 GroupMember grant(s); recorded as Public Group. Queue grants may be mislabelled.',
    ]);
  });
});
