/* eslint-disable camelcase */
import { expect } from 'chai';
import sinon from 'sinon';
import type { Connection } from '@salesforce/core';
import {
  backfillLedgerTargetApiNames,
  hasLedgerMaintenancePermission,
  LEDGER_MAINTENANCE_PERMISSION,
  TARGET_API_NAME_FIELD,
} from '../../src/userShared/ledgerBackfill.js';
import { WARDEN_LEDGER_OBJECT } from '../../src/userShared/orgWrites.js';

type QueryHandler = (soql: string) => { records: Array<Record<string, unknown>> };

const makeConnection = (options: {
  fields?: string[] | null;
  hasPermission?: boolean;
  onQuery?: QueryHandler;
  onUpdate?: (rows: Array<Record<string, unknown>>) => Array<{ success: boolean; id?: string; errors?: unknown[] }>;
}): Connection => {
  const describe = sinon.stub().callsFake(async (objectName: string) => {
    if (options.fields === null || objectName !== WARDEN_LEDGER_OBJECT) {
      throw new Error('NOT_FOUND');
    }
    return {
      name: WARDEN_LEDGER_OBJECT,
      fields: (options.fields ?? ['Id', 'wdn_Type__c', 'wdn_Target_Id__c', TARGET_API_NAME_FIELD]).map((name) => ({
        name,
      })),
    };
  });

  const query = sinon.stub().callsFake(async (soql: string) => {
    if (soql.includes('FROM CustomPermission')) {
      return { records: [{ Id: '0CP000000000001' }] };
    }
    if (soql.includes('FROM SetupEntityAccess')) {
      return { records: [{ ParentId: '0PS000000000999' }] };
    }
    if (soql.includes('FROM PermissionSetAssignment')) {
      return { records: options.hasPermission === false ? [] : [{ Id: '0Pa000000000001' }] };
    }
    return options.onQuery ? options.onQuery(soql) : { records: [] };
  });

  const update = sinon.stub().callsFake(async (rows: Array<Record<string, unknown>>) => {
    if (options.onUpdate) return options.onUpdate(rows);
    return rows.map((row) => ({ success: true, id: String(row.Id), errors: [] }));
  });

  return {
    identity: sinon.stub().resolves({ user_id: '005000000000001' }),
    describe,
    query,
    sobject: sinon.stub().withArgs(WARDEN_LEDGER_OBJECT).returns({ update }),
  } as unknown as Connection;
};

