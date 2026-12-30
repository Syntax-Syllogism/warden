import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Connection } from '@salesforce/core';
import { expect } from 'chai';
import { buildLedgerRows } from '../../src/userShared/orgWrites.js';
import { applyProvisionRequest, planProvisionRequest } from '../../src/userShared/provisionRequest.js';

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

const makeConnection = (): Connection =>
  ({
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
        records: selectsType ? records : records.map(({ Id, DeveloperName, Name }) => ({ Id, DeveloperName, Name })),
      };
    },
    sobject: () => ({
      create: async (records: unknown[]) => records.map(() => ({ success: true })),
      update: async (records: unknown[]) => records.map(() => ({ success: true, id: userId })),
    }),
  } as unknown as Connection);

const planRequest = async (connection: Connection): ReturnType<typeof planProvisionRequest> => {
  const dir = await mkdtemp(join(tmpdir(), 'warden-grants-contract-'));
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

describe('applied grant contract with warden-core', () => {
  it('returns typed, labeled grants and builds persona-attributed ledger rows', async () => {
    const connection = makeConnection();
    const plan = await planRequest(connection);
    const result = await applyProvisionRequest(connection, plan.core, (key) => key);
    const { grants } = result.users[0];

    expect(result.users[0].id).to.equal(userId);
    expect(grants).to.have.deep.members([
      {
        type: 'Permission Set',
        targetId: permissionSetId,
        apiName: 'Support_Permissions',
        label: 'Support Permissions',
        refs: ['Support_Permissions'],
      },
      {
        type: 'Permission Set Group',
        targetId: permissionSetGroupId,
        apiName: 'Support_Access',
        label: 'Support Access',
        refs: ['Support_Access'],
      },
      {
        type: 'Public Group',
        targetId: publicGroupId,
        apiName: 'Support_Users',
        label: 'Support Users',
        refs: ['Support_Users'],
      },
      {
        type: 'Queue',
        targetId: queueId,
        apiName: 'Support_Queue',
        label: 'Support Queue',
        refs: ['Support_Queue'],
      },
    ]);

    const rows = buildLedgerRows({
      grants: (grants ?? []).map((grant) => ({ userId, ...grant })),
      result,
      personasDoc: plan.personasDoc,
      personaIdsByName: new Map([['support', 'a-support']]),
      includeTargetApiName: true,
    });
    expect(
      rows.map((row) => [
        row.wdn_User__c,
        row.wdn_Persona__c,
        row.wdn_Type__c,
        row.wdn_Target_Id__c,
        row.wdn_Target_Label__c,
        row.wdn_Target_Api_Name__c,
      ])
    ).to.have.deep.members([
      [userId, 'a-support', 'Permission Set', permissionSetId, 'Support Permissions', 'Support_Permissions'],
      [userId, 'a-support', 'Permission Set Group', permissionSetGroupId, 'Support Access', 'Support_Access'],
      [userId, 'a-support', 'Public Group', publicGroupId, 'Support Users', 'Support_Users'],
      [userId, 'a-support', 'Queue', queueId, 'Support Queue', 'Support_Queue'],
    ]);
  });
});
