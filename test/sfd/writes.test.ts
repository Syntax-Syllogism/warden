import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import sinon from 'sinon';
import { TestContext } from '@salesforce/core/testSetup';
import { stubSfCommandUx } from '@salesforce/sf-plugins-core';
import {
  freeze,
  provision,
  restore,
  strip,
  summarizeLifecycle,
  unfreeze,
  type FreezePlan,
  type LifecycleResult,
  type ProvisionPlan,
  type ProvisionResult,
  type RestorePlan,
  type StripPlan,
} from '@syntax-syllogism/warden-core';
import UserFreeze from '../../src/commands/warden/freeze.js';
import PersonaDiffCommand from '../../src/commands/warden/persona/diff.js';
import PersonaImport from '../../src/commands/warden/persona/import.js';
import UserProvision from '../../src/commands/warden/provision.js';
import UserRestore from '../../src/commands/warden/restore.js';
import UserUnfreeze from '../../src/commands/warden/unfreeze.js';
import {
  COMPONENT_PERSONA_FIELD,
  COMPONENT_REFERENCE_FIELD,
  COMPONENT_TYPE_FIELD,
  PERSONA_ASSIGNMENT_OBJECT,
  PERSONA_COMPONENT_OBJECT,
  PERSONA_OBJECT,
  type PersonaDiff,
  type PersonaPromotionResult,
} from '../../src/userShared/personas.js';
import { WARDEN_LEDGER_OBJECT, WARDEN_RUN_OBJECT } from '../../src/userShared/orgWrites.js';
import type { Effect, OperationContext, WriteOperation } from '../../src/sfd/contract.js';
import operations from '../../src/sfd/operations.js';
import { installedWardenBaseTooling } from '../fixtures/wardenBaseTooling.js';

type FailureContext = OperationContext & { failures?: number; notices: string[] };

const context = (cwd: string): FailureContext => {
  const ctx: FailureContext = {
    signal: new AbortController().signal,
    onProgress: () => undefined,
    notice: (message) => ctx.notices.push(message),
    notices: [],
    resolvePath: (path) => join(cwd, path),
    org: { username: 'warden-dev@example.test', apiVersion: '66.0', type: 'scratch' },
  };
  ctx.reportFailures = (count) => {
    ctx.failures = count;
  };
  return ctx;
};

type PersonaImportOptions = { input: string; prune?: boolean };
type PersonaImportOperationPlan = {
  effects: Effect[];
  preview: PersonaDiff;
  core: unknown;
};
type PersonaImportOperation = WriteOperation<PersonaImportOptions, PersonaImportOperationPlan, PersonaPromotionResult>;

const personaImportOperation = (): PersonaImportOperation => {
  const found = operations.operations.find((operation) => operation.descriptor.id === 'warden.persona-import');
  if (found?.kind !== 'write') throw new Error('Missing write operation warden.persona-import');
  return found as unknown as PersonaImportOperation;
};

const personaConnection = (personas: Array<Record<string, unknown>>) => ({
  query: sinon.stub().resolves({ records: personas }),
  sobject: sinon.spy(),
});

const personaComponentConnection = (components: Array<Record<string, unknown>>) => {
  const create = sinon
    .stub()
    .callsFake(async (records: unknown[]) => records.map((_, index) => ({ success: true, id: `c-new-${index}` })));
  const remove = sinon.stub().callsFake(async (ids: string[]) => ids.map((id) => ({ success: true, id })));
  const sobject = sinon.stub();
  sobject.withArgs(PERSONA_OBJECT).returns({ upsert: sinon.stub().resolves({ success: true, id: 'a01' }) });
  sobject.withArgs(PERSONA_COMPONENT_OBJECT).returns({ create, delete: remove });
  return {
    query: sinon.stub().callsFake(async (soql: string) => ({
      records: soql.includes('FROM wdn_Persona__c') ? [persona('support')] : components,
    })),
    sobject,
    create,
    remove,
  };
};

const personaWriteConnection = () =>
  personaComponentConnection([
    {
      Id: 'c01',
      [COMPONENT_PERSONA_FIELD]: 'a01',
      [COMPONENT_TYPE_FIELD]: 'Permission Set',
      [COMPONENT_REFERENCE_FIELD]: 'Legacy_Read',
    },
  ]);

const persona = (apiName: string): Record<string, unknown> => ({
  Id: 'a01',
  ['wdn_Api_Name__c']: apiName,
  ['wdn_Active__c']: true,
});

type WriteId = 'warden.provision' | 'warden.restore' | 'warden.freeze' | 'warden.unfreeze';
type WriteUnderTest = WriteOperation<Record<string, unknown>, Record<string, unknown>, unknown>;

const writeOperation = (id: WriteId): WriteUnderTest => {
  const found = operations.operations.find((operation) => operation.descriptor.id === id);
  if (found?.kind !== 'write') throw new Error(`Missing write operation ${id}`);
  return found;
};

const stripOperation = (): WriteOperation<Record<string, unknown>, Record<string, unknown>, LifecycleResult> => {
  const found = operations.operations.find((operation) => operation.descriptor.id === 'warden.strip');
  if (found?.kind !== 'write') throw new Error('Missing write operation warden.strip');
  return found as unknown as WriteOperation<Record<string, unknown>, Record<string, unknown>, LifecycleResult>;
};

const stripOptions = () => ({
  user: 'Username:target@example.test',
  noFreeze: false,
  noDeactivate: false,
  keepPermsets: false,
  keepPermsetGroups: false,
  keepLicenses: false,
  keepPublicGroups: false,
  keepQueues: false,
  personas: [],
  allPersonas: false,
  personaSource: 'file' as const,
  freeze: false,
  deactivate: false,
});

const lifecycleUser = (actionKey: string) => ({
  key: 'Username:target@example.test',
  userId: '005target',
  userName: 'Target User',
  username: 'target@example.test',
  status: 'planned' as const,
  actions: [{ key: actionKey, label: actionKey }],
  skipped: [],
  warnings: [],
  errors: [],
});

const lifecycleResult = (changed = true, actionKey = 'frozen', failed = 0): LifecycleResult => ({
  summary: { total: (changed ? 1 : 0) + failed, changed: changed ? 1 : 0, unchanged: 0, failed },
  users: changed ? [lifecycleUser(actionKey)] : [],
});

const lifecyclePlan = (changed = true, actionKey = 'frozen'): FreezePlan =>
  ({
    updates: changed ? ([{ Id: '0LLtarget', IsFrozen: true }] as unknown[]) : [],
    users: changed ? [lifecycleUser(actionKey)] : [],
    warnings: [],
  } as unknown as FreezePlan);

const stripUser = (status: 'changed' | 'failed' | 'planned' | 'unchanged' = 'planned') => ({
  key: 'Username:target@example.test',
  id: '005target',
  username: 'target@example.test',
  status,
  actions: [],
  skipped: [],
  warnings: [],
  errors: status === 'failed' ? ['User could not be resolved'] : [],
});

const heldAssignmentRecord = (id: string, apiName = 'support') => ({
  Id: id,
  ['wdn_User__c']: '005target',
  ['wdn_Persona__r']: { ['wdn_Api_Name__c']: apiName },
});

const stripPlan = (hasDml = true, failed = 0): StripPlan => {
  const result = stripUser(hasDml ? 'planned' : 'unchanged');
  return {
    states: [
      {
        target: {
          key: result.key,
          Id: '005target',
          IsActive: true,
          username: result.username,
          field: 'Username',
          value: 'target@example.test',
          order: 0,
        },
        result,
        steps: hasDml
          ? [
              {
                kind: 'delete',
                sobject: 'PermissionSetAssignment',
                ids: ['0PAtarget'],
                actionKey: 'removedPermissionSet',
                items: [{ id: '0PSsupport', apiName: 'Support', type: 'PermissionSet' }],
              },
            ]
          : [],
        hasDml,
      },
    ],
    errors:
      failed > 0
        ? [{ key: result.key, field: 'Username', value: 'target@example.test', message: 'failed', order: 0 }]
        : [],
    preview: {
      summary: { total: 1 + failed, changed: hasDml ? 1 : 0, unchanged: hasDml ? 0 : 1, failed },
      users: failed > 0 ? [stripUser('failed')] : [result],
    },
    warnings: [],
  };
};

const failedLifecyclePlan = (actionKey = 'frozen'): FreezePlan =>
  ({
    updates: [],
    users: [{ ...lifecycleUser(actionKey), status: 'failed', actions: [], errors: ['User could not be resolved'] }],
    warnings: [],
  } as unknown as FreezePlan);

const restorePlan = (changed = true): RestorePlan => ({
  preview: lifecycleResult(changed, 'assignedPermissionSet'),
  users: [],
  warnings: [],
  errors: [],
});