describe('ledgerBackfill', () => {
  it('fails clearly when the org lacks wdn_Target_Api_Name__c', async () => {
    const conn = makeConnection({ fields: ['Id', 'wdn_Type__c', 'wdn_Target_Id__c'] });
    try {
      await backfillLedgerTargetApiNames(conn);
      expect.fail('Expected missing field error');
    } catch (error) {
      expect((error as Error).message).to.include(TARGET_API_NAME_FIELD);
    }
  });

  it('fails clearly before querying grants when wdn_Ledger_Maintenance is missing', async () => {
    const conn = makeConnection({ hasPermission: false });
    expect(await hasLedgerMaintenancePermission(conn)).to.equal(false);
    try {
      await backfillLedgerTargetApiNames(conn);
      expect.fail('Expected missing permission error');
    } catch (error) {
      expect((error as Error).message).to.include(LEDGER_MAINTENANCE_PERMISSION);
    }
  });

  it('supports dry-run counts without updating rows and reports unmatched targets', async () => {
    const conn = makeConnection({
      onQuery: (soql) => {
        if (soql.includes(`FROM ${WARDEN_LEDGER_OBJECT}`)) {
          return {
            records: [
              { Id: 'a031', wdn_Type__c: 'Permission Set', wdn_Target_Id__c: '0PS1' },
              { Id: 'a032', wdn_Type__c: 'Permission Set Group', wdn_Target_Id__c: '0PG1' },
              { Id: 'a033', wdn_Type__c: 'Public Group', wdn_Target_Id__c: '00G1' },
              { Id: 'a034', wdn_Type__c: 'Queue', wdn_Target_Id__c: '00G2' },
              { Id: 'a035', wdn_Type__c: 'Permission Set', wdn_Target_Id__c: '0PS_DELETED' },
            ],
          };
        }
        if (soql.includes('FROM PermissionSet ')) return { records: [{ Id: '0PS1', Name: 'Support_PS' }] };
        if (soql.includes('FROM PermissionSetGroup ')) return { records: [{ Id: '0PG1', DeveloperName: 'Dev_PSG' }] };
        if (soql.includes('FROM Group ')) {
          return {
            records: [
              { Id: '00G1', DeveloperName: 'All_Pub' },
              { Id: '00G2', DeveloperName: 'Support_Queue' },
            ],
          };
        }
        return { records: [] };
      },
    });

    const result = await backfillLedgerTargetApiNames(conn, { dryRun: true });
    expect(result).to.deep.equal({
      dryRun: true,
      scanned: 5,
      matched: 4,
      updated: 0,
      unmatched: [{ id: 'a035', type: 'Permission Set', targetId: '0PS_DELETED' }],
      failed: [],
    });
    expect((conn.sobject as sinon.SinonStub).called).to.equal(false);
  });

  it('updates matched rows across all four types, leaves deleted targets blank, and handles reruns', async () => {
    let remaining = [
      { Id: 'a031', wdn_Type__c: 'Permission Set', wdn_Target_Id__c: '0PS1' },
      { Id: 'a032', wdn_Type__c: 'Permission Set Group', wdn_Target_Id__c: '0PG1' },
      { Id: 'a033', wdn_Type__c: 'Public Group', wdn_Target_Id__c: '00G1' },
      { Id: 'a034', wdn_Type__c: 'Queue', wdn_Target_Id__c: '00G2' },
      { Id: 'a035', wdn_Type__c: 'Queue', wdn_Target_Id__c: '00G_MISSING' },
    ];
    const seenUpdates: Array<Record<string, unknown>> = [];
    const conn = makeConnection({
      onQuery: (soql) => {
        if (soql.includes(`FROM ${WARDEN_LEDGER_OBJECT}`)) return { records: remaining };
        if (soql.includes('FROM PermissionSet ')) return { records: [{ Id: '0PS1', Name: 'Support_PS' }] };
        if (soql.includes('FROM PermissionSetGroup ')) return { records: [{ Id: '0PG1', DeveloperName: 'Dev_PSG' }] };
        if (soql.includes('FROM Group ')) {
          return {
            records: [
              { Id: '00G1', DeveloperName: 'All_Pub' },
              { Id: '00G2', DeveloperName: 'Support_Queue' },
            ],
          };
        }
        return { records: [] };
      },
      onUpdate: (rows) => {
        seenUpdates.push(...rows);
        const updatedIds = new Set(rows.map((row) => String(row.Id)));
        remaining = remaining.filter((row) => !updatedIds.has(row.Id));
        return rows.map((row) => ({ success: true, id: String(row.Id), errors: [] }));
      },
    });

    const first = await backfillLedgerTargetApiNames(conn);
    expect(first.scanned).to.equal(5);
    expect(first.matched).to.equal(4);
    expect(first.updated).to.equal(4);
    expect(first.unmatched).to.deep.equal([{ id: 'a035', type: 'Queue', targetId: '00G_MISSING' }]);
    expect(first.failed).to.deep.equal([]);
    expect(seenUpdates).to.deep.equal([
      { Id: 'a031', wdn_Target_Api_Name__c: 'Support_PS' },
      { Id: 'a032', wdn_Target_Api_Name__c: 'Dev_PSG' },
      { Id: 'a033', wdn_Target_Api_Name__c: 'All_Pub' },
      { Id: 'a034', wdn_Target_Api_Name__c: 'Support_Queue' },
    ]);

    const second = await backfillLedgerTargetApiNames(conn);
    expect(second.scanned).to.equal(1);
    expect(second.matched).to.equal(0);
    expect(second.updated).to.equal(0);
    expect(second.unmatched).to.deep.equal([{ id: 'a035', type: 'Queue', targetId: '00G_MISSING' }]);
  });
});
