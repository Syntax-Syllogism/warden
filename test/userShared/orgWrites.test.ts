/* eslint-disable camelcase */
import { expect } from 'chai';
import sinon from 'sinon';
import { ITEM_CATEGORY } from '../../src/userShared/orgPicklists.js';
import {
  bestEffortOrgWrite,
  buildLedgerRows,
  buildProvenance,
  buildReconciliationItems,
  describeObjectFields,
  detectConnectedPackage,
  readLedgerProvenance,
  saveRun,
  updateBatch,
  updateRun,
  WARDEN_ITEM_OBJECT,
  WARDEN_LEDGER_OBJECT,
  WARDEN_RUN_OBJECT,
  writeBatch,
} from '../../src/userShared/orgWrites.js';
import { createWriteAccessPreflight } from '../../src/userShared/sharingPreflight.js';

describe('connected org writes', () => {
  afterEach(() => sinon.restore());

  it('writes only vocabulary categories for actions, related results, errors, and empty rows', () => {
    const user = {
      key: 'Username:person@example.test',
      personas: [],
      matchedBy: null,
      matchValue: null,
      matched: false,
      status: 'created',
      actions: [],
      errors: [],
    } as const;
    const items = buildReconciliationItems(
      {
        summary: { total: 2, created: 2, updated: 0, failed: 0, warnings: 0 },
        users: [
          {
            ...user,
            personas: [],
            actions: [
              'assignedPermissionSetGroup',
              'assignedPermissionSet',
              'addedPublicGroupMember',
              'addedQueueMember',
              'created',
            ],
            relatedRecords: [
              { sobject: 'Contact', relationship: 'contact', phase: 'before', action: 'created', status: 'applied' },
              {
                sobject: 'Contact',
                relationship: 'a'.repeat(32_768),
                phase: 'after',
                action: 'created',
                status: 'applied',
              },
            ],
            errors: ['An error occurred'],
          },
          { ...user, key: 'Username:empty@example.test', personas: [], actions: [], errors: [] },
        ],
      },
      'a-run'
    );

    expect(items.map((item) => item.wdn_Category__c)).to.deep.equal([
      ITEM_CATEGORY.PermissionSetGroup,
      ITEM_CATEGORY.PermissionSet,
      ITEM_CATEGORY.PublicGroup,
      ITEM_CATEGORY.Queue,
      ITEM_CATEGORY.User,
      ITEM_CATEGORY.Related,
      ITEM_CATEGORY.Related,
      ITEM_CATEGORY.User,
      ITEM_CATEGORY.User,
    ]);
    expect(items[5].wdn_Detail__c).to.equal('Contact contact before created');
    expect(items[6].wdn_Detail__c).to.equal(`Contact ${'a'.repeat(32_760)}`);
  });

  it('detects the package through empty-namespace object describes', async () => {
    expect(WARDEN_LEDGER_OBJECT).to.equal('wdn_Provisioned_Grant__c');
    expect(WARDEN_RUN_OBJECT).to.equal('wdn_Reconciliation_Run__c');
    expect(WARDEN_ITEM_OBJECT).to.equal('wdn_Reconciliation_Item__c');
    const connection = {
      describe: sinon.stub(),
    };
    connection.describe.withArgs(WARDEN_LEDGER_OBJECT).resolves({ name: WARDEN_LEDGER_OBJECT });
    connection.describe.withArgs(WARDEN_RUN_OBJECT).rejects(new Error('not installed'));

    const detected = await detectConnectedPackage(connection as never);
    expect(detected).to.deep.equal({
      ledgerAvailable: true,
      runAvailable: false,
    });
  });

  it('reads package field availability and persona-scoped ledger provenance', async () => {
    const describe = sinon.stub().resolves({ name: WARDEN_LEDGER_OBJECT, fields: [{ name: 'wdn_Persona__c' }] });
    const query = sinon.stub().resolves({
      records: [
        {
          Id: 'a-ledger',
          wdn_User__c: '005-user',
          wdn_Target_Id__c: '0PS-target',
          wdn_Persona__r: { wdn_Api_Name__c: 'support' },
        },
      ],
    });
    const provenance = await readLedgerProvenance({ describe, query } as never, ['005-user']);

    expect(describe.calledOnceWithExactly(WARDEN_LEDGER_OBJECT)).to.equal(true);
    expect(provenance).to.deep.equal([
      { id: 'a-ledger', userId: '005-user', targetId: '0PS-target', persona: 'support' },
    ]);
    expect(query.firstCall.args[0]).to.include('wdn_Persona__r.wdn_Api_Name__c');
    expect(query.firstCall.args[0]).to.include('wdn_Revoked_On__c = NULL');
  });

  it('follows queryMore pages for readLedgerProvenance across a 200-id batch', async () => {
    const userIds = Array.from({ length: 200 }, (_, index) => `005-${index}`);
    const query = sinon.stub().resolves({
      records: [
        {
          Id: 'a-ledger-1',
          wdn_User__c: '005-0',
          wdn_Target_Id__c: '0PS-1',
          wdn_Persona__r: { wdn_Api_Name__c: 'ops' },
        },
      ],
      done: false,
      nextRecordsUrl: '/cursor-1',
    });
    const queryMore = sinon
      .stub()
      .withArgs('/cursor-1')
      .resolves({
        records: [
          {
            Id: 'a-ledger-2',
            wdn_User__c: '005-199',
            wdn_Target_Id__c: '0PS-2',
            wdn_Persona__r: { wdn_Api_Name__c: 'support' },
          },
        ],
        done: true,
      });

    const provenance = await readLedgerProvenance({ query, queryMore } as never, userIds, new Set(['wdn_Persona__c']));

    expect(query.callCount).to.equal(1);
    expect(queryMore.calledOnceWithExactly('/cursor-1')).to.equal(true);
    expect(provenance).to.deep.equal([
      { id: 'a-ledger-1', userId: '005-0', targetId: '0PS-1', persona: 'ops' },
      { id: 'a-ledger-2', userId: '005-199', targetId: '0PS-2', persona: 'support' },
    ]);
  });

  it('reads active grants without a persona relationship on older packages', async () => {
    const describe = sinon.stub().resolves({ name: WARDEN_LEDGER_OBJECT, fields: [{ name: 'wdn_Revoked_On__c' }] });
    const query = sinon.stub().resolves({
      records: [{ Id: 'a-ledger', wdn_User__c: '005-user', wdn_Target_Id__c: '0PS-target' }],
    });
    const connection = { describe, query } as never;
    const fields = await describeObjectFields(connection, WARDEN_LEDGER_OBJECT);
    const provenance = await readLedgerProvenance(connection, ['005-user'], fields);

    expect(describe.calledOnce).to.equal(true);
    expect(query.firstCall.args[0]).to.equal(
      `SELECT Id, wdn_User__c, wdn_Target_Id__c FROM ${WARDEN_LEDGER_OBJECT} WHERE wdn_User__c IN ('005-user') AND wdn_Revoked_On__c = NULL`
    );
    expect(provenance).to.deep.equal([
      { id: 'a-ledger', userId: '005-user', targetId: '0PS-target', persona: undefined },
    ]);
  });

  it('excludes revoked ledger provenance after a persona is re-granted manually', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('wdn_Revoked_On__c = NULL')) return { records: [] };
      return {
        records: [
          {
            Id: 'a-revoked-ledger',
            wdn_User__c: '005-user',
            wdn_Target_Id__c: '0PS-target',
            wdn_Persona__r: { wdn_Api_Name__c: 'support' },
          },
        ],
      };
    });

    const provenance = await readLedgerProvenance({ query } as never, ['005-user'], new Set(['wdn_Persona__c']));

    expect(provenance).to.deep.equal([]);
  });

  it('updates revocation rows in collection batches', async () => {
    const update = sinon.stub().resolves([{ success: true, id: 'a1' }]);
    const warnings: string[] = [];
    await updateBatch(
      { sobject: sinon.stub().returns({ update }) } as never,
      WARDEN_LEDGER_OBJECT,
      [{ Id: 'a1', wdn_Revoked_On__c: '2026-10-17T00:00:00.000Z' }],
      (warning) => warnings.push(warning),
      'ledger revocation'
    );
    expect(update.calledOnce).to.equal(true);
    expect(warnings).to.deep.equal([]);
  });

  it('warns when a revocation collection update has partial failures', async () => {
    const update = sinon.stub().resolves([
      { success: true, id: 'a1' },
      { success: false, errors: [{ message: 'denied' }] },
    ]);
    const warnings: string[] = [];

    await updateBatch(
      { sobject: sinon.stub().returns({ update }) } as never,
      WARDEN_LEDGER_OBJECT,
      [{ Id: 'a1' }, { Id: 'a2' }],
      (warning) => warnings.push(warning),
      'ledger revocation'
    );

    expect(warnings).to.deep.equal(['Warden org ledger revocation batch 1/1 returned 1 failed record(s).']);
  });

  it('builds provenance from injected environment and git values', () => {
    const provenance = buildProvenance({
      definitionPath: './personas.json',
      env: { GITHUB_JOB: 'provision', CI: 'true' },
      cliVersion: '0.6.2',
      invokingUser: 'runner',
      gitSha: () => 'abc123',
    });

    expect(provenance).to.deep.include({
      sourceSystem: 'warden-cli',
      cliVersion: '0.6.2',
      invokingUser: 'runner',
      ciJob: 'provision',
      definitionSha: 'abc123',
    });
    expect(provenance.definitionPath).to.match(/personas\.json$/);
  });

  it('emits one ledger row per contributing persona for a duplicated grant', () => {
    const rows = buildLedgerRows({
      grants: [
        {
          userId: '005-user',
          type: 'Permission Set',
          targetId: '0PS-target',
          label: 'Shared',
          refs: ['Shared', 'ns__Shared'],
        },
        { userId: '005-user', type: 'Permission Set', targetId: '0PS-unmatched', refs: ['Other'] },
        { userId: '005-user', type: 'Permission Set', targetId: '0PS-raw' },
      ],
      result: {
        summary: { total: 1, created: 1, updated: 0, failed: 0, warnings: 0 },
        users: [
          {
            id: '005-user',
            key: 'FederationIdentifier:ONE',
            personas: ['first', 'second', 'raw'],
            matchedBy: null,
            matchValue: null,
            matched: false,
            status: 'created',
            actions: ['assignedPermissionSet'],
            errors: [],
          },
        ],
      },
      personasDoc: {
        personas: {
          first: { permissionSets: ['Shared'] },
          second: { permissionSets: ['ns__Shared'] },
          raw: { permissionSets: ['0PS-raw'] },
        },
      },
      personaIdsByName: new Map([
        ['first', 'a-persona-first'],
        ['second', 'a-persona-second'],
        ['raw', 'a-persona-raw'],
      ]),
      runId: 'a-run',
      grantedOn: '2026-09-26T00:00:00.000Z',
    });

    expect(rows).to.have.length(4);
    expect(rows[0]).to.deep.include({
      wdn_User__c: '005-user',
      wdn_Type__c: 'Permission Set',
      wdn_Target_Id__c: '0PS-target',
      wdn_Target_Label__c: 'Shared',
      wdn_Persona__c: 'a-persona-first',
      wdn_Granted_By_Run__c: 'a-run',
    });
    expect(rows[1].wdn_Persona__c).to.equal('a-persona-second');
    expect(rows[2].wdn_Target_Label__c).to.equal('0PS-unmatched');
    expect(rows[2]).not.to.have.property('wdn_Persona__c');
    expect(rows[3].wdn_Persona__c).to.equal('a-persona-raw');
    expect(rows[0]).not.to.have.property('wdn_Target_Api_Name__c');
  });

  it('writes wdn_Target_Api_Name__c only when the ledger field is available and apiName is present', () => {
    const base = {
      grants: [
        {
          userId: '005-user',
          type: 'Permission Set' as const,
          targetId: '0PS1',
          apiName: 'Support_PS',
          label: 'Support',
        },
        { userId: '005-user', type: 'Queue' as const, targetId: '00G1', label: 'Queue One' },
      ],
      grantedOn: '2026-12-30T00:00:00.000Z',
    };
    const withoutField = buildLedgerRows({ ...base, includeTargetApiName: false });
    expect(withoutField[0]).not.to.have.property('wdn_Target_Api_Name__c');
    expect(withoutField[0].wdn_Target_Label__c).to.equal('Support');

    const withField = buildLedgerRows({ ...base, includeTargetApiName: true });
    expect(withField[0].wdn_Target_Api_Name__c).to.equal('Support_PS');
    expect(withField[0].wdn_Target_Label__c).to.equal('Support');
    expect(withField[1]).not.to.have.property('wdn_Target_Api_Name__c');
  });

  it('preserves provisioned persona provenance for a later revoke lookup', async () => {
    const rows = buildLedgerRows({
      grants: [{ userId: '005-user', type: 'Permission Set', targetId: '0PS-target', refs: ['Support'] }],
      result: {
        summary: { total: 1, created: 1, updated: 0, failed: 0, warnings: 0 },
        users: [
          {
            id: '005-user',
            key: 'Username:person@example.test',
            personas: ['support'],
            matchedBy: null,
            matchValue: null,
            matched: false,
            status: 'created',
            actions: ['assignedPermissionSet'],
            errors: [],
          },
        ],
      },
      personasDoc: { personas: { support: { permissionSets: ['Support'] } } },
      personaIdsByName: new Map([['support', 'a-persona-support']]),
    });
    const query = sinon.stub().resolves({
      records: rows.map((row, index) => ({
        Id: `a-ledger-${index}`,
        wdn_User__c: row.wdn_User__c,
        wdn_Target_Id__c: row.wdn_Target_Id__c,
        wdn_Persona__r: { wdn_Api_Name__c: 'support' },
      })),
    });

    const provenance = await readLedgerProvenance({ query } as never, ['005-user'], new Set(['wdn_Persona__c']));

    expect(rows[0].wdn_Persona__c).to.equal('a-persona-support');
    expect(provenance).to.deep.equal([
      { id: 'a-ledger-0', userId: '005-user', targetId: '0PS-target', persona: 'support' },
    ]);
  });

  it('swallows an org write failure without changing the provisioning exit code', async () => {
    process.exitCode = 1;
    const warnings: string[] = [];
    const result = await bestEffortOrgWrite(
      async () => {
        throw new Error('audit unavailable');
      },
      (warning) => warnings.push(warning),
      'ledger'
    );

    expect(result).to.equal(undefined);
    expect(process.exitCode).to.equal(1);
    expect(warnings[0]).to.include('audit unavailable');
    process.exitCode = undefined;
  });

  it('chunks collection writes at 200 records', async () => {
    const create = sinon
      .stub()
      .callsFake(async (records: Array<Record<string, unknown>>) =>
        records.map(() => ({ success: true, id: 'audit-id' }))
      );
    const connection = { sobject: sinon.stub().returns({ create }) };
    const warnings: string[] = [];
    const records = Array.from({ length: 401 }, (_, index) => ({ index }));

    const results = await writeBatch(
      connection as never,
      WARDEN_LEDGER_OBJECT,
      records,
      (warning) => warnings.push(warning),
      'ledger'
    );

    expect(create.callCount).to.equal(3);
    expect(create.getCall(0).args[0]).to.have.length(200);
    expect(create.getCall(1).args[0]).to.have.length(200);
    expect(create.getCall(2).args[0]).to.have.length(1);
    expect(results).to.have.length(401);
    expect(warnings).to.deep.equal([]);
  });

  it('continues later collection batches after a failed batch and warns', async () => {
    const create = sinon.stub();
    create.onFirstCall().rejects(new Error('request too large'));
    create.onSecondCall().resolves([{ success: true, id: 'audit-id' }]);
    const connection = { sobject: sinon.stub().returns({ create }) };
    const warnings: string[] = [];
    const records = Array.from({ length: 201 }, (_, index) => ({ index }));

    const results = await writeBatch(
      connection as never,
      WARDEN_ITEM_OBJECT,
      records,
      (warning) => warnings.push(warning),
      'item'
    );

    expect(create.callCount).to.equal(2);
    expect(results).to.deep.equal([{ success: true, id: 'audit-id' }]);
    expect(warnings).to.have.length(1);
    expect(warnings[0]).to.include('item batch 1/2 write failed');
  });

  it('warns when a collection returns partial save failures', async () => {
    const create = sinon.stub().resolves([
      { success: true, id: 'audit-id' },
      { success: false, errors: ['invalid'] },
    ]);
    const connection = { sobject: sinon.stub().returns({ create }) };
    const warnings: string[] = [];

    const results = await writeBatch(
      connection as never,
      WARDEN_ITEM_OBJECT,
      [{ index: 1 }, { index: 2 }],
      (warning) => warnings.push(warning),
      'item'
    );

    expect(results).to.have.length(2);
    expect(warnings).to.deep.equal(['Warden org item batch 1/1 returned 1 failed record(s).']);
  });

  it('warns when a resolved Run summary update contains a failed SaveResult', async () => {
    const update = sinon.stub().resolves([
      { success: false, errors: [{ message: 'run is locked' }] },
      { success: true, id: 'run-id' },
    ]);
    const connection = { sobject: sinon.stub().returns({ update }) };
    const warnings: string[] = [];

    await updateRun(connection as never, 'run-id', { wdn_Error_Count__c: 1 }, (warning) => warnings.push(warning));

    expect(update.calledOnce).to.equal(true);
    expect(update.firstCall.args[1]).to.deep.equal({ allOrNone: false });
    expect(warnings).to.deep.equal(['Warden org run summary update result 1/2 failed: run is locked']);
  });

  describe('private sharing write-error hints', () => {
    const privatePreflightConnection = (
      sharingModel = 'Private',
      mode: 'missing' | 'direct' | 'effective' | 'unavailable' = 'missing'
    ) => ({
      identity: sinon.stub().resolves({ user_id: '005000000000001AAA' }),
      tooling: {
        query: sinon.stub().resolves({
          records: [{ QualifiedApiName: 'wdn_Persona__c', InternalSharingModel: sharingModel }],
        }),
      },
      query: sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
        if (soql.includes('FROM GroupMember')) {
          if (mode === 'unavailable') throw new Error('GroupMember query failed');
          if (mode === 'direct' && soql.includes("'00G000000000001AAA'")) {
            return { records: [{ GroupId: '00G000000000001AAA', UserOrGroupId: '005000000000001AAA' }] };
          }
          if (mode === 'effective') {
            if (soql.includes("'00G000000000001AAA'")) {
              return { records: [{ GroupId: '00G000000000001AAA', UserOrGroupId: '00G000000000002AAA' }] };
            }
            if (soql.includes("'00G000000000002AAA'")) {
              return { records: [{ GroupId: '00G000000000002AAA', UserOrGroupId: '005000000000001AAA' }] };
            }
          }
          return { records: [] };
        }
        if (soql.includes("FROM Group WHERE DeveloperName = 'wdn_ReadWrite'")) {
          return { records: [{ Id: '00G000000000001AAA', DeveloperName: 'wdn_ReadWrite', DoesIncludeBosses: false }] };
        }
        if (soql.includes('FROM Group WHERE Id IN') && mode === 'effective' && soql.includes("'00G000000000002AAA'")) {
          return { records: [{ Id: '00G000000000002AAA', Type: 'Regular', DoesIncludeBosses: false }] };
        }
        return { records: [] };
      }),
    });

    it('appends the membership hint to saveRun and updateRun failures on a Private base', async () => {
      const preflightConn = privatePreflightConnection('Private', 'missing');
      const runErr = { statusCode: 'INSUFFICIENT_ACCESS_OR_READONLY', message: 'insufficient access rights' };
      const connection = {
        ...preflightConn,
        sobject: sinon.stub().returns({
          create: sinon.stub().resolves([{ success: false, errors: [runErr] }]),
          update: sinon.stub().resolves([{ success: false, errors: [runErr] }]),
        }),
      };
      const warnings: string[] = [];
      const check = createWriteAccessPreflight(connection as never);

      await saveRun(connection as never, { wdn_Mode__c: 'Apply' }, (w) => warnings.push(w), check);
      await updateRun(connection as never, 'run-1', { wdn_Error_Count__c: 1 }, (w) => warnings.push(w), check);

      const hintedWarnings = warnings.filter((w) => w.includes('wdn_ReadWrite'));
      expect(hintedWarnings).to.have.length(2);
      expect(hintedWarnings[0]).to.include('insufficient access rights');
      expect(hintedWarnings[1]).to.include('insufficient access rights');
      expect(preflightConn.tooling.query.callCount).to.equal(1);
    });

    it('does not append a hint when the base uses Public ReadWrite', async () => {
      const preflightConn = privatePreflightConnection('ReadWrite', 'missing');
      const runErr = { statusCode: 'INSUFFICIENT_ACCESS_OR_READONLY', message: 'insufficient access rights' };
      const connection = {
        ...preflightConn,
        sobject: sinon.stub().returns({
          update: sinon.stub().resolves([{ success: false, errors: [runErr] }]),
        }),
      };
      const warnings: string[] = [];

      await updateRun(connection as never, 'run-1', { wdn_Error_Count__c: 1 }, (w) => warnings.push(w));

      expect(warnings).to.deep.equal(['Warden org run summary update result 1/1 failed: insufficient access rights']);
    });

    it('appends the hint for all-failed writeBatch/updateBatch SaveResults and thrown errors', async () => {
      const preflightConn = privatePreflightConnection('Private', 'missing');
      const crossRefErr = {
        statusCode: 'INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY',
        message: 'insufficient access rights on cross-reference id',
      };
      const thrownErr = Object.assign(new Error('cannot update record'), {
        errorCode: 'INSUFFICIENT_ACCESS_OR_READONLY',
      });
      const connection = {
        ...preflightConn,
        sobject: sinon.stub().returns({
          create: sinon.stub().resolves([{ success: false, errors: [crossRefErr] }]),
          update: sinon.stub().rejects(thrownErr),
        }),
      };
      const warnings: string[] = [];
      const check = createWriteAccessPreflight(connection as never);

      const writeRes = await writeBatch(
        connection as never,
        WARDEN_ITEM_OBJECT,
        [{ wdn_Reconciliation_Run__c: 'run-1' }],
        (w) => warnings.push(w),
        'item',
        check
      );
      expect(writeRes).to.equal(undefined);

      await updateBatch(
        connection as never,
        WARDEN_LEDGER_OBJECT,
        [{ Id: 'a1' }],
        (w) => warnings.push(w),
        'ledger revocation',
        check
      );

      expect(
        warnings.some((w) => w.includes('INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY') && w.includes('wdn_ReadWrite'))
      ).to.equal(true);
      expect(warnings.some((w) => w.includes('cannot update record') && w.includes('wdn_ReadWrite'))).to.equal(true);
      expect(preflightConn.tooling.query.callCount).to.equal(1);
    });

    it('suppresses the hint and preserves the original failure for effective membership and unavailable checks', async () => {
      const runErr = { statusCode: 'INSUFFICIENT_ACCESS_OR_READONLY', message: 'insufficient access rights' };
      for (const mode of ['effective', 'unavailable'] as const) {
        const preflightConn = privatePreflightConnection('Private', mode);
        const connection = {
          ...preflightConn,
          sobject: sinon.stub().returns({
            create: sinon.stub().resolves([{ success: false, errors: [runErr] }]),
            update: sinon.stub().resolves([{ success: false, errors: [runErr] }]),
          }),
        };
        const warnings: string[] = [];
        const check = createWriteAccessPreflight(connection as never);

        // eslint-disable-next-line no-await-in-loop
        await saveRun(connection as never, { wdn_Mode__c: 'Apply' }, (w) => warnings.push(w), check);
        // eslint-disable-next-line no-await-in-loop
        await updateRun(connection as never, 'run-1', { wdn_Error_Count__c: 1 }, (w) => warnings.push(w), check);

        expect(warnings).to.deep.equal([
          'Warden org run batch 1/1 returned 1 failed record(s).',
          'Warden org run write did not return a record id: insufficient access rights',
          'Warden org run summary update result 1/1 failed: insufficient access rights',
        ]);
        expect(preflightConn.tooling.query.callCount).to.equal(1);
      }
    });

    it('ignores unrelated DUPLICATE_VALUE errors in writeBatch without calling preflight', async () => {
      const preflightConn = privatePreflightConnection('Private', 'missing');
      const connection = {
        ...preflightConn,
        sobject: sinon.stub().returns({
          create: sinon.stub().resolves([
            {
              success: false,
              errors: [{ statusCode: 'DUPLICATE_VALUE', message: 'duplicate key on wdn_Api_Name__c' }],
            },
          ]),
        }),
      };
      const warnings: string[] = [];

      await writeBatch(connection as never, WARDEN_LEDGER_OBJECT, [{ index: 1 }], (w) => warnings.push(w), 'ledger');

      expect(warnings).to.deep.equal(['Warden org ledger batch 1/1 returned 1 failed record(s).']);
      expect(preflightConn.tooling.query.notCalled).to.equal(true);
    });
  });
});