const provisionResult = (changed = true, failed = 0): ProvisionResult =>
  ({
    summary: { total: (changed ? 1 : 0) + failed, created: 0, updated: changed ? 1 : 0, failed, warnings: 0 },
    users: changed
      ? [
          {
            key: 'target',
            personas: [],
            matchedBy: 'Username',
            matchValue: 'target@example.test',
            matched: true,
            status: 'updated',
            actions: ['updated'],
            errors: [],
            relatedRecords: [],
          },
        ]
      : failed > 0
      ? [
          {
            key: 'failed-target',
            personas: [],
            matchedBy: 'Username',
            matchValue: 'failed@example.test',
            matched: false,
            status: 'failed',
            actions: [],
            errors: ['User could not be resolved'],
            relatedRecords: [],
          },
        ]
      : [],
  } as unknown as ProvisionResult);

const provisionPlan = (changed = true): ProvisionPlan =>
  ({
    preview: provisionResult(changed),
    warnings: [],
    plans: [],
    refs: [],
    validationResults: [],
    licenses: [],
  } as unknown as ProvisionPlan);

const writeConnection = () => {
  const write = sinon.stub().resolves([{ success: true, id: '0LLtarget', errors: [] }]);
  return {
    describe: sinon.stub().resolves({ fields: [{ name: 'Username', filterable: true }] }),
    query: sinon.stub().resolves({ records: [{ Id: '005target', Username: 'target@example.test', IsActive: true }] }),
    sobject: sinon.stub().returns({ create: write, update: write, delete: write }),
    write,
  };
};

const lifecycleFlags = (connection: ReturnType<typeof writeConnection>, dryRun: boolean) => ({
  'target-org': { getConnection: () => connection },
  user: 'Username:target@example.test',
  'users-def': undefined,
  'external-id': undefined,
  'input-format': undefined,
  'csv-list-delimiter': undefined,
  'no-prompt': true,
  'dry-run': dryRun,
  'api-version': undefined,
  interactive: false,
});

const provisionFlags = (connection: ReturnType<typeof writeConnection>, usersDef: string, dryRun: boolean) => ({
  'target-org': { getConnection: () => connection },
  'users-def': usersDef,
  'personas-def': undefined,
  'persona-source': 'file',
  'related-def': undefined,
  'external-id': undefined,
  'input-format': undefined,
  'csv-list-delimiter': undefined,
  'fuzzy-username': false,
  'cleanup-on-failure': false,
  'fail-on-insufficient-license': false,
  'log-to-org': false,
  'log-detail': 'summary',
  'no-prompt': true,
  'dry-run': dryRun,
  'api-version': undefined,
  interactive: false,
});

const restoreFlags = (connection: ReturnType<typeof writeConnection>, snapshot: string, dryRun: boolean) => ({
  'target-org': { getConnection: () => connection },
  snapshot,
  'no-prompt': true,
  'dry-run': dryRun,
  'api-version': undefined,
  interactive: false,
});

const personaImportFlags = (connection: ReturnType<typeof personaWriteConnection>, input: string, dryRun: boolean) => ({
  'target-org': { getConnection: () => connection },
  input,
  prune: true,
  'dry-run': dryRun,
  'api-version': undefined,
});

