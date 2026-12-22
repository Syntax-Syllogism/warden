/* eslint-disable camelcase */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TestContext } from '@salesforce/core/testSetup';
import { stubSfCommandUx } from '@salesforce/sf-plugins-core';
import { expect } from 'chai';
import sinon from 'sinon';
import {
  provision,
  renderProvisionHuman,
  type ProvisionPlan,
  type ProvisionOptions,
  type PersonaDefinitionsFile,
} from '@syntax-syllogism/warden-core';
import { applyProvisionWithLegacyOutput } from '../../../src/userShared/useCaseOptions.js';
import UserProvision from '../../../src/commands/warden/provision.js';
import { WARDEN_ITEM_OBJECT, WARDEN_LEDGER_OBJECT, WARDEN_RUN_OBJECT } from '../../../src/userShared/orgWrites.js';
import {
  COMPONENT_PERSONA_FIELD,
  COMPONENT_REFERENCE_FIELD,
  COMPONENT_TYPE_FIELD,
  PERSONA_ACTIVE_FIELD,
  PERSONA_API_NAME_FIELD,
  PERSONA_COMPONENT_OBJECT,
  PERSONA_OBJECT,
} from '../../../src/userShared/personas.js';
import { checkLegacyOutput } from './outputParity.js';

type ProvisionUserRequest = ProvisionOptions & { connection: unknown };
type PersonaDocument = PersonaDefinitionsFile;

type FakeConnection = {
  describe: sinon.SinonStub;
  query: sinon.SinonStub;
  sobject: sinon.SinonStub;
  sobjectMap: Record<string, { create: sinon.SinonStub; update: sinon.SinonStub; delete: sinon.SinonStub }>;
  instanceUrl: string;
};

const provisionCsvHeader = 'userKey,userId,userName,username,personas,matchedBy,status,action,detail,error';

const makeSuccessResults = (items: unknown, prefix: string): Array<{ success: true; id: string; errors: [] }> => {
  const records = Array.isArray(items) ? items : [items];
  return records.map((_, idx) => ({
    success: true as const,
    id: `${prefix}${String(idx + 1).padStart(13, '0')}AAA`,
    errors: [] as [],
  }));
};

const bulkSuccessStub = (prefix: string): sinon.SinonStub =>
  sinon.stub().callsFake(async (items: unknown) => makeSuccessResults(items, prefix));

const createFakeConnection = (instanceUrl = 'https://myorg.my.salesforce.com'): FakeConnection => {
  const sobjectMap: Record<string, { create: sinon.SinonStub; update: sinon.SinonStub; delete: sinon.SinonStub }> = {
    User: {
      create: bulkSuccessStub('005xx000000000'),
      update: bulkSuccessStub('005xx000000000'),
      delete: bulkSuccessStub('005xx000000000'),
    },
    UserLogin: {
      create: bulkSuccessStub('0LLxx000000000'),
      update: bulkSuccessStub('0LLxx000000000'),
      delete: bulkSuccessStub('0LLxx000000000'),
    },
    PermissionSetAssignment: {
      create: bulkSuccessStub('0PSxx000000000'),
      update: bulkSuccessStub('0PSxx000000000'),
      delete: bulkSuccessStub('0PSxx000000000'),
    },
    GroupMember: {
      create: bulkSuccessStub('0GMxx000000000'),
      update: bulkSuccessStub('0GMxx000000000'),
      delete: bulkSuccessStub('0GMxx000000000'),
    },
  };
  return {
    instanceUrl,
    describe: sinon.stub().resolves({
      fields: [
        { name: 'Username', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'LastName', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'FirstName', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'Email', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'Alias', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'TimeZoneSidKey', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'LocaleSidKey', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'EmailEncodingKey', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'LanguageLocaleKey', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'ProfileId', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'UserRoleId', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'Title', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'Department', createable: true, updateable: true, filterable: true, externalId: false },
        {
          name: 'UserPermissionKnowledgeUser',
          createable: true,
          updateable: true,
          filterable: true,
          externalId: false,
        },
        { name: 'FederationIdentifier', createable: true, updateable: true, filterable: true, externalId: true },
      ],
    }),
    query: sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserRole')) return { records: [] };
      return { records: [] };
    }),
    sobject: sinon.stub().callsFake((name: string) => sobjectMap[name] ?? sobjectMap.User),
    sobjectMap,
  };
};

const emptyProvisionResult = () => ({
  summary: { total: 0, created: 0, updated: 0, failed: 0, warnings: 0 },
  users: [],
});

const captureProvisionRequests = (): ProvisionUserRequest[] => {
  const requests: ProvisionUserRequest[] = [];
  sinon.stub(provision, 'plan').callsFake(async (connection, options) => {
    requests.push({ ...options, connection });
    return { preview: emptyProvisionResult(), warnings: [] } as unknown as ProvisionPlan;
  });
  return requests;
};

const stubProvisionParse = (
  fakeConn: FakeConnection,
  usersPath: string,
  personasPath?: string,
  personaSource?: 'file' | 'org'
): void => {
  sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
    flags: {
      'target-org': { getConnection: () => fakeConn },
      'users-def': usersPath,
      'personas-def': personasPath,
      'persona-source': personaSource,
      'external-id': undefined,
      'no-prompt': true,
      'dry-run': true,
      'api-version': undefined,
    },
  });
};

const configureOrgPersonaQueries = (fakeConn: FakeConnection, document: PersonaDocument): void => {
  const personaEntries = Object.entries(document.personas);
  const ids = new Map(personaEntries.map(([name], index) => [name, `a01persona${index}`]));
  fakeConn.query.callsFake(async (soql: string) => {
    if (soql.includes(`FROM ${PERSONA_OBJECT}`)) {
      return {
        records: personaEntries.map(([name]) => ({
          Id: ids.get(name),
          [PERSONA_API_NAME_FIELD]: name,
          [PERSONA_ACTIVE_FIELD]: true,
        })),
      };
    }
    if (soql.includes(`FROM ${PERSONA_COMPONENT_OBJECT}`)) {
      const components = [
        ['permissionSets', 'Permission Set'],
        ['permissionSetGroups', 'Permission Set Group'],
        ['publicGroups', 'Public Group'],
        ['queues', 'Queue'],
      ] as const;
      return {
        records: personaEntries.flatMap(([name, persona]) =>
          components.flatMap(([field, type]) =>
            (persona[field] ?? []).map((reference, index) => ({
              Id: `a02component${name}${field}${index}`,
              [COMPONENT_PERSONA_FIELD]: ids.get(name),
              [COMPONENT_TYPE_FIELD]: type,
              [COMPONENT_REFERENCE_FIELD]: reference,
            }))
          )
        ),
      };
    }
    return { records: [] };
  });
};

const writeLicenseAwareDefinitions = (dir: string): { usersPath: string; personasPath: string } => {
  const usersPath = join(dir, 'license-users.json');
  const personasPath = join(dir, 'license-personas.json');
  const defaults = {
    LastName: 'License',
    Alias: 'license',
    TimeZoneSidKey: 'America/Los_Angeles',
    LocaleSidKey: 'en_US',
    EmailEncodingKey: 'UTF-8',
    LanguageLocaleKey: 'en_US',
  };
  writeFileSync(
    usersPath,
    JSON.stringify({
      users: [
        { ...defaults, Username: 'admin-one@example.test', FederationIdentifier: 'NEW-1', personas: ['admin'] },
        { ...defaults, Username: 'admin-two@example.test', FederationIdentifier: 'NEW-2', personas: ['admin'] },
        { ...defaults, Username: 'standard@example.test', FederationIdentifier: 'NEW-3', personas: ['standard'] },
        { ...defaults, Username: 'inactive@example.test', FederationIdentifier: 'NEW-4', personas: ['inactive'] },
        { ...defaults, Username: 'existing@example.test', FederationIdentifier: 'EXISTING', personas: ['admin'] },
      ],
    })
  );
  writeFileSync(
    personasPath,
    JSON.stringify({
      personas: {
        admin: { profile: 'Admin' },
        standard: { profile: 'Standard' },
        inactive: { profile: 'Inactive' },
      },
    })
  );
  return { usersPath, personasPath };
};

const configureLicenseAwareQueries = (
  fakeConn: FakeConnection,
  adminTotalLicenses = 1,
  inactiveStatus = 'Inactive'
): void => {
  fakeConn.query.callsFake(async (soql: string) => {
    if (soql.includes('FROM Profile')) {
      return {
        records: [
          {
            Id: '00eadmin00000001AAA',
            Name: 'Admin',
            UserLicenseId: '0ULadmin0000001AAA',
            UserLicense: { Name: 'Salesforce', MasterLabel: 'Salesforce' },
          },
          {
            Id: '00estandard00001AAA',
            Name: 'Standard',
            UserLicenseId: '0ULstandard00001AAA',
            UserLicense: { Name: 'Platform', MasterLabel: 'Platform' },
          },
          {
            Id: '00einactive00001AAA',
            Name: 'Inactive',
            UserLicenseId: '0ULinactive000001AAA',
            UserLicense: { Name: 'Inactive', MasterLabel: 'Inactive' },
          },
        ],
      };
    }
    if (soql.includes('FROM UserLicense')) {
      return {
        records: [
          {
            Id: '0ULadmin0000001AAA',
            Name: 'Salesforce',
            MasterLabel: 'Salesforce',
            TotalLicenses: adminTotalLicenses,
            UsedLicenses: 0,
            Status: 'Active',
          },
          {
            Id: '0ULstandard00001AAA',
            Name: 'Platform',
            MasterLabel: 'Platform',
            TotalLicenses: -1,
            UsedLicenses: 100,
            Status: 'Active',
          },
          {
            Id: '0ULinactive000001AAA',
            Name: 'Inactive',
            MasterLabel: 'Inactive',
            TotalLicenses: 100,
            UsedLicenses: 0,
            Status: inactiveStatus,
          },
        ],
      };
    }
    if (soql.includes('FROM User WHERE FederationIdentifier IN')) {
      return { records: [{ Id: '005existing00001AAA', IsActive: true, FederationIdentifier: 'EXISTING' }] };
    }
    if (soql.includes('FROM UserLogin')) return { records: [] };
    return { records: [] };
  });
};