describe('sfd warden write operations', () => {
  afterEach(() => sinon.restore());

  it('declares unsafe retries and serializable plans for every write', () => {
    const writes = operations.operations.filter((operation) => operation.kind === 'write');

    expect(writes.map((operation) => operation.descriptor.id)).to.deep.equal([
      'warden.provision',
      'warden.restore',
      'warden.freeze',
      'warden.unfreeze',
      'warden.strip',
      'warden.persona-import',
    ]);
    for (const operation of writes) {
      expect(operation.descriptor.retry).to.equal('unsafe');
      expect(operation.descriptor.effects).to.include('org-write');
    }
  });

  it('declares the strip write surface, including destructive snapshot effects', () => {
    const operation = operations.operations.find((candidate) => candidate.descriptor.id === 'warden.strip');
    expect(operation?.kind).to.equal('write');
    expect(operation?.descriptor.retry).to.equal('unsafe');
    expect(operation?.descriptor.effects).to.deep.equal(['org-write', 'destructive', 'local-write']);
    expect(
      operation?.descriptor.optionsSchema.safeParse({
        user: 'Username:target@example.test',
        personas: ['support'],
        allPersonas: true,
      }).success
    ).to.equal(false);
  });

  it('keeps write-free strip plans effect-free and reports their failed users', async () => {
    const operation = stripOperation();
    const corePlan = stripPlan(false, 1);
    const connection = writeConnection();
    const planContext = context(mkdtempSync(join(tmpdir(), 'warden-sfd-strip-no-change-')));
    sinon.stub(strip, 'plan').resolves(corePlan);

    const plan = await operation.plan(connection as never, stripOptions(), planContext);

    expect(connection.sobject.called).to.equal(false);
    expect(plan.effects).to.deep.equal([]);
    expect(planContext.failures).to.equal(1);
  });

  it('applies JSON-round-tripped strip plans and reports apply failures', async () => {
    const operation = stripOperation();
    const corePlan = stripPlan();
    const connection = writeConnection();
    const result = {
      summary: { total: 1, changed: 0, unchanged: 0, failed: 1 },
      users: [stripUser('failed')],
    } as LifecycleResult;
    sinon.stub(strip, 'plan').resolves(corePlan);
    const coreApply = sinon.stub(strip, 'apply').resolves(result);

    const plan = await operation.plan(
      connection as never,
      stripOptions(),
      context(mkdtempSync(join(tmpdir(), 'warden-sfd-strip-round-trip-')))
    );
    const roundTrippedPlan = JSON.parse(JSON.stringify(plan)) as typeof plan;
    const applyContext = context(mkdtempSync(join(tmpdir(), 'warden-sfd-strip-apply-')));

    expect(roundTrippedPlan).to.deep.equal(plan);
    expect(plan.effects).to.deep.equal(['org-write', 'destructive']);
    expect(await operation.apply(connection as never, roundTrippedPlan, applyContext)).to.deep.equal(result);
    expect(coreApply.calledOnce).to.equal(true);
    expect(applyContext.failures).to.equal(1);
  });

  for (const personaSource of ['org', 'file'] as const) {
    it(`plans strip in two passes and scopes ledger provenance for the ${personaSource} source`, async () => {
      const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-strip-plan-'));
      writeFileSync(
        join(directory, 'users.json'),
        JSON.stringify({ users: [{ Username: 'target@example.test', personas: ['support'] }] })
      );
      writeFileSync(join(directory, 'personas.json'), JSON.stringify({ personas: { support: {} } }));
      const corePlan = stripPlan();
      const secondState = {
        ...corePlan.states[0],
        target: { ...corePlan.states[0].target, Id: '005other', value: 'other@example.test' },
      };
      const corePlanner = sinon.stub(strip, 'plan').resolves(corePlan);
      corePlanner.onFirstCall().resolves({ ...corePlan, states: [...corePlan.states, secondState] });
      const query = sinon.stub().resolves({ records: [] });
      query.withArgs(sinon.match(`FROM ${PERSONA_ASSIGNMENT_OBJECT} WHERE`)).resolves({
        records: [heldAssignmentRecord('a0Aassignment')],
      });
      query.withArgs(sinon.match(`FROM ${WARDEN_LEDGER_OBJECT} WHERE`)).resolves({
        records: [
          { ...heldAssignmentRecord('a0Lledger'), ['wdn_Target_Id__c']: '0PSsupport' },
          { Id: 'a0Lunscoped', ['wdn_User__c']: '005target', ['wdn_Target_Id__c']: '0PSother' },
        ],
      });
      const connection = {
        query,
        describe: sinon.stub().callsFake(async (name: string) => ({
          name,
          fields: name === WARDEN_LEDGER_OBJECT ? [{ name: 'wdn_Persona__c' }] : [],
        })),
      };

      const plan = await stripOperation().plan(
        connection as never,
        {
          ...stripOptions(),
          user: undefined,
          usersDef: 'users.json',
          personasDef: 'personas.json',
          personas: ['support'],
          personaSource,
        },
        context(directory)
      );

      expect(corePlanner.callCount).to.equal(2);
      const ledgerDescribe = connection.describe.withArgs(WARDEN_LEDGER_OBJECT);
      if (personaSource === 'org') {
        sinon.assert.callOrder(corePlanner, query, ledgerDescribe);
      } else {
        sinon.assert.callOrder(ledgerDescribe, corePlanner, query);
      }
      expect(corePlanner.secondCall.args[1].ledgerTargets).to.deep.equal([
        { userId: '005target', targetId: '0PSsupport', persona: 'support' },
      ]);
      const queriedIds = personaSource === 'org' ? "'005target'" : "'005target','005other'";
      expect(query.lastCall.args[0]).to.include(`wdn_User__c IN (${queriedIds})`);
      expect(plan.planned).to.deep.include({
        removedPersonasByUser: { '005target': ['support'] },
        ledgerProvenance: [
          { id: 'a0Lledger', userId: '005target', targetId: '0PSsupport', persona: 'support' },
          { id: 'a0Lunscoped', userId: '005target', targetId: '0PSother' },
        ],
      });
    });
  }

  for (const allPersonas of [false, true]) {
    it(`revokes newly Active org assignments after an empty plan-time read (allPersonas: ${allPersonas})`, async () => {
      const operation = stripOperation();
      const corePlan = stripPlan(false);
      sinon.stub(strip, 'plan').resolves(corePlan);
      sinon.stub(strip, 'apply').resolves(corePlan.preview);
      const connection = writeConnection();
      connection.query.resolves({ records: [] });
      connection.describe.withArgs(PERSONA_OBJECT).resolves({ name: PERSONA_OBJECT, fields: [] });
      connection.query
        .withArgs(sinon.match(`FROM ${PERSONA_OBJECT} WHERE`))
        .resolves({ records: [persona('support')] });
      const assignments = connection.query.withArgs(sinon.match(`FROM ${PERSONA_ASSIGNMENT_OBJECT} WHERE`));
      assignments.onFirstCall().resolves({ records: [] });
      assignments.onSecondCall().resolves({
        records: [heldAssignmentRecord('a0AnewSupport'), heldAssignmentRecord('a0AnewOther', 'other')],
      });
      connection.describe.withArgs(PERSONA_ASSIGNMENT_OBJECT).resolves({
        name: PERSONA_ASSIGNMENT_OBJECT,
        fields: ['wdn_Status__c', 'wdn_Revoked_On__c', 'wdn_Revoked_By__c'].map((name) => ({ name })),
      });
      connection.describe.withArgs(WARDEN_RUN_OBJECT).resolves({
        name: WARDEN_RUN_OBJECT,
        fields: ['wdn_Mode__c', 'wdn_Source_System__c'].map((name) => ({ name })),
      });
      const updateAssignments = sinon.stub().resolves([{ success: true, id: 'a0AnewSupport' }]);
      connection.sobject.withArgs(PERSONA_ASSIGNMENT_OBJECT).returns({ update: updateAssignments });
      const ctx = context(tmpdir());
      const plan = await operation.plan(
        connection as never,
        { ...stripOptions(), personaSource: 'org', personas: allPersonas ? [] : ['support'], allPersonas },
        ctx
      );

      expect(plan.planned).to.deep.include({ heldAssignments: [], removedPersonasByUser: {} });
      await operation.apply(connection as never, JSON.parse(JSON.stringify(plan)) as typeof plan, ctx);

      sinon.assert.calledOnce(updateAssignments);
      const rows = updateAssignments.firstCall.args[0] as Array<{ Id: string; wdn_Status__c: string }>;
      expect(rows.map((row) => row.Id)).to.deep.equal(
        allPersonas ? ['a0AnewSupport', 'a0AnewOther'] : ['a0AnewSupport']
      );
      expect(rows.every((row) => row.wdn_Status__c === 'Revoked')).to.equal(true);
    });
  }

  for (const scenario of [
    {
      title: 'writes persona revocation bookkeeping after a successful strip apply',
      runFails: false,
      hasPersona: true,
      notices: [],
    },
    {
      title: 'revokes the new Active assignment instead of the assignment revoked since planning',
      runFails: false,
      hasPersona: true,
      activeAssignmentId: 'a0Areplacement',
      notices: [],
    },
    {
      title: 'falls back to the planned assignment and warns when the Active assignment read fails',
      runFails: false,
      hasPersona: true,
      readFails: true,
      notices: [
        'Could not read Warden persona assignments: assignment read failed. Using assignments from the strip plan.',
      ],
    },
    {
      title: 'revokes the assignment but skips the ledger with one warning when the Revoke run fails',
      runFails: true,
      hasPersona: true,
      notices: [
        'Revoke run could not be saved; skipped ledger revocation bookkeeping (the ledger guard requires wdn_Revoked_By_Run__c). Warden org run batch 1/1 write failed: Revoke run insert failed',
      ],
    },
    {
      title: 'skips unscoped ledger rows on older packages and reports their count',
      runFails: false,
      hasPersona: false,
      notices: ['1 ledger row(s) have no persona (package lacks Grant.wdn_Persona__c); not revoked.'],
    },
  ]) {
    it(scenario.title, async () => {
      const operation = stripOperation();
      const corePlan = stripPlan();
      const result = {
        summary: { total: 1, changed: 1, unchanged: 0, failed: 0 },
        users: [
          {
            ...stripUser('changed'),
            actions: [{ key: 'removedPermissionSet', items: [{ id: '0PSsupport' }] }],
          },
        ],
      } as LifecycleResult;
      const createRun = sinon.stub().resolves([{ success: true, id: 'a0Rrun' }]);
      if (scenario.runFails) createRun.rejects(new Error('Revoke run insert failed'));
      const updateAssignments = sinon.stub().resolves([{ success: true, id: 'a0Aassignment' }]);
      const updateLedger = sinon.stub().resolves([{ success: true, id: 'a0Lledger' }]);
      const assignmentId = scenario.activeAssignmentId ?? 'a0Aassignment';
      const plannedLedgerRecords = [
        {
          Id: 'a0Lledger',
          ['wdn_User__c']: '005target',
          ['wdn_Target_Id__c']: '0PSsupport',
          ...(scenario.hasPersona ? { ['wdn_Persona__r']: { ['wdn_Api_Name__c']: 'support' } } : {}),
        },
        ...(scenario.hasPersona
          ? [
              {
                Id: 'a0Lretained',
                ['wdn_User__c']: '005target',
                ['wdn_Target_Id__c']: '0PSsupport',
                ['wdn_Persona__r']: { ['wdn_Api_Name__c']: 'retained' },
              },
              {
                Id: 'a0LnotRemoved',
                ['wdn_User__c']: '005target',
                ['wdn_Target_Id__c']: '0PSother',
                ['wdn_Persona__r']: { ['wdn_Api_Name__c']: 'support' },
              },
              {
                Id: 'a0LotherUser',
                ['wdn_User__c']: '005other',
                ['wdn_Target_Id__c']: '0PSsupport',
                ['wdn_Persona__r']: { ['wdn_Api_Name__c']: 'support' },
              },
            ]
          : []),
      ];
      const query = sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes(`FROM ${PERSONA_ASSIGNMENT_OBJECT}`)) {
          if (scenario.readFails) throw new Error('assignment read failed');
          return {
            records: [heldAssignmentRecord(assignmentId), heldAssignmentRecord('a0Aretained', 'retained')],
          };
        }
        if (soql.includes(`FROM ${WARDEN_LEDGER_OBJECT}`)) {
          return { records: plannedLedgerRecords };
        }
        return { records: [] };
      });
      const connection = {
        query,
        tooling: installedWardenBaseTooling,
        describe: sinon.stub().callsFake(async (objectName: string) => ({
          name: objectName,
          fields:
            objectName === PERSONA_ASSIGNMENT_OBJECT
              ? [{ name: 'wdn_Status__c' }, { name: 'wdn_Revoked_On__c' }, { name: 'wdn_Revoked_By__c' }]
              : objectName === WARDEN_LEDGER_OBJECT
              ? [
                  { name: 'wdn_Revoked_On__c' },
                  { name: 'wdn_Revoked_By_Run__c' },
                  ...(scenario.hasPersona ? [{ name: 'wdn_Persona__c' }] : []),
                ]
              : [{ name: 'wdn_Mode__c' }, { name: 'wdn_Source_System__c' }],
        })),
        identity: sinon.stub().resolves({ ['user_id']: '005operator' }),
        sobject: sinon.stub().callsFake((objectName: string) => ({
          create: objectName === WARDEN_RUN_OBJECT ? createRun : sinon.stub(),
          update:
            objectName === PERSONA_ASSIGNMENT_OBJECT
              ? updateAssignments
              : objectName === WARDEN_LEDGER_OBJECT
              ? updateLedger
              : sinon.stub(),
        })),
      };
      sinon.stub(strip, 'apply').resolves(result);
      const plan = {
        effects: ['org-write', 'destructive'] as Effect[],
        summary: 'strip 1 user(s): 1 with changes',
        preview: corePlan.preview,
        warnings: [],
        planned: {
          core: corePlan,
          personaMode: true,
          heldAssignments: [{ id: 'a0Aassignment', userId: '005target', persona: 'support' }],
          ledgerProvenance: [
            {
              id: 'a0Lledger',
              userId: '005target',
              persona: scenario.hasPersona ? 'support' : undefined,
              targetId: '0PSsupport',
            },
            ...(scenario.hasPersona
              ? [
                  { id: 'a0Lretained', userId: '005target', persona: 'retained', targetId: '0PSsupport' },
                  { id: 'a0LnotRemoved', userId: '005target', persona: 'support', targetId: '0PSother' },
                  { id: 'a0LotherUser', userId: '005other', persona: 'support', targetId: '0PSsupport' },
                ]
              : []),
          ],
          removedPersonasByUser: { '005target': ['support'] },
        },
      };

      const applyContext = context(mkdtempSync(join(tmpdir(), 'warden-sfd-strip-persona-')));
      await operation.apply(connection as never, JSON.parse(JSON.stringify(plan)) as typeof plan, applyContext);

      expect(query.callCount).to.equal(2);
      expect(query.firstCall.args[0]).to.include("WHERE wdn_User__c IN ('005target') AND wdn_Status__c = 'Active'");
      expect(query.secondCall.args[0]).to.include(`FROM ${WARDEN_LEDGER_OBJECT}`);
      expect(createRun.calledOnce).to.equal(true);
      sinon.assert.callOrder(query, createRun, updateAssignments);
      expect(createRun.firstCall.args[0]).to.deep.equal([
        { ['wdn_Mode__c']: 'Revoke', ['wdn_Source_System__c']: 'warden-cli' },
      ]);
      expect(updateAssignments.calledOnce).to.equal(true);
      const assignmentRows = updateAssignments.firstCall.args[0] as Array<Record<string, unknown>>;
      expect(assignmentRows).to.have.length(1);
      expect(assignmentRows[0]).to.deep.include({
        Id: assignmentId,
        ['wdn_Status__c']: 'Revoked',
        ['wdn_Revoked_By__c']: '005operator',
      });
      expect(applyContext.notices).to.deep.equal(scenario.notices);
      if (scenario.runFails || !scenario.hasPersona) {
        expect(updateLedger.called).to.equal(false);
        return;
      }
      expect(updateLedger.calledOnce).to.equal(true);
      sinon.assert.callOrder(updateAssignments, updateLedger);
      const ledgerRows = updateLedger.firstCall.args[0] as Array<Record<string, unknown>>;
      expect(ledgerRows).to.have.length(1);
      expect(ledgerRows[0]).to.deep.include({
        Id: 'a0Lledger',
        ['wdn_Revoked_By_Run__c']: 'a0Rrun',
        ['wdn_Revoked_On__c']: assignmentRows[0]['wdn_Revoked_On__c'],
      });
    });
  }

  it('uses one apply-time removal map and refreshed ledger provenance for sfd strip apply', async () => {
    const operation = stripOperation();
    const corePlan = stripPlan();
    const result = {
      summary: { total: 1, changed: 1, unchanged: 0, failed: 0 },
      users: [
        {
          ...stripUser('changed'),
          actions: [{ key: 'removedPermissionSet', items: [{ id: '0PSsupport' }] }],
        },
      ],
    } as LifecycleResult;
    const createRun = sinon.stub().resolves([{ success: true, id: 'a0Rrun' }]);
    const updateAssignments = sinon.stub().resolves([{ success: true, id: 'a0AnewSupport' }]);
    const updateLedger = sinon.stub().resolves([{ success: true, id: 'a0LnewLedger' }]);
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes(`FROM ${PERSONA_ASSIGNMENT_OBJECT}`)) {
        return {
          records: [heldAssignmentRecord('a0AnewSupport', 'support'), heldAssignmentRecord('a0Aother', 'other')],
        };
      }
      if (soql.includes(`FROM ${WARDEN_LEDGER_OBJECT}`)) {
        return {
          records: [
            {
              Id: 'a0LnewLedger',
              ['wdn_User__c']: '005target',
              ['wdn_Target_Id__c']: '0PSsupport',
              ['wdn_Persona__r']: { ['wdn_Api_Name__c']: 'support' },
            },
            {
              Id: 'a0LotherPersona',
              ['wdn_User__c']: '005target',
              ['wdn_Target_Id__c']: '0PSsupport',
              ['wdn_Persona__r']: { ['wdn_Api_Name__c']: 'other' },
            },
          ],
        };
      }
      return { records: [] };
    });
    const connection = {
      query,
      tooling: installedWardenBaseTooling,
      describe: sinon.stub().callsFake(async (objectName: string) => ({
        name: objectName,
        fields:
          objectName === PERSONA_ASSIGNMENT_OBJECT
            ? [{ name: 'wdn_Status__c' }, { name: 'wdn_Revoked_On__c' }, { name: 'wdn_Revoked_By__c' }]
            : objectName === WARDEN_LEDGER_OBJECT
            ? [{ name: 'wdn_Revoked_On__c' }, { name: 'wdn_Revoked_By_Run__c' }, { name: 'wdn_Persona__c' }]
            : [{ name: 'wdn_Mode__c' }, { name: 'wdn_Source_System__c' }],
      })),
      identity: sinon.stub().resolves({ ['user_id']: '005operator' }),
      sobject: sinon.stub().callsFake((objectName: string) => ({
        create: objectName === WARDEN_RUN_OBJECT ? createRun : sinon.stub(),
        update:
          objectName === PERSONA_ASSIGNMENT_OBJECT
            ? updateAssignments
            : objectName === WARDEN_LEDGER_OBJECT
            ? updateLedger
            : sinon.stub(),
      })),
    };
    sinon.stub(strip, 'apply').resolves(result);
    const plan = {
      effects: ['org-write', 'destructive'] as Effect[],
      summary: 'strip 1 user(s): 1 with changes',
      preview: corePlan.preview,
      warnings: [],
      planned: {
        core: corePlan,
        personaMode: true,
        heldAssignments: [],
        ledgerProvenance: [
          { id: 'a0LstaleLedger', userId: '005target', persona: 'stale', targetId: '0PSsupport' },
        ],
        removedPersonasByUser: {},
        orgPersonaSelection: { personas: ['support'], allPersonas: false },
      },
    };
    const applyContext = context(mkdtempSync(join(tmpdir(), 'warden-sfd-strip-diverge-')));
    await operation.apply(connection as never, JSON.parse(JSON.stringify(plan)) as typeof plan, applyContext);

    const assignmentRows = updateAssignments.firstCall.args[0] as Array<{ Id: string }>;
    const ledgerRows = updateLedger.firstCall.args[0] as Array<{ Id: string }>;
    expect(assignmentRows.map((row) => row.Id)).to.deep.equal(['a0AnewSupport']);
    expect(ledgerRows.map((row) => row.Id)).to.deep.equal(['a0LnewLedger']);
    expect(applyContext.notices).to.deep.equal([]);
  });

  it('falls back to planned ledger provenance and warns when ledger refresh fails during strip apply', async () => {
    const operation = stripOperation();
    const corePlan = stripPlan();
    const result = {
      summary: { total: 1, changed: 1, unchanged: 0, failed: 0 },
      users: [
        {
          ...stripUser('changed'),
          actions: [{ key: 'removedPermissionSet', items: [{ id: '0PSsupport' }] }],
        },
      ],
    } as LifecycleResult;
    const createRun = sinon.stub().resolves([{ success: true, id: 'a0Rrun' }]);
    const updateAssignments = sinon.stub().resolves([{ success: true, id: 'a0Aassignment' }]);
    const updateLedger = sinon.stub().resolves([{ success: true, id: 'a0Lplanned' }]);
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes(`FROM ${PERSONA_ASSIGNMENT_OBJECT}`)) {
        return { records: [heldAssignmentRecord('a0Aassignment', 'support')] };
      }
      if (soql.includes(`FROM ${WARDEN_LEDGER_OBJECT}`)) {
        throw new Error('ledger read failed');
      }
      return { records: [] };
    });
    const connection = {
      query,
      tooling: installedWardenBaseTooling,
      describe: sinon.stub().callsFake(async (objectName: string) => ({
        name: objectName,
        fields:
          objectName === PERSONA_ASSIGNMENT_OBJECT
            ? [{ name: 'wdn_Status__c' }, { name: 'wdn_Revoked_On__c' }, { name: 'wdn_Revoked_By__c' }]
            : objectName === WARDEN_LEDGER_OBJECT
            ? [{ name: 'wdn_Revoked_On__c' }, { name: 'wdn_Revoked_By_Run__c' }, { name: 'wdn_Persona__c' }]
            : [{ name: 'wdn_Mode__c' }, { name: 'wdn_Source_System__c' }],
      })),
      identity: sinon.stub().resolves({ ['user_id']: '005operator' }),
      sobject: sinon.stub().callsFake((objectName: string) => ({
        create: objectName === WARDEN_RUN_OBJECT ? createRun : sinon.stub(),
        update:
          objectName === PERSONA_ASSIGNMENT_OBJECT
            ? updateAssignments
            : objectName === WARDEN_LEDGER_OBJECT
            ? updateLedger
            : sinon.stub(),
      })),
    };
    sinon.stub(strip, 'apply').resolves(result);
    const plan = {
      effects: ['org-write', 'destructive'] as Effect[],
      summary: 'strip 1 user(s): 1 with changes',
      preview: corePlan.preview,
      warnings: [],
      planned: {
        core: corePlan,
        personaMode: true,
        heldAssignments: [{ id: 'a0Aassignment', userId: '005target', persona: 'support' }],
        ledgerProvenance: [
          { id: 'a0Lplanned', userId: '005target', persona: 'support', targetId: '0PSsupport' },
        ],
        removedPersonasByUser: { '005target': ['support'] },
      },
    };
    const applyContext = context(mkdtempSync(join(tmpdir(), 'warden-sfd-strip-ledger-fallback-')));
    await operation.apply(connection as never, JSON.parse(JSON.stringify(plan)) as typeof plan, applyContext);

    expect(applyContext.notices).to.deep.equal([
      'Could not read Warden ledger provenance: ledger read failed. Using ledger provenance from the strip plan.',
    ]);
    const ledgerRows = updateLedger.firstCall.args[0] as Array<{ Id: string }>;
    expect(ledgerRows.map((row) => row.Id)).to.deep.equal(['a0Lplanned']);
  });

  it('writes strip snapshots before DML and skips DML when snapshot writing fails', async () => {
    const operation = stripOperation();
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-strip-snapshot-'));
    const snapshot = join(directory, 'snapshot.json');
    const corePlan = stripPlan();
    const connection = {
      query: sinon.stub().resolves({ records: [] }),
      sobject: sinon.stub(),
    };
    const result = { summary: { total: 1, changed: 1, unchanged: 0, failed: 0 }, users: [stripUser('changed')] };
    const coreApply = sinon.stub(strip, 'apply').callsFake(async () => {
      expect(existsSync(snapshot)).to.equal(true);
      return result;
    });
    const plan = {
      effects: ['org-write', 'destructive', 'local-write'] as Effect[],
      summary: 'strip 1 user(s): 1 with changes',
      preview: corePlan.preview,
      warnings: [],
      planned: {
        core: corePlan,
        personaMode: false,
        heldAssignments: [],
        removedPersonasByUser: {},
      },
      snapshot,
    };

    await operation.apply(connection as never, plan, context(directory));
    expect(coreApply.calledOnce).to.equal(true);

    coreApply.resetHistory();
    try {
      await operation.apply(connection as never, { ...plan, snapshot: directory }, context(directory));
      expect.fail('Expected writing a snapshot to a directory to fail.');
    } catch {
      // The snapshot error is expected; the safety assertion is that no DML followed it.
    }
    expect(coreApply.notCalled).to.equal(true);
  });

  it('plans persona imports without DML, narrows no-change effects, and survives JSON round-tripping', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-persona-write-'));
    writeFileSync(join(directory, 'personas.json'), JSON.stringify({ personas: { support: {} } }));
    const conn = personaConnection([persona('support')]);

    const plan = await personaImportOperation().plan(
      conn as never,
      { input: 'personas.json', prune: true },
      context(directory)
    );

    expect(conn.sobject.called).to.equal(false);
    expect(plan.effects).to.deep.equal([]);
    expect(JSON.parse(JSON.stringify(plan))).to.deep.equal(plan);
  });

  it('marks persona pruning that removes components destructive and makes apply errors unsafe', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-persona-prune-'));
    writeFileSync(join(directory, 'personas.json'), JSON.stringify({ personas: {} }));
    const conn = personaConnection([persona('support')]);
    const operation = personaImportOperation();
    const plan = await operation.plan(conn as never, { input: 'personas.json', prune: true }, context(directory));

    expect(plan.effects).to.deep.equal(['org-write', 'destructive']);
    writeFileSync(join(directory, 'personas.json'), JSON.stringify({ personas: { support: {} } }));
    const failingConn = personaConnection([persona('support')]);
    const failingPlan = await operation.plan(failingConn as never, { input: 'personas.json' }, context(directory));
    try {
      await operation.apply(failingConn as never, failingPlan, context(directory));
      expect.fail('Expected persona import apply to fail with the stubbed connection.');
    } catch (error) {
      expect((error as { retryable?: string }).retryable).to.equal('unsafe');
    }
  });

  it('matches persona import command preview and apply output when pruning', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-persona-parity-'));
    const input = join(directory, 'personas.json');
    writeFileSync(input, JSON.stringify({ personas: { support: {} } }));
    const operation = personaImportOperation();

    const operationPlan = await operation.plan(
      personaWriteConnection() as never,
      { input: 'personas.json', prune: true },
      context(directory)
    );
    const previewConnection = personaWriteConnection();
    sinon
      .stub(PersonaImport.prototype as unknown as Record<string, unknown>, 'parse')
      .resolves({ flags: personaImportFlags(previewConnection, input, true) });
    expect(await PersonaImport.run(['--json'])).to.deep.equal(operationPlan.preview);
    expect(previewConnection.sobject.notCalled).to.equal(true);

    sinon.restore();
    const applyConnection = personaWriteConnection();
    const operationResult = await operation.apply(applyConnection as never, operationPlan, context(directory));
    const commandConnection = personaWriteConnection();
    sinon
      .stub(PersonaImport.prototype as unknown as Record<string, unknown>, 'parse')
      .resolves({ flags: personaImportFlags(commandConnection, input, false) });
    expect(await PersonaImport.run(['--json'])).to.deep.equal(operationResult);
    expect(operationPlan.effects).to.deep.equal(['org-write', 'destructive']);
    expect(applyConnection.remove.calledOnceWithExactly(['c01'])).to.equal(true);
    expect(commandConnection.remove.calledOnceWithExactly(['c01'])).to.equal(true);
  });

  it('aligns persona diff, dry-run, sfd plan effects, and apply for normalized component keys', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-persona-normalized-'));
    const input = join(directory, 'personas.json');
    const operation = personaImportOperation();
    const diffOperation = operations.operations.find((candidate) => candidate.descriptor.id === 'warden.persona-diff');
    if (diffOperation?.kind !== 'read') throw new Error('Missing read operation warden.persona-diff');

    // Case 1: case/whitespace-only variant and repeated reference with lowercase org type.
    const existingLowercase = [
      {
        Id: 'c01',
        [COMPONENT_PERSONA_FIELD]: 'a01',
        [COMPONENT_TYPE_FIELD]: 'permission set',
        [COMPONENT_REFERENCE_FIELD]: 'Ops_Read',
      },
    ];
    writeFileSync(input, JSON.stringify({ personas: { support: { permissionSets: ['  ops_read  ', 'OPS_READ'] } } }));

    const noOpPlan = await operation.plan(
      personaComponentConnection(existingLowercase) as never,
      { input: 'personas.json', prune: true },
      context(directory)
    );
    expect(noOpPlan.effects).to.deep.equal([]);
    expect(noOpPlan.preview).to.deep.equal({ added: [], removed: [], changed: [] });
    expect(
      await (
        diffOperation as unknown as {
          run: (conn: unknown, options: { input: string }, ctx: FailureContext) => Promise<PersonaDiff>;
        }
      ).run(personaComponentConnection(existingLowercase), { input: 'personas.json' }, context(directory))
    ).to.deep.equal(noOpPlan.preview);

    const diffConn = personaComponentConnection(existingLowercase);
    sinon.stub(PersonaDiffCommand.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: { 'target-org': { getConnection: () => diffConn }, input, 'api-version': undefined },
    });
    expect(await PersonaDiffCommand.run(['--json'])).to.deep.equal(noOpPlan.preview);
    sinon.restore();

    const dryRunConn = personaComponentConnection(existingLowercase);
    sinon
      .stub(PersonaImport.prototype as unknown as Record<string, unknown>, 'parse')
      .resolves({ flags: personaImportFlags(dryRunConn, input, true) });
    expect(await PersonaImport.run(['--json'])).to.deep.equal(noOpPlan.preview);
    expect(dryRunConn.sobject.notCalled).to.equal(true);
    sinon.restore();

    const noOpApplyConn = personaComponentConnection(existingLowercase);
    const noOpApplyResult = await operation.apply(noOpApplyConn as never, noOpPlan, context(directory));
    expect(noOpApplyResult).to.deep.equal({ personas: 1, components: 1, prunedComponents: 0 });
    expect(noOpApplyConn.create.notCalled).to.equal(true);
    expect(noOpApplyConn.remove.notCalled).to.equal(true);

    // Case 2: adding a component alongside a case/whitespace variant is non-destructive when pruning.
    writeFileSync(input, JSON.stringify({ personas: { support: { permissionSets: ['  ops_read  ', 'New_Perm'] } } }));
    const addPlan = await operation.plan(
      personaComponentConnection(existingLowercase) as never,
      { input: 'personas.json', prune: true },
      context(directory)
    );
    expect(addPlan.effects).to.deep.equal(['org-write']);
    expect(addPlan.preview.changed).to.have.length(1);
    expect(addPlan.preview.changed[0].before.permissionSets).to.deep.equal(['Ops_Read']);
    expect(addPlan.preview.changed[0].after.permissionSets).to.deep.equal(['  ops_read  ', 'New_Perm']);

    const addDryRunConn = personaComponentConnection(existingLowercase);
    sinon
      .stub(PersonaImport.prototype as unknown as Record<string, unknown>, 'parse')
      .resolves({ flags: personaImportFlags(addDryRunConn, input, true) });
    expect(await PersonaImport.run(['--json'])).to.deep.equal(addPlan.preview);
    sinon.restore();

    const addApplyConn = personaComponentConnection(existingLowercase);
    const addApplyResult = await operation.apply(addApplyConn as never, addPlan, context(directory));
    expect(addApplyResult).to.deep.equal({ personas: 1, components: 2, prunedComponents: 0 });
    expect(
      addApplyConn.create.calledOnceWithExactly([
        {
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: 'New_Perm',
        },
      ])
    ).to.equal(true);
    expect(addApplyConn.remove.notCalled).to.equal(true);

    // Case 3: moving the same reference to a different component type IS destructive when pruning.
    writeFileSync(input, JSON.stringify({ personas: { support: { queues: ['ops_read'] } } }));
    const moveTypePlan = await operation.plan(
      personaComponentConnection(existingLowercase) as never,
      { input: 'personas.json', prune: true },
      context(directory)
    );
    expect(moveTypePlan.effects).to.deep.equal(['org-write', 'destructive']);

    const moveTypeApplyConn = personaComponentConnection(existingLowercase);
    const moveTypeApplyResult = await operation.apply(moveTypeApplyConn as never, moveTypePlan, context(directory));
    expect(moveTypeApplyResult).to.deep.equal({ personas: 1, components: 1, prunedComponents: 1 });
    expect(
      moveTypeApplyConn.create.calledOnceWithExactly([
        {
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Queue',
          [COMPONENT_REFERENCE_FIELD]: 'ops_read',
        },
      ])
    ).to.equal(true);
    expect(moveTypeApplyConn.remove.calledOnceWithExactly(['c01'])).to.equal(true);
  });
});

describe('sfd warden write operation parity and safety', () => {
  const $$ = new TestContext();

  beforeEach(() => {
    stubSfCommandUx($$.SANDBOX);
  });

  afterEach(() => {
    process.exitCode = undefined;
    sinon.restore();
    $$.restore();
  });

  it('rejects lifecycle requests with both or neither target before planning', async () => {
    await Promise.all(
      (
        [
          ['warden.freeze', freeze],
          ['warden.unfreeze', unfreeze],
        ] as const
      ).map(async ([id, core]) => {
        const operation = writeOperation(id);
        const plan = sinon.stub(core, 'plan');
        const conn = writeConnection();

        await Promise.all(
          [{}, { user: 'Username:target@example.test', usersDef: 'users.json' }].map(async (options) => {
            try {
              await operation.plan(conn as never, options, context(tmpdir()));
              expect.fail(`Expected ${id} to reject invalid lifecycle targets.`);
            } catch (error) {
              expect((error as Error).message).to.include('user');
              expect(plan.notCalled).to.equal(true);
            }
          })
        );

        expect(operation.descriptor.optionsSchema.safeParse({}).success).to.equal(false);
        expect(
          operation.descriptor.optionsSchema.safeParse({ user: 'Username:target@example.test', usersDef: 'users.json' })
            .success
        ).to.equal(false);
        plan.restore();
      })
    );
  });

  for (const [id, command, core, options, actionKey] of [
    ['warden.freeze', UserFreeze, freeze, { user: 'Username:target@example.test' }, 'frozen'],
    ['warden.unfreeze', UserUnfreeze, unfreeze, { user: 'Username:target@example.test' }, 'unfrozen'],
  ] as const) {
    it(`${id} plans without DML, survives JSON, and matches command preview and apply output`, async () => {
      const directory = mkdtempSync(join(tmpdir(), `warden-sfd-${id}-`));
      const operation = writeOperation(id);
      sinon.stub(core, 'plan').resolves(lifecyclePlan(true, actionKey));
      sinon.stub(core, 'apply').resolves(lifecycleResult(true, actionKey));

      const planConnection = writeConnection();
      const planContext = context(directory);
      const plan = await operation.plan(planConnection as never, options, planContext);
      expect(planConnection.sobject.called).to.equal(false);
      expect(JSON.parse(JSON.stringify(plan))).to.deep.equal(plan);
      expect(planContext.failures).to.equal(0);

      const previewConnection = writeConnection();
      sinon
        .stub(command.prototype as unknown as Record<string, unknown>, 'parse')
        .resolves({ flags: lifecycleFlags(previewConnection, true) });
      expect(await command.run(['--json'])).to.deep.equal(plan.preview);

      sinon.restore();
      sinon.stub(core, 'plan').resolves(lifecyclePlan(true, actionKey));
      sinon.stub(core, 'apply').resolves(lifecycleResult(true, actionKey));
      const applyConnection = writeConnection();
      const applyPlan = await operation.plan(applyConnection as never, options, context(directory));
      const applyContext = context(directory);
      const operationResult = await operation.apply(applyConnection as never, applyPlan, applyContext);
      expect(applyContext.failures).to.equal(0);
      sinon
        .stub(command.prototype as unknown as Record<string, unknown>, 'parse')
        .resolves({ flags: lifecycleFlags(writeConnection(), false) });
      expect(await command.run(['--json'])).to.deep.equal(operationResult);
    });

    it(`${id} narrows no-change plans and labels apply failures unsafe`, async () => {
      const operation = writeOperation(id);
      sinon.stub(core, 'plan').resolves(lifecyclePlan(false));
      sinon.stub(core, 'apply').rejects(new Error('write failed'));
      const connection = writeConnection();
      const plan = await operation.plan(connection as never, options, context(tmpdir()));
      expect(plan.effects).to.deep.equal([]);
      try {
        await operation.apply(connection as never, plan, context(tmpdir()));
        expect.fail('Expected apply to fail.');
      } catch (error) {
        expect((error as { retryable?: string }).retryable).to.equal('unsafe');
      }
    });
  }

  it('provision plans without DML, survives JSON, and matches command preview and apply output', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-provision-'));
    writeFileSync(join(directory, 'users.json'), JSON.stringify({ users: [] }));
    const operation = writeOperation('warden.provision');
    sinon.stub(provision, 'plan').resolves(provisionPlan());
    sinon.stub(provision, 'apply').resolves(provisionResult());

    const planConnection = writeConnection();
    const planContext = context(directory);
    const plan = await operation.plan(
      planConnection as never,
      { usersDef: 'users.json', personaSource: 'file' },
      planContext
    );
    expect(planConnection.sobject.called).to.equal(false);
    expect(JSON.parse(JSON.stringify(plan))).to.deep.equal(plan);
    expect(planContext.failures).to.equal(0);

    const previewConnection = writeConnection();
    sinon
      .stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse')
      .resolves({ flags: provisionFlags(previewConnection, join(directory, 'users.json'), true) });
    expect(await UserProvision.run(['--json'])).to.deep.equal(plan.preview);

    sinon.restore();
    sinon.stub(provision, 'plan').resolves(provisionPlan());
    sinon.stub(provision, 'apply').resolves(provisionResult());
    const applyConnection = writeConnection();
    const applyPlan = await operation.plan(
      applyConnection as never,
      { usersDef: 'users.json', personaSource: 'file' },
      context(directory)
    );
    const applyContext = context(directory);
    const operationResult = await operation.apply(applyConnection as never, applyPlan, applyContext);
    expect(applyContext.failures).to.equal(0);
    sinon
      .stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse')
      .resolves({ flags: provisionFlags(writeConnection(), join(directory, 'users.json'), false) });
    expect(await UserProvision.run(['--json'])).to.deep.equal(operationResult);
  });

  it('provision carries ledger reference capture through JSON and writes it after apply', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-provision-ledger-'));
    writeFileSync(join(directory, 'users.json'), JSON.stringify({ users: [] }));
    const operation = writeOperation('warden.provision');
    const assignmentCreate = sinon.stub().resolves([{ success: true, id: '0Pa-assignment' }]);
    const ledgerCreate = sinon.stub().resolves([{ success: true, id: 'a-ledger' }]);
    const conn = {
      describe: sinon
        .stub()
        .callsFake(async (objectName: string) =>
          objectName === 'wdn_Provisioned_Grant__c' ? { name: objectName, fields: [] } : { name: undefined, fields: [] }
        ),
      query: sinon
        .stub()
        .callsFake(async (soql: string) =>
          soql.includes('FROM PermissionSet') ? { records: [{ Id: '0PS-support', Name: 'Support' }] } : { records: [] }
        ),
      sobject: sinon.stub().callsFake((objectName: string) => ({
        create: objectName === 'PermissionSetAssignment' ? assignmentCreate : ledgerCreate,
      })),
    };
    sinon.stub(provision, 'plan').callsFake(async (connection) => {
      await connection.query("SELECT Id, Name FROM PermissionSet WHERE Name = 'Support'");
      return provisionPlan();
    });
    sinon.stub(provision, 'apply').callsFake(async (connection) => {
      await connection
        .sobject('PermissionSetAssignment')
        .create([{ AssigneeId: '005target', PermissionSetId: '0PS-support' }]);
      return provisionResult();
    });

    const plan = await operation.plan(
      conn as never,
      { usersDef: 'users.json', personaSource: 'file' },
      context(directory)
    );
    expect(plan.ledger).to.not.equal(undefined);
    const roundTrippedPlan = JSON.parse(JSON.stringify(plan)) as typeof plan;
    const result = await operation.apply(conn as never, roundTrippedPlan, context(directory));

    expect(result).to.deep.include({ personaSource: 'file (no --personas-def)' });
    expect(assignmentCreate.calledOnce).to.equal(true);
    expect(ledgerCreate.calledOnce).to.equal(true);
    const ledgerRows = ledgerCreate.firstCall.args[0] as Array<Record<string, unknown>>;
    expect(ledgerRows[0]).to.deep.include({
      ['wdn_User__c']: '005target',
      ['wdn_Type__c']: 'Permission Set',
      ['wdn_Target_Id__c']: '0PS-support',
      ['wdn_Target_Label__c']: 'Support',
    });
  });

  it('provision reports ledger write failures without changing its result or failed-user count', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-provision-ledger-failure-'));
    writeFileSync(join(directory, 'users.json'), JSON.stringify({ users: [] }));
    const operation = writeOperation('warden.provision');
    const assignmentCreate = sinon.stub().resolves([{ success: true, id: '0Pa-assignment' }]);
    const ledgerCreate = sinon.stub().rejects(new Error('ledger unavailable'));
    const conn = {
      describe: sinon
        .stub()
        .callsFake(async (objectName: string) =>
          objectName === 'wdn_Provisioned_Grant__c' ? { name: objectName, fields: [] } : { name: undefined, fields: [] }
        ),
      query: sinon
        .stub()
        .callsFake(async (soql: string) =>
          soql.includes('FROM PermissionSet') ? { records: [{ Id: '0PS-support', Name: 'Support' }] } : { records: [] }
        ),
      sobject: sinon.stub().callsFake((objectName: string) => ({
        create: objectName === 'PermissionSetAssignment' ? assignmentCreate : ledgerCreate,
      })),
    };
    const expected = provisionResult(true, 1);
    expect(expected.summary.failed).to.equal(1);
    sinon.stub(provision, 'plan').callsFake(async (connection) => {
      await connection.query("SELECT Id, Name FROM PermissionSet WHERE Name = 'Support'");
      return provisionPlan();
    });
    sinon.stub(provision, 'apply').callsFake(async (connection) => {
      await connection
        .sobject('PermissionSetAssignment')
        .create([{ AssigneeId: '005target', PermissionSetId: '0PS-support' }]);
      return expected;
    });

    const plan = await operation.plan(
      conn as never,
      { usersDef: 'users.json', personaSource: 'file' },
      context(directory)
    );
    const applyContext = context(directory);
    const roundTrippedPlan = JSON.parse(JSON.stringify(plan)) as typeof plan;
    const result = await operation.apply(conn as never, roundTrippedPlan, applyContext);

    expect(result).to.deep.include(expected);
    expect(applyContext.failures).to.equal((result as ProvisionResult).summary.failed);
    expect(ledgerCreate.calledOnce).to.equal(true);
    expect(applyContext.notices).to.deep.include('Warden org ledger batch 1/1 write failed: ledger unavailable');
  });

  it('provision flushes captured grants before propagating a core apply failure', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-provision-ledger-core-failure-'));
    writeFileSync(join(directory, 'users.json'), JSON.stringify({ users: [] }));
    const operation = writeOperation('warden.provision');
    const assignmentCreate = sinon.stub().resolves([{ success: true, id: '0Pa-assignment' }]);
    const ledgerCreate = sinon.stub().resolves([{ success: true, id: 'a-ledger' }]);
    const conn = {
      tooling: installedWardenBaseTooling,
      describe: sinon
        .stub()
        .callsFake(async (objectName: string) =>
          objectName === 'wdn_Provisioned_Grant__c' ? { name: objectName, fields: [] } : { name: undefined, fields: [] }
        ),
      query: sinon.stub().resolves({ records: [] }),
      sobject: sinon.stub().callsFake((objectName: string) => ({
        create: objectName === 'PermissionSetAssignment' ? assignmentCreate : ledgerCreate,
      })),
    };
    sinon.stub(provision, 'plan').resolves(provisionPlan());
    const originalError = new Error('core apply failed');
    sinon.stub(provision, 'apply').callsFake(async (connection) => {
      await connection
        .sobject('PermissionSetAssignment')
        .create([{ AssigneeId: '005target', PermissionSetId: '0PS-support' }]);
      throw originalError;
    });

    const plan = await operation.plan(
      conn as never,
      { usersDef: 'users.json', personaSource: 'file' },
      context(directory)
    );
    const applyContext = context(directory);
    try {
      const roundTrippedPlan = JSON.parse(JSON.stringify(plan)) as typeof plan;
      await operation.apply(conn as never, roundTrippedPlan, applyContext);
      expect.fail('Expected apply to fail.');
    } catch (error) {
      expect(error).to.equal(originalError);
      expect((error as { retryable?: string }).retryable).to.equal('unsafe');
      expect(ledgerCreate.calledOnce).to.equal(true);
    }
    const ledgerRows = ledgerCreate.firstCall.args[0] as Array<Record<string, unknown>>;
    expect(ledgerRows).to.have.length(1);
    expect(ledgerRows[0]).to.include({ ['wdn_User__c']: '005target', ['wdn_Target_Id__c']: '0PS-support' });
    expect(ledgerRows[0]).not.to.have.property('wdn_Persona__c');
    expect(applyContext.notices).to.deep.equal([
      'Warden org ledger persona attribution is unavailable because provisioning apply did not return a result.',
    ]);
  });

  it('provision preserves persona provenance and reports unresolved personas after JSON round-tripping', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-provision-ledger-personas-'));
    writeFileSync(join(directory, 'users.json'), JSON.stringify({ users: [] }));
    writeFileSync(
      join(directory, 'personas.json'),
      JSON.stringify({
        personas: { support: { permissionSets: ['Support'] }, missing: { permissionSets: ['Support'] } },
      })
    );
    const operation = writeOperation('warden.provision');
    const assignmentCreate = sinon.stub().resolves([{ success: true, id: '0Pa-assignment' }]);
    const ledgerCreate = sinon.stub().resolves([{ success: true, id: 'a-ledger' }]);
    const conn = {
      describe: sinon
        .stub()
        .callsFake(async (objectName: string) =>
          objectName === 'wdn_Provisioned_Grant__c'
            ? { name: objectName, fields: [{ name: 'wdn_Persona__c' }] }
            : { name: undefined, fields: [] }
        ),
      query: sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes('FROM PermissionSet')) return { records: [{ Id: '0PS-support', Name: 'Support' }] };
        if (soql.includes('FROM wdn_Persona__c'))
          return { records: [{ Id: 'a-support', ['wdn_Api_Name__c']: 'support' }] };
        return { records: [] };
      }),
      sobject: sinon.stub().callsFake((objectName: string) => ({
        create: objectName === 'PermissionSetAssignment' ? assignmentCreate : ledgerCreate,
      })),
    };
    const expected = {
      ...provisionResult(),
      users: [
        {
          ...provisionResult().users[0],
          id: '005target',
          personas: ['support', 'missing'],
        },
      ],
    } as ProvisionResult;
    sinon.stub(provision, 'plan').callsFake(async (connection) => {
      await connection.query("SELECT Id, Name FROM PermissionSet WHERE Name = 'Support'");
      return provisionPlan();
    });
    sinon.stub(provision, 'apply').callsFake(async (connection) => {
      await connection
        .sobject('PermissionSetAssignment')
        .create([{ AssigneeId: '005target', PermissionSetId: '0PS-support' }]);
      return expected;
    });

    const plan = await operation.plan(
      conn as never,
      { usersDef: 'users.json', personasDef: 'personas.json', personaSource: 'file' },
      context(directory)
    );
    const applyContext = context(directory);
    const roundTrippedPlan = JSON.parse(JSON.stringify(plan)) as typeof plan;
    await operation.apply(conn as never, roundTrippedPlan, applyContext);

    const ledgerRows = ledgerCreate.firstCall.args[0] as Array<Record<string, unknown>>;
    const supportRow = ledgerRows.find((row) => row['wdn_Persona__c'] === 'a-support');
    const unresolvedRow = ledgerRows.find((row) => row['wdn_Persona__c'] === undefined);
    expect(supportRow).to.deep.include({
      ['wdn_User__c']: '005target',
      ['wdn_Persona__c']: 'a-support',
      ['wdn_Type__c']: 'Permission Set',
      ['wdn_Target_Id__c']: '0PS-support',
    });
    expect(unresolvedRow).to.deep.include({
      ['wdn_User__c']: '005target',
      ['wdn_Type__c']: 'Permission Set',
      ['wdn_Target_Id__c']: '0PS-support',
    });
    expect(applyContext.notices).to.deep.include(
      'Warden org ledger provenance is unavailable for persona(s): missing.'
    );
  });

  it('provision narrows no-change plans and labels apply failures unsafe', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-provision-no-change-'));
    writeFileSync(join(directory, 'users.json'), JSON.stringify({ users: [] }));
    const operation = writeOperation('warden.provision');
    sinon.stub(provision, 'plan').resolves(provisionPlan(false));
    sinon.stub(provision, 'apply').rejects(new Error('write failed'));
    const connection = writeConnection();
    const plan = await operation.plan(
      connection as never,
      { usersDef: 'users.json', personaSource: 'file' },
      context(directory)
    );
    expect(plan.effects).to.deep.equal([]);
    try {
      await operation.apply(connection as never, plan, context(directory));
      expect.fail('Expected apply to fail.');
    } catch (error) {
      expect((error as { retryable?: string }).retryable).to.equal('unsafe');
    }
  });

  it('restore plans without DML, survives JSON, and matches command preview and apply output', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-restore-'));
    const snapshot = join(directory, 'snapshot.json');
    writeFileSync(snapshot, JSON.stringify({ snapshotVersion: 1, capturedAt: '', users: [] }));
    const operation = writeOperation('warden.restore');
    sinon.stub(restore, 'plan').resolves(restorePlan());
    sinon.stub(restore, 'apply').resolves(lifecycleResult(true, 'assignedPermissionSet'));

    const planConnection = writeConnection();
    const planContext = context(directory);
    const plan = await operation.plan(planConnection as never, { snapshot: 'snapshot.json' }, planContext);
    expect(planConnection.sobject.called).to.equal(false);
    expect(JSON.parse(JSON.stringify(plan))).to.deep.equal(plan);
    expect(planContext.failures).to.equal(0);

    const previewConnection = writeConnection();
    sinon
      .stub(UserRestore.prototype as unknown as Record<string, unknown>, 'parse')
      .resolves({ flags: restoreFlags(previewConnection, snapshot, true) });
    expect(await UserRestore.run(['--json'])).to.deep.equal(plan.preview);

    sinon.restore();
    sinon.stub(restore, 'plan').resolves(restorePlan());
    sinon.stub(restore, 'apply').resolves(lifecycleResult(true, 'assignedPermissionSet'));
    const applyConnection = writeConnection();
    const applyPlan = await operation.plan(applyConnection as never, { snapshot: 'snapshot.json' }, context(directory));
    const applyContext = context(directory);
    const operationResult = await operation.apply(applyConnection as never, applyPlan, applyContext);
    expect(applyContext.failures).to.equal(0);
    sinon
      .stub(UserRestore.prototype as unknown as Record<string, unknown>, 'parse')
      .resolves({ flags: restoreFlags(writeConnection(), snapshot, false) });
    expect(await UserRestore.run(['--json'])).to.deep.equal(operationResult);
  });

  it('restore narrows no-change plans and labels apply failures unsafe', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-restore-no-change-'));
    writeFileSync(join(directory, 'snapshot.json'), JSON.stringify({ snapshotVersion: 1, capturedAt: '', users: [] }));
    const operation = writeOperation('warden.restore');
    sinon.stub(restore, 'plan').resolves(restorePlan(false));
    sinon.stub(restore, 'apply').rejects(new Error('write failed'));
    const connection = writeConnection();
    const plan = await operation.plan(connection as never, { snapshot: 'snapshot.json' }, context(directory));
    expect(plan.effects).to.deep.equal([]);
    try {
      await operation.apply(connection as never, plan, context(directory));
      expect.fail('Expected apply to fail.');
    } catch (error) {
      expect((error as { retryable?: string }).retryable).to.equal('unsafe');
    }
  });

  it('reports failed users from every write plan and apply', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-report-failures-'));
    writeFileSync(join(directory, 'users.json'), JSON.stringify({ users: [] }));
    writeFileSync(join(directory, 'snapshot.json'), JSON.stringify({ snapshotVersion: 1, capturedAt: '', users: [] }));
    const provisionOperation = writeOperation('warden.provision');
    const provisionFailure = provisionResult(false, 1);
    sinon.stub(provision, 'plan').resolves({ ...provisionPlan(false), preview: provisionFailure });
    sinon.stub(provision, 'apply').resolves(provisionFailure);
    const provisionPlanContext = context(directory);
    const provisionPlanResult = await provisionOperation.plan(
      writeConnection() as never,
      { usersDef: 'users.json', personaSource: 'file' },
      provisionPlanContext
    );
    expect(provisionPlanContext.failures, 'provision plan').to.equal(1);
    const provisionApplyContext = context(directory);
    await provisionOperation.apply(writeConnection() as never, provisionPlanResult, provisionApplyContext);
    expect(provisionApplyContext.failures, 'provision apply').to.equal(1);

    const restoreOperation = writeOperation('warden.restore');
    const restoreFailure = lifecycleResult(false, 'assignedPermissionSet', 1);
    sinon.stub(restore, 'plan').resolves({ ...restorePlan(false), preview: restoreFailure });
    sinon.stub(restore, 'apply').resolves(restoreFailure);
    const restorePlanContext = context(directory);
    const restorePlanResult = await restoreOperation.plan(
      writeConnection() as never,
      { snapshot: 'snapshot.json' },
      restorePlanContext
    );
    expect(restorePlanContext.failures, 'restore plan').to.equal(1);
    const restoreApplyContext = context(directory);
    await restoreOperation.apply(writeConnection() as never, restorePlanResult, restoreApplyContext);
    expect(restoreApplyContext.failures, 'restore apply').to.equal(1);

    await Promise.all(
      (
        [
          ['warden.freeze', freeze, 'frozen'],
          ['warden.unfreeze', unfreeze, 'unfrozen'],
        ] as const
      ).map(async ([id, core, actionKey]) => {
        const operation = writeOperation(id);
        const planned = failedLifecyclePlan(actionKey);
        const applied = lifecycleResult(false, actionKey, 1);
        sinon.stub(core, 'plan').resolves(planned);
        sinon.stub(core, 'apply').resolves(applied);
        const planContext = context(directory);
        const plan = await operation.plan(
          writeConnection() as never,
          { user: 'Username:target@example.test' },
          planContext
        );
        expect((plan.preview as LifecycleResult).summary).to.deep.equal(summarizeLifecycle(planned.users));
        expect(planContext.failures, `${id} plan`).to.equal(1);
        const applyContext = context(directory);
        await operation.apply(writeConnection() as never, plan, applyContext);
        expect(applyContext.failures, `${id} apply`).to.equal(1);
      })
    );
  });

  it('works with older sfd hosts that do not support failure reporting', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'warden-sfd-legacy-host-'));
    writeFileSync(join(directory, 'users.json'), JSON.stringify({ users: [] }));
    sinon.stub(provision, 'plan').resolves(provisionPlan());
    const legacyContext = context(directory);
    delete legacyContext.reportFailures;

    await writeOperation('warden.provision').plan(
      writeConnection() as never,
      { usersDef: 'users.json', personaSource: 'file' },
      legacyContext
    );
  });
});