describe('warden user provision command', () => {
  const $$ = new TestContext();
  let sfCommandStubs: ReturnType<typeof stubSfCommandUx>;
  const warningMessages = (): string[] =>
    sfCommandStubs.warn
      .getCalls()
      .map(({ args: [warning] }) => warning)
      .filter((warning) => typeof warning === 'string');

  let verifyLegacyOutput: () => void;

  beforeEach(function () {
    verifyLegacyOutput = checkLegacyOutput(this.currentTest!.title);
    sfCommandStubs = stubSfCommandUx($$.SANDBOX);
  });

  afterEach(() => {
    process.exitCode = undefined;
    sinon.restore();
    $$.restore();
    verifyLegacyOutput();
  });

  it('keeps live license shortfalls out of the legacy warning summary', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-live-license-test-'));
    const { usersPath, personasPath } = writeLicenseAwareDefinitions(dir);
    configureLicenseAwareQueries(fakeConn);
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': false,
        'fail-on-insufficient-license': true,
      },
    });
    const result = await UserProvision.run(['--json']);
    expect(result.summary.warnings).to.equal(0);
    expect(result).not.to.have.property('licenses');
    expect(fakeConn.sobjectMap.User.create.called).to.equal(true);
  });

  it('dry-run does not perform write operations', async () => {
    const fakeConn = createFakeConnection();
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': 'test/fixtures/user-def.json',
        'personas-def': 'test/fixtures/persona-def.json',
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': true,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.summary.total).to.be.greaterThan(0);
    expect(fakeConn.sobject.called).to.equal(false);
  });

  it('rejects a non-interactive CSV related definition before accessing the org', async () => {
    const fakeConn = createFakeConnection();
    const directory = mkdtempSync(join(tmpdir(), 'warden-provision-csv-related-validation-'));
    const usersPath = join(directory, 'users.csv');
    const relatedPath = join(directory, 'related.json');
    writeFileSync(usersPath, 'Username\nuser@example.test\n');
    writeFileSync(relatedPath, JSON.stringify({ relationships: {} }));
    const getConnection = sinon.spy(() => fakeConn);
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection },
        'users-def': usersPath,
        'related-def': relatedPath,
        'input-format': 'csv',
        'no-prompt': true,
        'dry-run': false,
      },
    });

    try {
      await UserProvision.run(['--json']);
      expect.fail('Expected CSV users with a related definition to be rejected.');
    } catch (error) {
      expect((error as Error).message).to.equal(
        '--related-def requires a JSON --users-def. CSV user definitions cannot select relationships.'
      );
    }

    expect(getConnection.notCalled).to.equal(true);
    expect(fakeConn.describe.notCalled).to.equal(true);
    expect(fakeConn.query.notCalled).to.equal(true);
    expect(fakeConn.sobject.notCalled).to.equal(true);
  });

  it('reports dry-run user-license headroom for net-new users', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-license-test-'));
    const { usersPath, personasPath } = writeLicenseAwareDefinitions(dir);
    configureLicenseAwareQueries(fakeConn);
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': true,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run([]);

    expect(result.licenses).to.deep.equal([
      { licenseName: 'Salesforce', required: 2, available: 1, unlimited: false, shortfall: 1 },
      { licenseName: 'Platform', required: 1, available: null, unlimited: true, shortfall: 0, note: 'unlimited' },
      { licenseName: 'Inactive', required: 1, available: 0, unlimited: false, shortfall: 1, note: 'status Inactive' },
    ]);
    expect(result.permissionSetLicenses).to.deep.equal({ evaluated: false, note: 'not evaluated' });
    expect(result.summary.total).to.equal(5);
    expect(result.summary.failed).to.equal(0);
    expect(result.summary.warnings).to.equal(2);
    expect(result.users.find((user) => user.id === '005existing00001AAA')?.status).to.equal('planned');
    expect(warningMessages().some((message) => message.includes('Projected shortfall'))).to.equal(true);
    expect(fakeConn.sobject.called).to.equal(false);
  });

  it('does not fail when the projected license headroom is sufficient', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-license-sufficient-test-'));
    const { usersPath, personasPath } = writeLicenseAwareDefinitions(dir);
    configureLicenseAwareQueries(fakeConn, 10, 'Active');
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': true,
        'fail-on-insufficient-license': true,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);

    expect(result.licenses?.every((license) => license.shortfall === 0)).to.equal(true);
    expect(result.licenses?.find((license) => license.unlimited)?.available).to.equal(null);
    expect(fakeConn.sobject.called).to.equal(false);
  });

  it('emits the license summary before failing on insufficient headroom', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-license-fail-test-'));
    const { usersPath, personasPath } = writeLicenseAwareDefinitions(dir);
    const outputFile = join(dir, 'provision.json');
    configureLicenseAwareQueries(fakeConn);
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': true,
        'fail-on-insufficient-license': true,
        output: 'json',
        'output-file': outputFile,
        'api-version': undefined,
      },
    });

    let error: unknown;
    try {
      await UserProvision.run(['--json']);
    } catch (caught) {
      error = caught;
    }

    expect(error).to.be.instanceOf(Error);
    expect(String((error as Error).message)).to.include('Insufficient user-license headroom');
    const emitted = JSON.parse(readFileSync(outputFile, 'utf8')) as { licenses: unknown[] };
    expect(emitted.licenses).to.have.length(3);
    expect(emitted.licenses[1]).to.deep.include({ available: null, unlimited: true, shortfall: 0 });
    expect(fakeConn.sobject.called).to.equal(false);
  });

  it('retains the license summary in the global json error response', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-license-global-json-test-'));
    const { usersPath, personasPath } = writeLicenseAwareDefinitions(dir);
    configureLicenseAwareQueries(fakeConn);
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': true,
        'fail-on-insufficient-license': true,
        'api-version': undefined,
      },
    });

    try {
      await UserProvision.run(['--json']);
    } catch {
      // The non-zero command result is asserted through the captured JSON envelope below.
    }

    expect(sfCommandStubs.logJson.calledOnce).to.equal(true);
    const envelope = sfCommandStubs.logJson.firstCall.args[0] as {
      status: number;
      result: { licenses: unknown[] };
    };
    expect(envelope.status).to.equal(1);
    expect(envelope.result.licenses).to.have.length(3);
    expect(fakeConn.sobject.called).to.equal(false);
  });

  it('keeps the command as an adapter around the provisioning use case', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-adapter-test-'));
    const usersPath = join(dir, 'users.json');
    const personasPath = join(dir, 'personas.json');
    const outputFile = join(dir, 'provision.csv');
    writeFileSync(usersPath, JSON.stringify({ users: [] }));
    writeFileSync(personasPath, JSON.stringify({ personas: {} }));
    let request: ProvisionUserRequest | undefined;
    sinon.stub(provision, 'plan').callsFake(async (connection, options) => {
      request = { ...options, connection };
      return { preview: emptyProvisionResult(), warnings: [] } as unknown as ProvisionPlan;
    });
    const apply = sinon.stub(provision, 'apply');
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': true,
        output: 'csv',
        'output-file': outputFile,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.summary.total).to.equal(0);
    expect(request?.connection).to.equal(fakeConn);
    expect(request?.usersDoc).to.deep.equal({ users: [] });
    expect(request?.personasDoc).to.deep.equal({ personas: {} });
    expect(request?.externalId).to.equal('FederationIdentifier');
    expect(apply.called).to.equal(false);
    expect(fakeConn.describe.called).to.equal(false);
    expect(fakeConn.query.called).to.equal(false);
    expect(fakeConn.sobject.called).to.equal(false);
    expect(readFileSync(outputFile, 'utf8')).to.match(new RegExp(`^${provisionCsvHeader}`));
    expect(sfCommandStubs.log.called).to.equal(false);
  });

  it('defaults to the file source when a persona definition is provided', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-persona-source-file-default-test-'));
    const usersPath = join(dir, 'users.json');
    const personasPath = join(dir, 'personas.json');
    const personasDoc = { personas: { ops: { permissionSets: ['File_Read'] } } };
    writeFileSync(usersPath, JSON.stringify({ users: [] }));
    writeFileSync(personasPath, JSON.stringify(personasDoc));
    const requests = captureProvisionRequests();
    stubProvisionParse(fakeConn, usersPath, personasPath);

    const result = await UserProvision.run(['--json']);

    expect((result as unknown as { personaSource: string }).personaSource).to.equal(`file (${personasPath}) [default]`);
    expect(requests[0]?.personasDoc).to.deep.equal(personasDoc);
    expect(fakeConn.describe.called).to.equal(false);
  });

  it('defaults to active org personas when the package is detected', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-persona-source-org-default-test-'));
    const usersPath = join(dir, 'users.json');
    const personasDoc = {
      personas: {
        ops: {
          permissionSets: ['Org_Read'],
          permissionSetGroups: ['Org_Access'],
          publicGroups: ['Org_Team'],
          queues: ['Org_Queue'],
        },
      },
    };
    writeFileSync(usersPath, JSON.stringify({ users: [] }));
    fakeConn.describe.withArgs(PERSONA_OBJECT).resolves({ name: PERSONA_OBJECT });
    configureOrgPersonaQueries(fakeConn, personasDoc);
    const requests = captureProvisionRequests();
    stubProvisionParse(fakeConn, usersPath);

    const result = await UserProvision.run(['--json']);

    expect((result as unknown as { personaSource: string }).personaSource).to.equal(
      `org (${PERSONA_OBJECT}, 1 personas)`
    );
    expect(requests[0]?.personasDoc).to.deep.equal(personasDoc);
    expect(requests[0]?.personasSupplied).to.equal(true);
    expect(fakeConn.describe.calledWith(PERSONA_OBJECT)).to.equal(true);
  });

  it('defaults to the file source without a definition when the package is absent', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-persona-source-file-fallback-test-'));
    const usersPath = join(dir, 'users.json');
    writeFileSync(usersPath, JSON.stringify({ users: [{ profile: 'Admin', Username: 'user@example.test' }] }));
    const requests = captureProvisionRequests();
    stubProvisionParse(fakeConn, usersPath);

    const result = await UserProvision.run(['--json']);

    expect((result as unknown as { personaSource: string }).personaSource).to.equal(
      'file (no --personas-def) [default]'
    );
    expect(requests[0]?.personasDoc).to.deep.equal({ personas: {} });
    expect(fakeConn.describe.calledWith(PERSONA_OBJECT)).to.equal(true);
  });

  it('uses an explicit org source without merging a supplied file', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-persona-source-org-explicit-test-'));
    const usersPath = join(dir, 'users.json');
    const personasPath = join(dir, 'personas.json');
    const fileDoc = { personas: { ops: { permissionSets: ['File_Read'] } } };
    const orgDoc = {
      personas: {
        ops: { permissionSets: ['Org_Read'], permissionSetGroups: [], publicGroups: [], queues: [] },
      },
    };
    writeFileSync(usersPath, JSON.stringify({ users: [] }));
    writeFileSync(personasPath, JSON.stringify(fileDoc));
    configureOrgPersonaQueries(fakeConn, orgDoc);
    const requests = captureProvisionRequests();
    stubProvisionParse(fakeConn, usersPath, personasPath, 'org');

    const result = await UserProvision.run(['--json']);

    expect((result as unknown as { personaSource: string }).personaSource).to.equal(
      `org (${PERSONA_OBJECT}, 1 personas)`
    );
    expect(requests[0]?.personasDoc).to.deep.equal(orgDoc);
    expect(requests[0]?.personasDoc).to.not.deep.equal(fileDoc);
  });

  it('uses an explicit file source without reading the org when both sources are supplied', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-persona-source-file-explicit-test-'));
    const usersPath = join(dir, 'users.json');
    const personasPath = join(dir, 'personas.json');
    const fileDoc = { personas: { ops: { permissionSets: ['File_Read'] } } };
    writeFileSync(usersPath, JSON.stringify({ users: [] }));
    writeFileSync(personasPath, JSON.stringify(fileDoc));
    const requests = captureProvisionRequests();
    stubProvisionParse(fakeConn, usersPath, personasPath, 'file');

    const result = await UserProvision.run(['--json']);

    expect((result as unknown as { personaSource: string }).personaSource).to.equal(`file (${personasPath})`);
    expect(requests[0]?.personasDoc).to.deep.equal(fileDoc);
    expect(fakeConn.query.called).to.equal(false);
  });

  it('passes equivalent file and org persona documents to the planning use case', async () => {
    const fileConnection = createFakeConnection();
    const orgConnection = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-persona-source-parity-test-'));
    const fileUsersPath = join(dir, 'file-users.json');
    const orgUsersPath = join(dir, 'org-users.json');
    const personasPath = join(dir, 'personas.json');
    const personasDoc = {
      personas: {
        ops: {
          permissionSets: ['Shared_Read'],
          permissionSetGroups: ['Shared_Access'],
          publicGroups: ['Shared_Team'],
          queues: ['Shared_Queue'],
        },
      },
    };
    writeFileSync(fileUsersPath, JSON.stringify({ users: [] }));
    writeFileSync(orgUsersPath, JSON.stringify({ users: [] }));
    writeFileSync(personasPath, JSON.stringify(personasDoc));
    configureOrgPersonaQueries(orgConnection, personasDoc);
    const requests = captureProvisionRequests();
    const parseStub = sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse');
    parseStub.onFirstCall().resolves({
      flags: {
        'target-org': { getConnection: () => fileConnection },
        'users-def': fileUsersPath,
        'personas-def': personasPath,
        'persona-source': 'file',
        'no-prompt': true,
        'dry-run': true,
      },
    });
    parseStub.onSecondCall().resolves({
      flags: {
        'target-org': { getConnection: () => orgConnection },
        'users-def': orgUsersPath,
        'persona-source': 'org',
        'no-prompt': true,
        'dry-run': true,
      },
    });

    await UserProvision.run(['--json']);
    await UserProvision.run(['--json']);

    expect(requests).to.have.length(2);
    expect(requests[0]?.personasDoc).to.deep.equal(personasDoc);
    expect(requests[1]?.personasDoc).to.deep.equal(personasDoc);
    expect(requests[0]?.personasDoc).to.deep.equal(requests[1]?.personasDoc);
  });

  it('reads a CSV users-def through the provisioning use case with an explicit override', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-csv-input-test-'));
    const usersPath = join(dir, 'users.json');
    writeFileSync(
      usersPath,
      'Username,LastName,Alias,TimeZoneSidKey,LocaleSidKey,EmailEncodingKey,LanguageLocaleKey,ProfileId\n' +
        'csv@example.test,CSV User,csvuser,America/Los_Angeles,en_US,UTF-8,en_US,00exx0000000001AAA\n'
    );
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': undefined,
        'external-id': undefined,
        'input-format': 'csv',
        'csv-list-delimiter': undefined,
        'no-prompt': true,
        'dry-run': true,
        'fail-on-insufficient-license': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.summary.total).to.equal(1);
    expect(result.users[0].status).to.equal('planned');
    expect(result.users[0].errors).to.deep.equal([]);
  });

  it('writes two ledger rows for a duplicated CSV persona grant', async () => {
    const versionQuery = sinon.stub().resolves({
      records: [
        {
          SubscriberPackage: { Name: 'warden-base', NamespacePrefix: null },
          SubscriberPackageVersion: { MajorVersion: 0, MinorVersion: 1, PatchVersion: 4 },
        },
      ],
    });
    const fakeConn = Object.assign(createFakeConnection(), { tooling: { query: versionQuery } });
    fakeConn.describe.withArgs(WARDEN_LEDGER_OBJECT).resolves({
      name: WARDEN_LEDGER_OBJECT,
      fields: [{ name: 'wdn_Persona__c' }],
    });
    fakeConn.describe.withArgs(WARDEN_RUN_OBJECT).resolves({ name: WARDEN_RUN_OBJECT });
    const ledgerCreate = bulkSuccessStub('a0Gxx000000000');
    const itemCreate = bulkSuccessStub('a0Ixx000000000');
    const runCreate = sinon.stub().resolves([{ success: true, id: 'a0Rrun' }]);
    const runUpdate = bulkSuccessStub('a0Rxx000000000');
    fakeConn.sobject.withArgs(WARDEN_LEDGER_OBJECT).returns({ create: ledgerCreate });
    fakeConn.sobject.withArgs(WARDEN_ITEM_OBJECT).returns({ create: itemCreate });
    fakeConn.sobject.withArgs(WARDEN_RUN_OBJECT).returns({
      create: runCreate,
      update: runUpdate,
    });
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-csv-ledger-test-'));
    const usersPath = join(dir, 'users.csv');
    const personasPath = join(dir, 'personas.json');
    writeFileSync(
      usersPath,
      'Username,LastName,Alias,TimeZoneSidKey,LocaleSidKey,EmailEncodingKey,LanguageLocaleKey,ProfileId,personas\n' +
        'csv-duplicate@example.test,CSV Duplicate,csvdup,America/Los_Angeles,en_US,UTF-8,en_US,00exx0000000001AAA,first;second\n'
    );
    writeFileSync(
      personasPath,
      JSON.stringify({
        personas: {
          first: { profile: 'Admin', permissionSets: ['Shared'] },
          second: { profile: 'Admin', permissionSets: ['Shared'] },
        },
      })
    );
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM PermissionSet WHERE Name IN')) return { records: [{ Id: '0PSshared', Name: 'Shared' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      if (soql.includes(`FROM ${PERSONA_OBJECT}`)) {
        return {
          records: [
            { Id: 'a-persona-first', [PERSONA_API_NAME_FIELD]: 'first' },
            { Id: 'a-persona-second', [PERSONA_API_NAME_FIELD]: 'second' },
          ],
        };
      }
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'input-format': 'csv',
        'csv-list-delimiter': undefined,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'log-to-org': true,
        'log-detail': 'full',
        'fail-on-insufficient-license': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);

    expect(result.users[0].status).to.equal('created');
    expect(versionQuery.calledOnce).to.equal(true);
    expect(versionQuery.calledBefore(runCreate)).to.equal(true);
    expect(warningMessages().filter((message) => message.includes('Installed warden-base 0.1.4'))).to.have.length(1);
    expect(ledgerCreate.calledOnce).to.equal(true);
    const ledgerRows = ledgerCreate.firstCall.args[0] as Array<{ wdn_Target_Id__c: string; wdn_Persona__c?: string }>;
    expect(ledgerRows).to.have.length(2);
    expect(ledgerRows.every((row) => row.wdn_Target_Id__c === '0PSshared')).to.equal(true);
    expect(ledgerRows.map((row) => row.wdn_Persona__c)).to.deep.equal(['a-persona-first', 'a-persona-second']);
    expect(itemCreate.calledOnce).to.equal(true);
    expect(runUpdate.firstCall.args[0]).to.deep.equal([
      {
        Id: 'a0Rrun',
        wdn_Planned_Count__c: result.users[0].actions.length,
        wdn_Applied_Count__c: 1,
        wdn_Error_Count__c: 0,
      },
    ]);
  });

  it('flushes captured grants and marks the Run before propagating an apply error', async () => {
    const conn = createFakeConnection();
    conn.describe.withArgs(WARDEN_LEDGER_OBJECT).resolves({ name: WARDEN_LEDGER_OBJECT });
    conn.describe.withArgs(WARDEN_RUN_OBJECT).resolves({ name: WARDEN_RUN_OBJECT });
    const ledgerCreate = bulkSuccessStub('a0Gxx000000000');
    const runUpdate = bulkSuccessStub('a0Rxx000000000');
    const runId = 'a0Rrun';
    const itemCreate = sinon.stub();
    conn.sobject.withArgs(WARDEN_LEDGER_OBJECT).returns({ create: ledgerCreate });
    conn.sobject.withArgs(WARDEN_RUN_OBJECT).returns({
      create: sinon.stub().resolves([{ success: true, id: runId }]),
      update: runUpdate,
    });
    conn.sobject.withArgs(WARDEN_ITEM_OBJECT).returns({ create: itemCreate });
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-aborted-'));
    const usersPath = join(dir, 'users.json');
    writeFileSync(usersPath, JSON.stringify({ users: [] }));
    const preview = emptyProvisionResult();
    preview.summary.total = 2;
    sinon.stub(provision, 'plan').resolves({ preview, warnings: [] } as unknown as ProvisionPlan);
    const originalError = new Error('later assignment state query failed');
    sinon.stub(provision, 'apply').callsFake(async (connection) => {
      await connection.sobject('PermissionSetAssignment').create([
        { AssigneeId: '005target', PermissionSetId: '0PSfirst' },
        { AssigneeId: '005target', PermissionSetId: '0PSsecond' },
      ]);
      throw originalError;
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => conn },
        'users-def': usersPath,
        'persona-source': 'file',
        'no-prompt': true,
        'log-to-org': true,
        'log-detail': 'full',
      },
    });

    try {
      await UserProvision.run(['--json']);
      expect.fail('Expected provisioning to throw');
    } catch (error) {
      expect(error).to.have.property('cause', originalError);
      expect(ledgerCreate.calledOnce).to.equal(true);
      expect(runUpdate.calledOnce).to.equal(true);
    }

    const [rows] = ledgerCreate.firstCall.args as [Array<Record<string, unknown>>];
    expect(rows.map((row) => row.wdn_Target_Id__c)).to.deep.equal(['0PSfirst', '0PSsecond']);
    for (const row of rows) {
      expect(row).to.include({ wdn_User__c: '005target', wdn_Granted_By_Run__c: runId });
      expect(row).not.to.have.property('wdn_Persona__c');
    }
    expect(itemCreate.notCalled).to.equal(true);
    expect(runUpdate.firstCall.args[0]).to.deep.equal([
      {
        Id: runId,
        wdn_Planned_Count__c: 2,
        wdn_Applied_Count__c: 1,
        wdn_Error_Count__c: 1,
      },
    ]);
  });

  it('produces byte-equivalent command results for equivalent CSV and JSON definitions', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-format-equivalence-test-'));
    const usersCsvPath = join(dir, 'users.csv');
    const usersJsonPath = join(dir, 'users.json');
    const user = {
      Username: 'equivalent@example.test',
      LastName: 'Equivalent',
      Alias: 'equiv',
      TimeZoneSidKey: 'America/Los_Angeles',
      LocaleSidKey: 'en_US',
      EmailEncodingKey: 'UTF-8',
      LanguageLocaleKey: 'en_US',
      ProfileId: '00exx0000000001AAA',
    };
    writeFileSync(
      usersCsvPath,
      'Username,LastName,Alias,TimeZoneSidKey,LocaleSidKey,EmailEncodingKey,LanguageLocaleKey,ProfileId\n' +
        `${user.Username},${user.LastName},${user.Alias},${user.TimeZoneSidKey},${user.LocaleSidKey},${user.EmailEncodingKey},${user.LanguageLocaleKey},${user.ProfileId}\n`
    );
    writeFileSync(usersJsonPath, JSON.stringify({ users: [user] }));
    const parseStub = sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse');
    const flags = {
      'target-org': { getConnection: () => fakeConn },
      'personas-def': undefined,
      'external-id': undefined,
      'csv-list-delimiter': undefined,
      'no-prompt': true,
      'dry-run': true,
      'fail-on-insufficient-license': false,
      'api-version': undefined,
    };
    parseStub.onFirstCall().resolves({ flags: { ...flags, 'users-def': usersCsvPath, 'input-format': undefined } });
    parseStub.onSecondCall().resolves({ flags: { ...flags, 'users-def': usersJsonPath, 'input-format': undefined } });

    const csvResult = await UserProvision.run(['--json']);
    const jsonResult = await UserProvision.run(['--json']);

    expect(JSON.stringify(csvResult)).to.equal(JSON.stringify(jsonResult));
  });

  // KNOWN REGRESSION, operator-waived for this phase (see the Round 2 review
  // response in wdc-extract-domain-library.md): pre-cutover this asserted
  // `include(\`${usersPath}:2 — Missing required fields for insert: LastName\`)`. Core
  // 0.2.0's zod `parseUsersDefinition` drops the Symbol-keyed CSV row info
  // (`shared/csv.ts` `csvRowInfo`) before `provisionUserUseCase.ts`'s `assembleResult`
  // can attach it via `addSourceContext`, so the `path:line — ` prefix is lost. Fixing
  // this requires a warden-core patch (0.2.1) and an exact re-pin, which this phase's
  // operator instruction ("cutover only against 0.2.0, do not release") forecloses; the
  // operator has therefore accepted this regression for this phase. This test pins the
  // current (regressed) behavior so a future core fix is a visible test change here,
  // not a silent pass-through.
  it('uses the core validation message on provisioning validation errors', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-csv-line-test-'));
    const usersPath = join(dir, 'users.csv');
    writeFileSync(
      usersPath,
      'Username,Alias,TimeZoneSidKey,LocaleSidKey,EmailEncodingKey,LanguageLocaleKey,ProfileId\n' +
        'csv@example.test,csvuser,America/Los_Angeles,en_US,UTF-8,en_US,00exx0000000001AAA\n'
    );
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': undefined,
        'external-id': undefined,
        'input-format': undefined,
        'csv-list-delimiter': undefined,
        'no-prompt': true,
        'dry-run': true,
        'fail-on-insufficient-license': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users[0].errors[0]).to.equal('Missing required fields for insert: LastName.');
  });

  it('prompts once when global warnings exist', async () => {
    const fakeConn = createFakeConnection();
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [] };
      if (soql.includes('FROM UserRole')) return { records: [] };
      if (soql.includes('FROM PermissionSet')) return { records: [] };
      if (soql.includes('FROM PermissionSetGroup')) return { records: [] };
      if (soql.includes("FROM Group WHERE DeveloperName IN ('admin') AND Type = 'Regular'")) return { records: [] };
      if (soql.includes("FROM Group WHERE DeveloperName IN ('admin') AND Type = 'Queue'")) return { records: [] };
      return { records: [] };
    });

    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': 'test/fixtures/user-def.json',
        'personas-def': 'test/fixtures/persona-def.json',
        'external-id': undefined,
        'no-prompt': false,
        'dry-run': true,
        'api-version': undefined,
      },
    });
    const confirmStub = sinon
      .stub(UserProvision.prototype as unknown as { confirm: () => Promise<boolean> }, 'confirm')
      .resolves(true);

    await UserProvision.run([]);
    expect(confirmStub.calledOnce).to.equal(true);
    expect(sfCommandStubs.warn.called).to.equal(true);
  });

  it('does not prompt in json mode when warnings exist', async () => {
    const fakeConn = createFakeConnection();
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [] };
      if (soql.includes('FROM UserRole')) return { records: [] };
      if (soql.includes('FROM PermissionSet')) return { records: [] };
      if (soql.includes('FROM PermissionSetGroup')) return { records: [] };
      if (soql.includes("FROM Group WHERE DeveloperName IN ('admin') AND Type = 'Regular'")) return { records: [] };
      if (soql.includes("FROM Group WHERE DeveloperName IN ('admin') AND Type = 'Queue'")) return { records: [] };
      return { records: [] };
    });

    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': 'test/fixtures/user-def.json',
        'personas-def': 'test/fixtures/persona-def.json',
        'external-id': undefined,
        'no-prompt': false,
        'dry-run': true,
        'api-version': undefined,
      },
    });
    const confirmStub = sinon
      .stub(UserProvision.prototype as unknown as { confirm: () => Promise<boolean> }, 'confirm')
      .resolves(true);

    await UserProvision.run(['--json']);
    expect(confirmStub.called).to.equal(false);
  });

  it('uses bulk create/update arrays for user saves', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users.json');
    const personasPath = join(dir, 'personas.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            Username: 'new.user@example.test',
            FederationIdentifier: 'A001',
            personas: ['default'],
            FirstName: 'New',
            LastName: 'User',
            Alias: 'nuser',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
          {
            Username: 'existing.user@example.test',
            FederationIdentifier: 'A002',
            personas: ['default'],
            FirstName: 'Existing',
            LastName: 'User',
            Alias: 'euser',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(
      personasPath,
      JSON.stringify({
        personas: {
          default: {
            profile: 'Admin',
          },
        },
      })
    );
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM User WHERE FederationIdentifier IN')) {
        return { records: [{ Id: '005xx0000000002AAA', IsActive: true, FederationIdentifier: 'A002' }] };
      }
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    const userSobject = fakeConn.sobject.withArgs('User').returnValues[0] as {
      create: sinon.SinonStub;
      update: sinon.SinonStub;
    };
    expect(userSobject.create.calledOnce).to.equal(true);
    expect(Array.isArray(userSobject.create.firstCall.args[0])).to.equal(true);
    expect((userSobject.create.firstCall.args[0] as unknown[]).length).to.equal(1);
    expect(userSobject.update.calledOnce).to.equal(true);
    expect(Array.isArray(userSobject.update.firstCall.args[0])).to.equal(true);
    expect((userSobject.update.firstCall.args[0] as unknown[]).length).to.equal(1);
    expect(result.summary.created + result.summary.updated).to.equal(2);
    expect(result).to.not.have.property('licenses');
  });

  it('routes mixed per-user match fields through distinct lookups', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-mixed.json');
    const personasPath = join(dir, 'personas-mixed.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            match: 'FederationIdentifier',
            FederationIdentifier: 'A101',
            personas: ['default'],
            LastName: 'One',
            Alias: 'one',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
          {
            match: 'Username',
            Username: 'two@example.test',
            personas: ['default'],
            LastName: 'Two',
            Alias: 'two',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes("FROM User WHERE FederationIdentifier IN ('A101')"))
        return { records: [{ Id: '005xx0000000001AAA', IsActive: true, FederationIdentifier: 'A101' }] };
      if (soql.includes("FROM User WHERE Username IN ('two@example.test')"))
        return { records: [{ Id: '005xx0000000002AAA', IsActive: true, Username: 'two@example.test' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    const userQueries = fakeConn.query
      .getCalls()
      .map((call) => call.args[0] as string)
      .filter((soql) => soql.includes('FROM User WHERE'));
    expect(userQueries).to.have.length(2);
    expect(userQueries.some((soql) => soql.includes('FederationIdentifier IN'))).to.equal(true);
    expect(userQueries.some((soql) => soql.includes('Username IN'))).to.equal(true);
    expect(result.users.map((user) => user.matchedBy)).to.deep.equal(['FederationIdentifier', 'Username']);
    expect(result.summary.updated).to.equal(2);
  });

  it('does not treat the same value across different match fields as a duplicate', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-shared-value.json');
    const personasPath = join(dir, 'personas-shared-value.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            match: 'FederationIdentifier',
            FederationIdentifier: 'A200',
            personas: ['default'],
            LastName: 'One',
            Alias: 'one',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
          {
            match: 'Username',
            Username: 'A200',
            personas: ['default'],
            LastName: 'Two',
            Alias: 'two',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes("FROM User WHERE FederationIdentifier IN ('A200')"))
        return { records: [{ Id: '005xx0000000001AAA', IsActive: true, FederationIdentifier: 'A200' }] };
      if (soql.includes("FROM User WHERE Username IN ('A200')"))
        return { records: [{ Id: '005xx0000000002AAA', IsActive: true, Username: 'A200' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users.every((user) => user.status !== 'failed')).to.equal(true);
    expect(result.users.map((user) => user.matchedBy)).to.deep.equal(['FederationIdentifier', 'Username']);
  });

  it('records per-user match validation errors without stopping other users', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-match-invalid.json');
    const personasPath = join(dir, 'personas-match-invalid.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            match: 'FederationIdentifier',
            FederationIdentifier: '',
            personas: ['default'],
            LastName: 'Bad',
            Alias: 'bad',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
          {
            Username: 'insert-only@example.test',
            personas: ['default'],
            LastName: 'Good',
            Alias: 'good',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users[0].status).to.equal('failed');
    expect(result.users[0].matchedBy).to.equal('FederationIdentifier');
    expect(result.users[0].errors.join(' ')).to.include('must be populated');
    expect(result.users[1].status).to.equal('created');
    expect(result.users[1].matchedBy).to.equal(null);
    expect(process.exitCode).to.equal(1);
  });

  it('overrides the external-id flag with a per-user match field', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-override.json');
    const personasPath = join(dir, 'personas-override.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            match: 'Username',
            Username: 'override@example.test',
            FederationIdentifier: 'FLAG-IGNORED',
            personas: ['default'],
            LastName: 'Override',
            Alias: 'over',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
          {
            FederationIdentifier: 'FLAG-001',
            personas: ['default'],
            LastName: 'Flag',
            Alias: 'flag',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes("FROM User WHERE Username IN ('override@example.test')"))
        return { records: [{ Id: '005xx0000000001AAA', IsActive: true, Username: 'override@example.test' }] };
      if (soql.includes("FROM User WHERE FederationIdentifier IN ('FLAG-001')"))
        return { records: [{ Id: '005xx0000000002AAA', IsActive: true, FederationIdentifier: 'FLAG-001' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users.map((user) => user.matchedBy)).to.deep.equal(['Username', 'FederationIdentifier']);
    expect(result.summary.updated).to.equal(2);
  });

  it('reports global warning count in summary', async () => {
    const fakeConn = createFakeConnection();
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [] };
      if (soql.includes('FROM UserRole')) return { records: [] };
      if (soql.includes('FROM PermissionSet')) return { records: [] };
      if (soql.includes('FROM PermissionSetGroup')) return { records: [] };
      if (soql.includes('FROM Group')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': 'test/fixtures/user-def.json',
        'personas-def': 'test/fixtures/persona-def.json',
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': true,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.summary.warnings).to.be.greaterThan(0);
  });

  it('does not remove queue membership during public-group sync', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-sync.json');
    const personasPath = join(dir, 'personas-sync.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            Username: 'existing.user@example.test',
            FederationIdentifier: 'A002',
            personas: ['default'],
            LastName: 'User',
            Alias: 'euser',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(
      personasPath,
      JSON.stringify({
        personas: {
          default: { profile: 'Admin', publicGroupMode: 'sync', publicGroups: ['Pub1'] },
        },
      })
    );
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM User WHERE FederationIdentifier IN'))
        return { records: [{ Id: '005xx0000000002AAA', IsActive: true, FederationIdentifier: 'A002' }] };
      if (soql.includes("FROM Group WHERE DeveloperName IN ('Pub1') AND Type = 'Regular'"))
        return { records: [{ Id: '00Gpub000000001AAA', DeveloperName: 'Pub1' }] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) {
        return {
          records: [
            {
              Id: '0GMpub',
              GroupId: '00Gold000000001AAA',
              UserOrGroupId: '005xx0000000002AAA',
              Group: { Type: 'Regular' },
            },
            {
              Id: '0GMqueue',
              GroupId: '00Gqueue0000001AAA',
              UserOrGroupId: '005xx0000000002AAA',
              Group: { Type: 'Queue' },
            },
          ],
        };
      }
      if (soql.includes('FROM UserLogin')) return { records: [] };
      return { records: [] };
    });
    fakeConn.sobjectMap.User.update.callsFake(async (items: Array<{ Id: string }>) =>
      items.map((item) => ({ success: true, id: item.Id, errors: [] }))
    );
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });
    await UserProvision.run(['--json']);
    const groupMember = fakeConn.sobject.withArgs('GroupMember').returnValues[0] as { delete: sinon.SinonStub };
    const deletes = groupMember.delete
      .getCalls()
      .map((c) => c.args[0] as string[])
      .flat();
    expect(deletes).to.include('0GMpub');
    expect(deletes).to.not.include('0GMqueue');
  });

  it('does not remove profile-owned or permission-set-group-backed permission sets during permission-set sync', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-sync-psa.json');
    const personasPath = join(dir, 'personas-sync-psa.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            Username: 'existing.user@example.test',
            FederationIdentifier: 'A003',
            personas: ['default'],
            LastName: 'User',
            Alias: 'euser',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(
      personasPath,
      JSON.stringify({
        personas: {
          default: { profile: 'Admin', permissionSetMode: 'sync', permissionSets: ['KeepPerm'] },
        },
      })
    );
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM User WHERE FederationIdentifier IN'))
        return { records: [{ Id: '005xx0000000003AAA', IsActive: true, FederationIdentifier: 'A003' }] };
      if (soql.includes("FROM PermissionSet WHERE Name IN ('KeepPerm')"))
        return { records: [{ Id: '0PSkeep00000001AAA', Name: 'KeepPerm' }] };
      if (soql.includes('FROM PermissionSetAssignment'))
        return {
          records: [
            {
              Id: '0PaKeep',
              AssigneeId: '005xx0000000003AAA',
              PermissionSetId: '0PSkeep00000001AAA',
              PermissionSetGroupId: null,
              PermissionSet: { IsOwnedByProfile: false },
            },
            {
              Id: '0PaProfileOwned',
              AssigneeId: '005xx0000000003AAA',
              PermissionSetId: '0PSprofileOwned',
              PermissionSetGroupId: null,
              PermissionSet: { IsOwnedByProfile: true },
            },
            {
              Id: '0PaPsgBacked',
              AssigneeId: '005xx0000000003AAA',
              PermissionSetId: '0PSpsgBacked',
              PermissionSetGroupId: '0PGsourceGroup',
              PermissionSet: { IsOwnedByProfile: false },
            },
            {
              Id: '0PaExtra',
              AssigneeId: '005xx0000000003AAA',
              PermissionSetId: '0PSextra',
              PermissionSetGroupId: null,
              PermissionSet: { IsOwnedByProfile: false },
            },
          ],
        };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    fakeConn.sobjectMap.User.update.callsFake(async (items: Array<{ Id: string }>) =>
      items.map((item) => ({ success: true, id: item.Id, errors: [] }))
    );
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    await UserProvision.run(['--json']);
    const permissionSetAssignment = fakeConn.sobject.withArgs('PermissionSetAssignment').returnValues[0] as {
      delete: sinon.SinonStub;
    };
    const deletes = permissionSetAssignment.delete
      .getCalls()
      .map((call) => call.args[0] as string[])
      .flat();
    expect(deletes).to.include('0PaExtra');
    expect(deletes).to.not.include('0PaProfileOwned');
    expect(deletes).to.not.include('0PaPsgBacked');
  });

  it('fails duplicate external-id matches per user', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-dup.json');
    const personasPath = join(dir, 'personas-dup.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            Username: 'dup@example.test',
            FederationIdentifier: 'A100',
            personas: ['default'],
            LastName: 'Dup',
            Alias: 'dup',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM User WHERE FederationIdentifier IN'))
        return {
          records: [
            { Id: '0051', IsActive: true, FederationIdentifier: 'A100' },
            { Id: '0052', IsActive: true, FederationIdentifier: 'A100' },
          ],
        };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });
    const result = await UserProvision.run(['--json']);
    expect(result.users[0].status).to.equal('failed');
    expect(result.users[0].matchedBy).to.equal('FederationIdentifier');
    expect(result.users[0].errors.join(' ')).to.include('Multiple users matched');
    expect(result.users[0].errors.join(' ')).to.include('FederationIdentifier');
  });

  it('surfaces assignment dml failures in per-user errors', async () => {
    const fakeConn = createFakeConnection();
    fakeConn.sobjectMap.PermissionSetAssignment.create.resolves([
      { success: false, errors: [{ message: 'PSA failed' }] },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-psa.json');
    const personasPath = join(dir, 'personas-psa.json');
    const outputFile = join(dir, 'psa.csv');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            Username: 'u@example.test',
            personas: ['default'],
            LastName: 'U',
            Alias: 'u',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(
      personasPath,
      JSON.stringify({ personas: { default: { profile: 'Admin', permissionSets: ['PermA'] } } })
    );
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes("FROM PermissionSet WHERE Name IN ('PermA')"))
        return { records: [{ Id: '0PSx', Name: 'PermA' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        output: 'csv',
        'output-file': outputFile,
        'api-version': undefined,
      },
    });
    const result = await UserProvision.run(['--json']);
    expect(result.users[0].status).to.equal('failed');
    expect(result.users[0].errors.join(' ')).to.include('PSA failed');
    expect(result.users[0].actions).to.not.include('assignedPermissionSet');
    const csv = readFileSync(outputFile, 'utf8');
    expect(csv).to.not.include('assignedPermissionSet');
    expect(csv).to.include('PSA failed');
  });

  it('reports successful assignment actions, but not failed ones, in partial DML CSV output', async () => {
    const fakeConn = createFakeConnection();
    fakeConn.sobjectMap.PermissionSetAssignment.create.resolves([
      { success: true, errors: [] },
      { success: false, errors: [{ message: 'second PSA failed' }] },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-psa-partial.json');
    const personasPath = join(dir, 'personas-psa-partial.json');
    const outputFile = join(dir, 'psa-partial.csv');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            Username: 'partial@example.test',
            personas: ['default'],
            LastName: 'Partial',
            Alias: 'partial',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(
      personasPath,
      JSON.stringify({ personas: { default: { profile: 'Admin', permissionSets: ['PermA', 'PermB'] } } })
    );
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM PermissionSet WHERE Name IN'))
        return {
          records: [
            { Id: '0PSA', Name: 'PermA' },
            { Id: '0PSB', Name: 'PermB' },
          ],
        };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        output: 'csv',
        'output-file': outputFile,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users[0].status).to.equal('failed');
    expect(result.users[0].actions.filter((action) => action === 'assignedPermissionSet')).to.have.length(1);
    expect(result.users[0].errors.join(' ')).to.include('second PSA failed');
    const csv = readFileSync(outputFile, 'utf8');
    expect(csv).to.include('assignedPermissionSet');
    expect(csv).to.include('second PSA failed');
  });

  it('fails when updating non-updateable fields', async () => {
    const fakeConn = createFakeConnection();
    fakeConn.describe.resolves({
      fields: [
        { name: 'FederationIdentifier', createable: true, updateable: true, filterable: true, externalId: true },
        { name: 'LastName', createable: true, updateable: false, filterable: true, externalId: false },
        { name: 'Alias', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'TimeZoneSidKey', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'LocaleSidKey', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'EmailEncodingKey', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'LanguageLocaleKey', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'ProfileId', createable: true, updateable: true, filterable: true, externalId: false },
      ],
    });
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-write.json');
    const personasPath = join(dir, 'personas-write.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            FederationIdentifier: 'A200',
            personas: ['default'],
            LastName: 'Nope',
            Alias: 'np',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM User WHERE FederationIdentifier IN'))
        return { records: [{ Id: '005x', IsActive: true, FederationIdentifier: 'A200' }] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });
    const result = await UserProvision.run(['--json']);
    expect(result.users[0].status).to.equal('failed');
    expect(result.users[0].errors.join(' ')).to.include('not updateable');
  });

  it('reports cross-reference candidate fields for update failures', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-xref.json');
    const personasPath = join(dir, 'personas-xref.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            FederationIdentifier: 'A002',
            personas: ['default'],
            LastName: 'User',
            Alias: 'euser',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(
      personasPath,
      JSON.stringify({
        personas: {
          default: { profile: 'Admin', role: 'CEO' },
        },
      })
    );
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserRole'))
        return { records: [{ Id: '00Exx0000000001AAA', Name: 'CEO', DeveloperName: 'CEO' }] };
      if (soql.includes('FROM User WHERE FederationIdentifier IN'))
        return { records: [{ Id: '005xx0000000002AAA', IsActive: true, FederationIdentifier: 'A002' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    fakeConn.sobjectMap.User.update.resolves([
      {
        success: false,
        errors: [{ message: 'invalid cross reference id', statusCode: 'INVALID_CROSS_REFERENCE_KEY', fields: [] }],
      },
    ]);
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users[0].errors.join(' ')).to.include('Cross-reference update candidates for this user:');
    expect(result.users[0].errors.join(' ')).to.include('ProfileId=');
    expect(result.users[0].errors.join(' ')).to.include('UserRoleId=');
  });

  // --- Multi-persona tests ---

  it('multi-persona happy path: unions assignment lists', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-multi.json');
    const personasPath = join(dir, 'personas-multi.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['base', 'support'],
            FirstName: 'John',
            LastName: 'Doe',
            Email: 'jdoe@example.test',
            Username: 'jdoe@example.test.myorg',
            Alias: 'jdoe',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(
      personasPath,
      JSON.stringify({
        personas: {
          base: { profile: 'Admin', permissionSets: ['BasePS'] },
          support: { permissionSets: ['SupportPS'] },
        },
      })
    );
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM PermissionSet WHERE Name IN')) {
        return {
          records: [
            { Id: '0PSbase000000001AAA', Name: 'BasePS' },
            { Id: '0PSsupport00001AAA', Name: 'SupportPS' },
          ],
        };
      }
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users[0].status).to.equal('created');
    expect(result.users[0].personas).to.deep.equal(['base', 'support']);
    const psaCreate = fakeConn.sobjectMap.PermissionSetAssignment.create;
    const psaArgs = (psaCreate.firstCall.args[0] as Array<{ PermissionSetId: string }>).map((r) => r.PermissionSetId);
    expect(psaArgs).to.include('0PSbase000000001AAA');
    expect(psaArgs).to.include('0PSsupport00001AAA');
  });

  it('conflict on persona profile fails that user, batch continues', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-conflict.json');
    const personasPath = join(dir, 'personas-conflict.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['a', 'b'],
            LastName: 'Conflict',
            Email: 'conflict@example.test',
          },
          {
            personas: ['a'],
            LastName: 'Good',
            Username: 'good@example.test',
            Alias: 'good',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(
      personasPath,
      JSON.stringify({
        personas: {
          a: { profile: 'Admin' },
          b: { profile: 'Standard' },
        },
      })
    );
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile'))
        return {
          records: [
            { Id: '00exx0000000001AAA', Name: 'Admin' },
            { Id: '00exx0000000002AAA', Name: 'Standard' },
          ],
        };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    const conflictUser = result.users.find((u) => u.personas.includes('b'));
    const goodUser = result.users.find((u) => u.personas.length === 1 && u.personas[0] === 'a');
    expect(conflictUser?.status).to.equal('failed');
    expect(conflictUser?.errors.join(' ')).to.include('conflict');
    expect(goodUser?.status).to.equal('created');
  });

  it('Username default applied on insert when not provided', async () => {
    const fakeConn = createFakeConnection('https://myorg.my.salesforce.com');
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-default-un.json');
    const personasPath = join(dir, 'personas-default-un.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['default'],
            FirstName: 'Jane',
            LastName: 'Smith',
            Email: 'jsmith@example.test',
            Alias: 'jsmi',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    await UserProvision.run(['--json']);
    const createCall = fakeConn.sobjectMap.User.create.firstCall;
    const createdUser = (createCall.args[0] as Array<Record<string, unknown>>)[0];
    expect(createdUser.Username).to.equal('jsmith@example.test.myorg');
  });

  it('Alias default applied on insert when not provided', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-default-alias.json');
    const personasPath = join(dir, 'personas-default-alias.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['default'],
            FirstName: 'John',
            LastName: 'Doe',
            Username: 'jdoe@example.test',
            Email: 'jdoe@example.test',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    await UserProvision.run(['--json']);
    const createCall = fakeConn.sobjectMap.User.create.firstCall;
    const createdUser = (createCall.args[0] as Array<Record<string, unknown>>)[0];
    expect(createdUser.Alias).to.equal('johdoe');
  });

  it('defaults NOT applied on update (existing user)', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-no-defaults-update.json');
    const personasPath = join(dir, 'personas-no-defaults-update.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            FederationIdentifier: 'EX001',
            personas: ['default'],
            FirstName: 'John',
            LastName: 'Doe',
            Email: 'jdoe@example.test',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM User WHERE FederationIdentifier IN'))
        return { records: [{ Id: '005xx0000000001AAA', IsActive: true, FederationIdentifier: 'EX001' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'FederationIdentifier',
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    await UserProvision.run(['--json']);
    const updateCall = fakeConn.sobjectMap.User.update.firstCall;
    const updatedUser = (updateCall.args[0] as Array<Record<string, unknown>>)[0];
    expect(updatedUser.Username).to.equal(undefined);
    expect(updatedUser.Alias).to.equal(undefined);
  });

  it('explicit Username and Alias are never overwritten by defaults', async () => {
    const fakeConn = createFakeConnection('https://myorg.my.salesforce.com');
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-explicit.json');
    const personasPath = join(dir, 'personas-explicit.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['default'],
            FirstName: 'Jane',
            LastName: 'Doe',
            Email: 'jdoe@example.test',
            Username: 'explicit@custom.test',
            Alias: 'custom',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    await UserProvision.run(['--json']);
    const createCall = fakeConn.sobjectMap.User.create.firstCall;
    const createdUser = (createCall.args[0] as Array<Record<string, unknown>>)[0];
    expect(createdUser.Username).to.equal('explicit@custom.test');
    expect(createdUser.Alias).to.equal('custom');
  });

  it('json output includes personas array per user', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-json.json');
    const personasPath = join(dir, 'personas-json.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['base', 'support'],
            Username: 'u@example.test',
            LastName: 'U',
            Alias: 'u',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { base: { profile: 'Admin' }, support: {} } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users[0].personas).to.deep.equal(['base', 'support']);
  });

  // --- Feature 4: user-level profile/role overrides ---

  it('user profile by name overrides persona profile', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-profile-override.json');
    const personasPath = join(dir, 'personas-profile-override.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['base'],
            profile: 'Standard',
            Username: 'u@example.test',
            LastName: 'User',
            Alias: 'u',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { base: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile'))
        return {
          records: [
            { Id: '00exx0000000001AAA', Name: 'Admin' },
            { Id: '00exx0000000002AAA', Name: 'Standard' },
          ],
        };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    await UserProvision.run(['--json']);
    const createCall = fakeConn.sobjectMap.User.create.firstCall;
    const createdUser = (createCall.args[0] as Array<Record<string, unknown>>)[0];
    expect(createdUser.ProfileId).to.equal('00exx0000000002AAA');
  });

  it('user raw ProfileId overrides persona profile (regression guard against clobber)', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-profileid-override.json');
    const personasPath = join(dir, 'personas-profileid-override.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['base'],
            ProfileId: '00exx0000000002AAA',
            Username: 'u@example.test',
            LastName: 'User',
            Alias: 'u',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { base: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    await UserProvision.run(['--json']);
    const createCall = fakeConn.sobjectMap.User.create.firstCall;
    const createdUser = (createCall.args[0] as Array<Record<string, unknown>>)[0];
    expect(createdUser.ProfileId).to.equal('00exx0000000002AAA');
  });

  it('user role by name overrides persona role', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-role-override.json');
    const personasPath = join(dir, 'personas-role-override.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['base'],
            role: 'SalesRep',
            Username: 'u@example.test',
            LastName: 'User',
            Alias: 'u',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { base: { profile: 'Admin', role: 'CEO' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserRole'))
        return {
          records: [
            { Id: '00Exx0000000001AAA', DeveloperName: 'CEO', Name: 'CEO' },
            { Id: '00Exx0000000002AAA', DeveloperName: 'SalesRep', Name: 'Sales Rep' },
          ],
        };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    await UserProvision.run(['--json']);
    const createCall = fakeConn.sobjectMap.User.create.firstCall;
    const createdUser = (createCall.args[0] as Array<Record<string, unknown>>)[0];
    expect(createdUser.UserRoleId).to.equal('00Exx0000000002AAA');
  });

  it('user profile suppresses persona profile conflict and resolves user value', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-conflict-override.json');
    const personasPath = join(dir, 'personas-conflict-override.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['a', 'b'],
            profile: 'Custom',
            Username: 'u@example.test',
            LastName: 'User',
            Alias: 'u',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { a: { profile: 'Admin' }, b: { profile: 'Standard' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile'))
        return {
          records: [
            { Id: '00exx0000000001AAA', Name: 'Admin' },
            { Id: '00exx0000000002AAA', Name: 'Standard' },
            { Id: '00exx0000000003AAA', Name: 'Custom' },
          ],
        };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users[0].status).to.equal('created');
    const createCall = fakeConn.sobjectMap.User.create.firstCall;
    const createdUser = (createCall.args[0] as Array<Record<string, unknown>>)[0];
    expect(createdUser.ProfileId).to.equal('00exx0000000003AAA');
  });

  it('raw ProfileId suppresses persona profile conflict and is used as-is', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-conflict-rawid.json');
    const personasPath = join(dir, 'personas-conflict-rawid.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['a', 'b'],
            ProfileId: '00exx0000000009AAA',
            Username: 'u@example.test',
            LastName: 'User',
            Alias: 'u',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { a: { profile: 'Admin' }, b: { profile: 'Standard' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile'))
        return {
          records: [
            { Id: '00exx0000000001AAA', Name: 'Admin' },
            { Id: '00exx0000000002AAA', Name: 'Standard' },
          ],
        };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users[0].status).to.equal('created');
    expect(result.users[0].errors).to.deep.equal([]);
    const createCall = fakeConn.sobjectMap.User.create.firstCall;
    const createdUser = (createCall.args[0] as Array<Record<string, unknown>>)[0];
    expect(createdUser.ProfileId).to.equal('00exx0000000009AAA');
  });

  it('profile + ProfileId on same user produces errorUserProfileConflict per row', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-profile-conflict.json');
    const personasPath = join(dir, 'personas-profile-conflict.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['base'],
            profile: 'Admin',
            ProfileId: '00exx0000000001AAA',
            Username: 'bad@example.test',
            LastName: 'Bad',
          },
          {
            personas: ['base'],
            Username: 'good@example.test',
            LastName: 'Good',
            Alias: 'good',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { base: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    const badUser = result.users.find((u) => u.key.includes('bad'));
    const goodUser = result.users.find((u) => u.key.includes('good'));
    expect(badUser?.status).to.equal('failed');
    expect(badUser?.errors.join(' ')).to.include('profile');
    expect(badUser?.errors.join(' ')).to.include('ProfileId');
    expect(goodUser?.status).to.equal('created');
  });

  it('unresolved user profile name fails that user only', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-unresolved-profile.json');
    const personasPath = join(dir, 'personas-unresolved-profile.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['base'],
            profile: 'DoesNotExist',
            Username: 'bad@example.test',
            LastName: 'Bad',
            Alias: 'bad',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
          {
            personas: ['base'],
            Username: 'good@example.test',
            LastName: 'Good',
            Alias: 'good',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { base: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    const badUser = result.users.find((u) => u.key.includes('bad'));
    const goodUser = result.users.find((u) => u.key.includes('good'));
    expect(badUser?.status).to.equal('failed');
    expect(badUser?.errors.join(' ')).to.include('Profile');
    expect(goodUser?.status).to.equal('created');
  });

  it('unresolved user profile (no persona profile) reports one error, not a duplicate ProfileId-missing', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-unresolved-noprofile.json');
    const personasPath = join(dir, 'personas-unresolved-noprofile.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['base'],
            profile: 'DoesNotExist',
            Username: 'bad@example.test',
            LastName: 'Bad',
            Alias: 'bad',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    // Persona deliberately has NO profile, so the only profile source is the (unresolved) user ref.
    writeFileSync(personasPath, JSON.stringify({ personas: { base: { permissionSets: [] } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    const badUser = result.users[0];
    expect(badUser.status).to.equal('failed');
    expect(badUser.errors.join(' ')).to.include('Profile');
    // The unresolved reference is the single root cause; ProfileId should NOT also be flagged as missing.
    expect(badUser.errors.join(' ')).to.not.include('Missing required fields');
  });

  it('profile-only provisioning reports an unresolved profile reference', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-profile-only-reference-test-'));
    const usersPath = join(dir, 'users.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            profile: 'DoesNotExist',
            match: 'FederationIdentifier',
            FederationIdentifier: 'PROFILE-MISSING',
            Username: 'missing-profile@example.test',
            LastName: 'Missing',
            Alias: 'missing',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': true,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);

    expect(result.users[0].status).to.equal('failed');
    expect(result.users[0].errors.join(' ')).to.include('Required Profile reference "DoesNotExist" was not found');
  });

  it('profile-only provisioning reports the complete missing insert field set', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-profile-only-required-test-'));
    const usersPath = join(dir, 'users.json');
    writeFileSync(usersPath, JSON.stringify({ users: [{ profile: 'Admin', LastName: 'Only' }] }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': true,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    const errors = result.users[0].errors.join(' ');

    expect(result.users[0].status).to.equal('failed');
    expect(errors).to.include('Missing required fields for insert');
    for (const field of ['Username', 'TimeZoneSidKey', 'LocaleSidKey', 'EmailEncodingKey', 'LanguageLocaleKey']) {
      expect(errors).to.include(field);
    }
    expect(errors).to.not.include('Alias');
  });

  it('passes through permission-flag user fields, with user value winning over persona', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-permflag.json');
    const personasPath = join(dir, 'personas-permflag.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['base'],
            UserPermissionKnowledgeUser: true,
            Username: 'kuser@example.test',
            LastName: 'Knowledge',
            Alias: 'kuser',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    // Persona sets the flag false via userAttributes; the user-level true must win.
    writeFileSync(
      personasPath,
      JSON.stringify({
        personas: { base: { profile: 'Admin', userAttributes: { UserPermissionKnowledgeUser: false } } },
      })
    );
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM UserLogin')) return { records: [] };
      if (soql.includes('FROM PermissionSetAssignment')) return { records: [] };
      if (soql.includes('FROM GroupMember')) return { records: [] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users[0].status).to.equal('created');
    const createCall = fakeConn.sobjectMap.User.create.firstCall;
    const createdUser = (createCall.args[0] as Array<Record<string, unknown>>)[0];
    expect(createdUser.UserPermissionKnowledgeUser).to.equal(true);
  });

  it('surfaces per-user errors in human (non-json) output', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-human-errors.json');
    const personasPath = join(dir, 'personas-human-errors.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            personas: ['a', 'b'],
            Username: 'conflict@example.test',
            LastName: 'Conflict',
            Alias: 'cflt',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { a: { profile: 'Admin' }, b: { profile: 'Standard' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile'))
        return {
          records: [
            { Id: '00exx0000000001AAA', Name: 'Admin' },
            { Id: '00exx0000000002AAA', Name: 'Standard' },
          ],
        };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    // No --json: per-user failures must be surfaced as warnings, not hidden behind the summary line.
    await UserProvision.run([]);
    const warned = warningMessages();
    expect(warned.some((m) => m.includes('conflict@example.test') && m.toLowerCase().includes('failed'))).to.equal(
      true
    );
    expect(warned.some((m) => m.includes('Personas conflict on profile'))).to.equal(true);
    const rendered = sfCommandStubs.log.firstCall.args[0] as string;
    expect(rendered).to.include('conflict@example.test · failed');
    expect(rendered).to.include('unmatched · personas: a, b');
    expect(rendered).to.include('error: Personas conflict on profile');
    expect(rendered).to.include('Processed 1 users: 0 created, 0 updated, 1 failed.');
  });

  it('reports the value actually matched on, and does not claim a match for a net-new user', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-match-provenance.json');
    const personasPath = join(dir, 'personas-match-provenance.json');
    const defaults = {
      TimeZoneSidKey: 'America/Los_Angeles',
      LocaleSidKey: 'en_US',
      EmailEncodingKey: 'UTF-8',
      LanguageLocaleKey: 'en_US',
    };
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          // Matches on Alias while carrying a FederationIdentifier, so the display key and the
          // match value are different strings and printing the wrong one is visible.
          {
            ...defaults,
            personas: ['default'],
            match: 'Alias',
            Alias: 'ckradm',
            FederationIdentifier: 'CKR-SMOKE-ADMIN',
            LastName: 'Existing',
          },
          {
            ...defaults,
            personas: ['default'],
            match: 'Alias',
            Alias: 'ckrnew',
            Username: 'never.existed@example.test',
            LastName: 'NetNew',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM User WHERE Alias IN'))
        return { records: [{ Id: '005xx0000000009AAA', IsActive: true, Alias: 'ckradm' }] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': true,
        'api-version': undefined,
      },
    });

    await UserProvision.run([]);
    const rendered = sfCommandStubs.log.firstCall.args[0] as string;
    // Anchored on the two-space line prefix: bare 'matched ...' is also a substring of
    // 'unmatched ...', so an unanchored negative assertion here proves nothing.
    // The matched user prints the Alias it was looked up by, not its FederationIdentifier display key.
    expect(rendered).to.include('  matched Alias = ckradm ·');
    expect(rendered).to.not.include('  matched Alias = CKR-SMOKE-ADMIN');
    // The net-new user matched nothing, so it must not be reported as matched at all.
    expect(rendered).to.include('  unmatched Alias = ckrnew ·');
    expect(rendered).to.not.include('  matched Alias = ckrnew');
    expect(rendered).to.not.include('  matched Alias = never.existed@example.test');
  });

  it('reports no match value when the match field is empty, on both the validation and plan paths', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-empty-match.json');
    const personasPath = join(dir, 'personas-empty-match.json');
    const defaults = {
      TimeZoneSidKey: 'America/Los_Angeles',
      LocaleSidKey: 'en_US',
      EmailEncodingKey: 'UTF-8',
      LanguageLocaleKey: 'en_US',
    };
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          // Explicit `match` with an empty value fails validation, so this user is reported
          // from the validation path, which carries its own matchedBy/matchValue pair.
          {
            ...defaults,
            personas: ['default'],
            match: 'Alias',
            Alias: '',
            Username: 'empty.explicit@example.test',
            LastName: 'EmptyExplicit',
          },
          // No `match` key, so --external-id supplies matchedBy and this user reaches planning.
          // Its empty Alias is later replaced by a generated one, which is exactly why the
          // reported match value has to be captured as "nothing", not as the eventual alias.
          {
            ...defaults,
            personas: ['default'],
            Alias: '',
            Username: 'empty.default@example.test',
            LastName: 'EmptyDefault',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': 'Alias',
        'no-prompt': true,
        'dry-run': true,
        'api-version': undefined,
      },
    });

    await UserProvision.run([]);
    const rendered = sfCommandStubs.log.firstCall.args[0] as string;
    // No lookup is issued for an empty value, so no value may be printed as having been
    // looked up. The failure mode being guarded is a dangling `Alias = ` with nothing after it.
    expect(rendered).to.not.include('Alias = ');
    expect(rendered).to.not.match(/Alias =\s*$/m);
    // Both users must render the bare field form: one from the validation path, one from planning.
    expect(rendered.match(/^ {2}unmatched Alias · personas:/gm) ?? []).to.have.length(2);
  });

  it('legacy persona key produces migration error per user', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-provision-test-'));
    const usersPath = join(dir, 'users-legacy.json');
    const personasPath = join(dir, 'personas-legacy.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            persona: 'default',
            Username: 'u@example.test',
            LastName: 'U',
            Alias: 'u',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    writeFileSync(personasPath, JSON.stringify({ personas: { default: { profile: 'Admin' } } }));
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      return { records: [] };
    });
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'personas-def': personasPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': false,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);
    expect(result.users[0].status).to.equal('failed');
    expect(result.users[0].errors.join(' ')).to.include('persona');
    expect(result.users[0].errors.join(' ')).to.include('personas');
  });

  it('supports profile-only dry-run provisioning', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-profile-only-test-'));
    const usersPath = join(dir, 'users.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            profile: 'Admin',
            match: 'FederationIdentifier',
            FederationIdentifier: 'PROFILE-001',
            LastName: 'Profile',
            Username: 'profile@example.test',
            Alias: 'profile',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': true,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);

    expect(result.users[0].status).to.equal('planned');
    expect(result.users[0].personas).to.deep.equal([]);
    expect(result.users[0].actions.some((action) => action.toLowerCase().includes('assignment'))).to.equal(false);
    expect(fakeConn.sobjectMap.PermissionSetAssignment.create.called).to.equal(false);
    expect(fakeConn.sobjectMap.PermissionSetAssignment.delete.called).to.equal(false);
    expect(fakeConn.sobjectMap.GroupMember.create.called).to.equal(false);
    expect(fakeConn.sobjectMap.GroupMember.delete.called).to.equal(false);
  });

  it('updates an existing user in profile-only mode without assignments', async () => {
    const fakeConn = createFakeConnection();
    fakeConn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile')) return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin' }] };
      if (soql.includes('FROM User WHERE FederationIdentifier IN')) {
        return { records: [{ Id: '005existing00001AAA', IsActive: true, FederationIdentifier: 'PROFILE-002' }] };
      }
      return { records: [] };
    });
    const dir = mkdtempSync(join(tmpdir(), 'warden-profile-only-existing-test-'));
    const usersPath = join(dir, 'users.json');
    writeFileSync(
      usersPath,
      JSON.stringify({
        users: [
          {
            profile: 'Admin',
            match: 'FederationIdentifier',
            FederationIdentifier: 'PROFILE-002',
            LastName: 'Existing',
            Username: 'existing@example.test',
            Alias: 'existing',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      })
    );
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': true,
        'api-version': undefined,
      },
    });

    const result = await UserProvision.run(['--json']);

    expect(result.users[0].status).to.equal('planned');
    expect(result.users[0].id).to.equal('005existing00001AAA');
    expect(result.users[0].actions.some((action) => action.toLowerCase().includes('update'))).to.equal(true);
    expect(fakeConn.sobjectMap.PermissionSetAssignment.create.called).to.equal(false);
    expect(fakeConn.sobjectMap.PermissionSetAssignment.delete.called).to.equal(false);
    expect(fakeConn.sobjectMap.GroupMember.create.called).to.equal(false);
    expect(fakeConn.sobjectMap.GroupMember.delete.called).to.equal(false);
  });

  it('rejects personas when no persona definition file is supplied', async () => {
    const fakeConn = createFakeConnection();
    const dir = mkdtempSync(join(tmpdir(), 'warden-profile-only-invalid-test-'));
    const usersPath = join(dir, 'users.json');
    writeFileSync(usersPath, JSON.stringify({ users: [{ Username: 'first@example.test', personas: ['admin'] }] }));
    sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
      flags: {
        'target-org': { getConnection: () => fakeConn },
        'users-def': usersPath,
        'external-id': undefined,
        'no-prompt': true,
        'dry-run': true,
        'api-version': undefined,
      },
    });

    try {
      await UserProvision.run(['--json']);
      expect.fail('Expected personas without a definition file to be rejected');
    } catch (error) {
      expect(error).to.have.property('message').that.includes('first@example.test');
      expect(error).to.have.property('message').that.includes('--personas-def');
    }
    // The documented default checks whether the org-defined persona source is available
    // before falling back to file/profile-only behavior.
    expect(fakeConn.describe.called).to.equal(true);
  });

  it('writes an after-phase related record after the User save and reports its result', async () => {
    const fakeConn = createFakeConnection();
    const relatedCreate = bulkSuccessStub('a01xx000000000');
    fakeConn.sobjectMap['Employee__c'] = {
      create: relatedCreate,
      update: bulkSuccessStub('a01xx000000000'),
      delete: sinon.stub(),
    };
    fakeConn.describe.withArgs('Employee__c').resolves({
      fields: [
        { name: 'External_Id__c', createable: true, updateable: true, filterable: true, externalId: true },
        { name: 'Department__c', createable: true, updateable: true, filterable: true, externalId: false },
        { name: 'User__c', createable: true, updateable: true, filterable: true, externalId: false },
      ],
    });
    const plan = await provision.plan(fakeConn as never, {
      usersDoc: {
        users: [
          {
            related: ['employee'],
            FederationIdentifier: 'EMP-1',
            Department: 'Operations',
            ProfileId: '00exx0000000001AAA',
            Username: 'employee@example.test',
            LastName: 'Employee',
            Alias: 'employ',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      },
      personasDoc: { personas: {} },
      personasSupplied: false,
      relatedDoc: {
        relationships: {
          employee: {
            sobject: 'Employee__c',
            phase: 'after',
            match: { field: 'External_Id__c', from: 'user.FederationIdentifier' },
            fields: { User__c: { from: 'user.Id' }, Department__c: { from: 'user.Department' } },
          },
        },
      },
      fuzzyUsername: false,
    });
    const result = await applyProvisionWithLegacyOutput(fakeConn as never, plan, (key) => key);

    const userCreate = fakeConn.sobjectMap.User.create;
    const [relatedPayloads] = relatedCreate.firstCall.args as [Array<Record<string, unknown>>];
    expect(relatedCreate.calledAfter(userCreate)).to.equal(true);
    expect(relatedPayloads[0]).to.deep.include({
      External_Id__c: 'EMP-1',
      Department__c: 'Operations',
      User__c: result.users[0].id,
    });
    expect(result.users[0].relatedRecords?.[0]).to.deep.include({ action: 'created', status: 'applied' });
  });

  it('marks the User failed when related-record DML fails without undoing the User save', async () => {
    const fakeConn = createFakeConnection();
    fakeConn.sobjectMap['Employee__c'] = {
      create: sinon.stub().resolves([{ success: false, errors: [{ message: 'required related field missing' }] }]),
      update: bulkSuccessStub('a01xx000000000'),
      delete: sinon.stub(),
    };
    fakeConn.describe.withArgs('Employee__c').resolves({
      fields: [
        { name: 'External_Id__c', createable: true, updateable: true, filterable: true, externalId: true },
        { name: 'User__c', createable: true, updateable: true, filterable: true, externalId: false },
      ],
    });
    const plan = await provision.plan(fakeConn as never, {
      usersDoc: {
        users: [
          {
            related: ['employee'],
            FederationIdentifier: 'EMP-2',
            ProfileId: '00exx0000000001AAA',
            Username: 'employee-two@example.test',
            LastName: 'Employee',
            Alias: 'employ',
            TimeZoneSidKey: 'America/Los_Angeles',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
          },
        ],
      },
      personasDoc: { personas: {} },
      personasSupplied: false,
      relatedDoc: {
        relationships: {
          employee: {
            sobject: 'Employee__c',
            phase: 'after',
            match: { field: 'External_Id__c', from: 'user.FederationIdentifier' },
            fields: { User__c: { from: 'user.Id' } },
          },
        },
      },
      fuzzyUsername: false,
    });
    const result = await applyProvisionWithLegacyOutput(fakeConn as never, plan, (key) => key);

    expect(fakeConn.sobjectMap.User.create.calledOnce).to.equal(true);
    expect(result.users[0].status).to.equal('failed');
    expect(result.users[0].id).to.be.a('string');
    expect(result.users[0].relatedRecords?.[0]).to.deep.include({ action: 'skipped', status: 'failed' });
  });

  describe('related-record v2 command integration', () => {
    const user = (key: string) => ({
      FederationIdentifier: key,
      ProfileId: '00exx0000000001AAA',
      Username: `${key}@example.test`,
      LastName: 'External',
      Alias: 'extern',
      TimeZoneSidKey: 'America/Los_Angeles',
      LocaleSidKey: 'en_US',
      EmailEncodingKey: 'UTF-8',
      LanguageLocaleKey: 'en_US',
      related: ['contact'],
    });

    const payloads = (create: sinon.SinonStub): Array<Record<string, unknown>> =>
      create.firstCall.args[0] as Array<Record<string, unknown>>;

    const setup = (sobject = 'Contact') => {
      const conn = createFakeConnection();
      const userDescribe = conn.describe() as Promise<{ fields: Array<Record<string, unknown>> }>;
      conn.describe.withArgs('User').callsFake(async () => {
        const description = await userDescribe;
        return {
          fields: [...description.fields, { name: 'ContactId', createable: true, updateable: true }],
        };
      });
      conn.describe.withArgs(sobject).resolves({
        fields: [
          { name: 'Id', readable: true },
          { name: 'External_Id__c', createable: true, updateable: true, filterable: true, externalId: true },
          { name: 'LastName', createable: true, updateable: true },
          { name: 'AccountId', createable: true, updateable: true },
          { name: 'PersonContactId', readable: true },
        ],
        recordTypeInfos: [{ recordTypeId: '012person', name: 'Person', available: true, isPersonType: true }],
      });
      conn.sobjectMap[sobject] = {
        create: bulkSuccessStub('a01xx000000000'),
        update: bulkSuccessStub('a01xx000000000'),
        delete: sinon.stub(),
      };
      conn.query.callsFake(async (soql: string) => {
        if (soql.includes('FROM Profile')) {
          return { records: [{ Id: '00exx0000000001AAA', Name: 'Admin', UserLicense: { Name: 'Salesforce' } }] };
        }
        if (soql.includes('FROM RecordType')) {
          return {
            records: [
              { Id: '012person', Name: 'Person', DeveloperName: 'Person', SobjectType: 'Account', IsPersonType: true },
            ],
          };
        }
        return { records: [] };
      });
      return conn;
    };

    const catalog = (sobject = 'Contact') => ({
      relationships: {
        contact: {
          sobject,
          phase: 'before',
          ...(sobject === 'Account' ? { recordType: { developerName: 'Person' } } : {}),
          match: { field: 'External_Id__c', from: 'user.FederationIdentifier' },
          fields: { LastName: { from: 'user.LastName' } },
          linkUser: { userField: 'ContactId', fromRelatedField: sobject === 'Account' ? 'PersonContactId' : 'Id' },
        },
      },
    });

    const runCommand = async (
      conn: FakeConnection,
      users: Array<Record<string, unknown>>,
      relatedDoc: unknown = catalog(),
      dryRun = false,
      extraFlags: Record<string, unknown> = {}
    ) => {
      const dir = mkdtempSync(join(tmpdir(), 'warden-related-v2-'));
      const usersPath = join(dir, 'users.json');
      const relatedPath = join(dir, 'related.json');
      writeFileSync(usersPath, JSON.stringify({ users }));
      writeFileSync(relatedPath, JSON.stringify(relatedDoc));
      sinon.stub(UserProvision.prototype as unknown as Record<string, unknown>, 'parse').resolves({
        flags: {
          'target-org': { getConnection: () => conn },
          'users-def': usersPath,
          'related-def': relatedDoc ? relatedPath : undefined,
          'no-prompt': true,
          'dry-run': dryRun,
          'fuzzy-username': false,
          ...extraFlags,
        },
      });
      return UserProvision.run([]);
    };

    it('creates and links a Contact before saving the User and displays the license warning without prompting', async () => {
      const conn = setup();
      const confirm = sinon.stub(UserProvision.prototype as unknown as { confirm: () => Promise<boolean> }, 'confirm');
      const result = await runCommand(conn, [user('CONTACT-1')]);
      expect(result.users[0].status).to.equal('created');
      expect(conn.sobjectMap.Contact.create.calledBefore(conn.sobjectMap.User.create)).to.equal(true);
      expect(conn.sobjectMap.Contact.create.firstCall.args[1]).to.deep.equal({ allOrNone: false });
      expect(payloads(conn.sobjectMap.User.create)[0].ContactId).to.equal(result.users[0].relatedRecords?.[0].recordId);
      expect(result.users[0].relatedRecords?.[0]).to.deep.include({
        phase: 'before',
        action: 'created',
        status: 'applied',
      });
      expect(warningMessages().some((message) => message.includes('Salesforce'))).to.equal(true);
      expect(confirm.called).to.equal(false);
    });

    it('reads a created Person Account contact Id between Account and User saves', async () => {
      const conn = setup('Account');
      conn.query
        .withArgs(sinon.match((soql: string) => soql.includes('PersonContactId') && soql.includes('WHERE Id IN')))
        .resolves({
          records: [{ Id: makeSuccessResults([{}], 'a01xx000000000')[0].id, PersonContactId: '003person' }],
        });
      const result = await runCommand(conn, [user('PERSON-1')], catalog('Account'));
      expect(result.users[0].status).to.equal('created');
      const read = conn.query
        .getCalls()
        .find(
          (call) =>
            (call.args[0] as string).includes('WHERE Id IN') && (call.args[0] as string).includes('PersonContactId')
        );
      expect(read).not.to.equal(undefined);
      expect(conn.sobjectMap.Account.create.firstCall.calledBefore(read!)).to.equal(true);
      expect(read!.calledBefore(conn.sobjectMap.User.create.firstCall)).to.equal(true);
      expect(payloads(conn.sobjectMap.User.create)[0].ContactId).to.equal('003person');
      expect(payloads(conn.sobjectMap.Account.create)[0]).not.to.have.property('PersonContactId');
    });

    it('batches shared context lookups and excludes metadata from User saves', async () => {
      const conn = setup();
      conn.describe
        .withArgs('Account')
        .resolves({ fields: [{ name: 'External_Id__c', readable: true, filterable: true, externalId: true }] });
      conn.query
        .withArgs(sinon.match((soql: string) => soql.includes('FROM Account')))
        .resolves({ records: [{ Id: '001parent', External_Id__c: 'PARENT' }] });
      const doc = catalog();
      const fields = doc.relationships.contact.fields as Record<string, unknown>;
      fields.AccountId = { from: 'context.account' };
      const users = ['LOOKUP-1', 'LOOKUP-2'].map((key) => ({
        ...user(key),
        relatedContext: {
          account: { lookup: { sobject: 'Account', field: 'External_Id__c', value: { value: 'PARENT' } } },
        },
      }));
      const result = await runCommand(conn, users, doc);
      expect(result.summary.created).to.equal(2);
      expect(conn.query.getCalls().filter((call) => (call.args[0] as string).includes('FROM Account'))).to.have.length(
        1
      );
      expect(
        payloads(conn.sobjectMap.Contact.create).map((row: Record<string, unknown>) => row.AccountId)
      ).to.deep.equal(['001parent', '001parent']);
      for (const row of payloads(conn.sobjectMap.User.create)) {
        expect(row).not.to.have.property('related');
        expect(row).not.to.have.property('relatedContext');
      }
    });

    it('omits only the user whose before record fails from the bulk User save', async () => {
      const conn = setup();
      conn.sobjectMap.Contact.create.callsFake(async (items: unknown) => {
        const results: unknown[] = makeSuccessResults(items, 'a01xx000000000');
        results[1] = { success: false, errors: [{ message: 'Contact rejected' }] };
        return results;
      });
      const result = await runCommand(conn, ['OK-1', 'FAIL', 'OK-3'].map(user));
      expect(result.summary).to.include({ created: 2, failed: 1 });
      expect(
        payloads(conn.sobjectMap.User.create).map((row: Record<string, unknown>) => row.FederationIdentifier)
      ).to.deep.equal(['OK-1', 'OK-3']);
      const failed = result.users.find((row) => row.status === 'failed');
      expect(failed?.relatedRecords?.[0]).to.include({ phase: 'before', status: 'failed' });
      expect(failed?.relatedRecords?.[0].error).to.include('Contact rejected');
      expect(failed?.errors).to.deep.equal([failed?.relatedRecords?.[0].error]);
    });

    it('previews before records and resolves context lookups without DML', async () => {
      const conn = setup();
      conn.describe.withArgs('Account').resolves({
        fields: [{ name: 'External_Id__c', readable: true, filterable: true, externalId: true }],
      });
      conn.query
        .withArgs(sinon.match((soql: string) => soql.includes('FROM Account')))
        .resolves({ records: [{ Id: '001parent', External_Id__c: 'PARENT' }] });
      const doc = catalog();
      (doc.relationships.contact.fields as Record<string, unknown>).AccountId = { from: 'context.account' };
      const result = await runCommand(
        conn,
        [
          {
            ...user('PREVIEW'),
            relatedContext: {
              account: { lookup: { sobject: 'Account', field: 'External_Id__c', value: { value: 'PARENT' } } },
            },
          },
        ],
        doc,
        true
      );
      expect(conn.sobject.called).to.equal(false);
      expect(conn.query.getCalls().filter((call) => (call.args[0] as string).includes('FROM Account'))).to.have.length(
        1
      );
      expect(result.users[0].relatedRecords?.[0]).to.include({
        phase: 'before',
        action: 'wouldCreate',
        status: 'planned',
      });
    });

    it('preserves the created before record when the User save fails', async () => {
      const conn = setup();
      conn.sobjectMap.User.create.resolves([{ success: false, errors: [{ message: 'User rejected' }] }]);
      const result = await runCommand(conn, [user('ORPHAN')]);
      expect(result.users[0].status).to.equal('failed');
      expect(result.users[0].relatedRecords?.[0]).to.include({ phase: 'before', action: 'created', status: 'applied' });
      expect(result.users[0].relatedRecords?.[0].recordId).to.be.a('string');
      expect(conn.sobjectMap.Contact.delete.called).to.equal(false);
    });

    it('defaults cleanup to false', () => {
      expect(UserProvision.flags['cleanup-on-failure'].default).to.equal(false);
    });

    for (const deleteFails of [false, true]) {
      it(`reports ${
        deleteFails ? 'failed' : 'successful'
      } cleanup in CSV and full org logs after a User save failure`, async () => {
        const conn = setup();
        conn.sobjectMap.User.create.resolves([{ success: false, errors: [{ message: 'User rejected' }] }]);
        conn.sobjectMap.Contact.delete.resolves([
          deleteFails ? { success: false, errors: [{ message: 'Delete blocked' }] } : { success: true, errors: [] },
        ]);
        conn.describe.withArgs(WARDEN_RUN_OBJECT).resolves({ name: WARDEN_RUN_OBJECT });
        for (const object of [WARDEN_RUN_OBJECT, WARDEN_ITEM_OBJECT]) {
          conn.sobjectMap[object] = {
            create: bulkSuccessStub('a09xx000000000'),
            update: bulkSuccessStub('a09xx000000000'),
            delete: sinon.stub(),
          };
        }
        const dir = mkdtempSync(join(tmpdir(), 'warden-cleanup-output-'));
        const outputFile = join(dir, 'result.csv');
        const result = await runCommand(conn, [user('CLEANUP')], catalog(), false, {
          'cleanup-on-failure': true,
          'log-to-org': true,
          'log-detail': 'full',
          output: 'csv',
          'output-file': outputFile,
        });
        const related = result.users[0].relatedRecords!;
        const action = deleteFails ? 'deleteFailed' : 'deleted';
        expect(related.map((row) => row.action)).to.deep.equal(['created', action]);
        expect(related[1]).to.include({ recordId: related[0].recordId, status: deleteFails ? 'failed' : 'applied' });
        expect(conn.sobjectMap.Contact.delete.firstCall.args).to.deep.equal([
          [related[0].recordId],
          { allOrNone: false },
        ]);
        expect(result.summary).to.include({ total: 1, created: 0, updated: 0, failed: 1 });
        expect(result.users[0].errors.join(' ')).to.include('User rejected');
        expect(conn.sobjectMap.User.delete.called).to.equal(false);
        expect(JSON.stringify(result)).not.to.include('createdInThisRun');
        const csv = readFileSync(outputFile, 'utf8');
        expect(csv.split('\n')[0]).to.equal(provisionCsvHeader);
        expect(csv).to.include(`contact before Contact ${action}`);
        expect(renderProvisionHuman(result)).to.include(`before Contact ${action}`);
        const items = payloads(conn.sobjectMap[WARDEN_ITEM_OBJECT].create);
        expect(items.find((row) => row.wdn_Detail__c === 'Contact contact before created')).to.include({
          wdn_Action__c: 'related',
          wdn_Category__c: 'Related',
        });
        const item = items.find((row) => row.wdn_Detail__c === `Contact contact before ${action}`);
        expect(item).to.include({ wdn_Action__c: 'related', wdn_Category__c: 'Related' });
        if (deleteFails) {
          expect(related[1].error).to.include('Delete blocked');
          expect(csv).to.include('Delete blocked');
          expect(renderProvisionHuman(result)).to.include('Delete blocked');
          expect(item?.wdn_Error__c).to.include('Delete blocked');
        }
      });
    }

    it('keeps a Contact linked to a saved User when an after relationship fails', async () => {
      const conn = setup();
      conn.describe.withArgs('Employee__c').resolves({
        fields: [
          { name: 'External_Id__c', createable: true, updateable: true, filterable: true, externalId: true },
          { name: 'User__c', createable: true, updateable: true },
        ],
      });
      conn.sobjectMap.Employee__c = {
        create: sinon.stub().resolves([{ success: false, errors: [{ message: 'Employee rejected' }] }]),
        update: sinon.stub(),
        delete: sinon.stub(),
      };
      const doc = {
        relationships: {
          ...catalog().relationships,
          employee: {
            sobject: 'Employee__c',
            phase: 'after',
            match: { field: 'External_Id__c', from: 'user.FederationIdentifier' },
            fields: { User__c: { from: 'user.Id' } },
          },
        },
      };
      const result = await runCommand(conn, [{ ...user('LINKED'), related: ['contact', 'employee'] }], doc, false, {
        'cleanup-on-failure': true,
      });
      expect(result.users[0].status).to.equal('failed');
      const retained = result.users[0].relatedRecords?.find(
        (row) => row.relationship === 'contact' && row.action === 'skipped'
      );
      expect(retained).to.include({ status: 'skipped' });
      expect(retained?.detail).to.include('User');
      expect(payloads(conn.sobjectMap.User.create)[0].ContactId).to.equal(retained?.recordId);
      expect(conn.sobjectMap.Contact.delete.called).to.equal(false);
      expect(conn.sobjectMap.Employee__c.delete.called).to.equal(false);
      expect(conn.sobjectMap.User.delete.called).to.equal(false);
    });

    it('warns that cleanup has no effect in a dry run and performs no DML', async () => {
      const conn = setup();
      const result = await runCommand(conn, [user('PREVIEW-CLEANUP')], catalog(), true, {
        'cleanup-on-failure': true,
      });
      expect(result.users[0].relatedRecords?.[0]).to.include({ action: 'wouldCreate', status: 'planned' });
      expect(conn.sobject.called).to.equal(false);
      expect(
        warningMessages().some((message) => message.includes('--cleanup-on-failure has no effect with --dry-run'))
      ).to.equal(true);
    });

    it('fails only a user with a missing referenced context key', async () => {
      const conn = setup();
      const doc = catalog();
      (doc.relationships.contact.fields as Record<string, unknown>).AccountId = { from: 'context.account' };
      const result = await runCommand(
        conn,
        [user('MISSING'), { ...user('PRESENT'), relatedContext: { account: '001parent' } }],
        doc
      );
      expect(result.summary).to.include({ created: 1, failed: 1 });
      expect(payloads(conn.sobjectMap.User.create)).to.have.length(1);
      expect(payloads(conn.sobjectMap.User.create)[0].FederationIdentifier).to.equal('PRESENT');
    });

    it('ignores unused context without a related catalog', async () => {
      const conn = setup();
      const { related, ...input } = user('UNUSED');
      void related;
      const result = await runCommand(conn, [{ ...input, relatedContext: { account: '001parent' } }], null);
      expect(result.summary.created).to.equal(1);
      expect(payloads(conn.sobjectMap.User.create)[0]).not.to.have.property('relatedContext');
    });
  });
});
