/* eslint-disable camelcase */
import type { Connection } from '@salesforce/core';
import { expect } from 'chai';
import sinon from 'sinon';
import {
  COMPONENT_PERSONA_FIELD,
  COMPONENT_REFERENCE_FIELD,
  COMPONENT_TYPE_FIELD,
  PERSONA_API_NAME_FIELD,
  PERSONA_ACTIVE_FIELD,
  PERSONA_ASSIGNMENT_OBJECT,
  PERSONA_ASSIGNMENT_STATUS_FIELD,
  PERSONA_COMPONENT_OBJECT,
  PERSONA_NAME_FIELD,
  PERSONA_OBJECT,
  diffPersonaDocuments,
  importOrgPersonas,
  readOrgPersonas,
  readHeldPersonas,
  renderPersonaDiff,
  type PersonaDiff,
} from '../../src/userShared/personas.js';

const connection = (value: unknown): Connection => value as Connection;

describe('org persona adapter', () => {
  afterEach(() => sinon.restore());

  it('maps active org personas into the canonical persona document', async () => {
    const query = sinon.stub();
    query.onFirstCall().resolves({
      records: [
        { Id: 'a01', [PERSONA_API_NAME_FIELD]: 'ops', [PERSONA_ACTIVE_FIELD]: true },
        { Id: 'a02', [PERSONA_API_NAME_FIELD]: 'support', [PERSONA_ACTIVE_FIELD]: true },
      ],
    });
    query.onSecondCall().resolves({
      records: [
        {
          Id: 'c01',
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: 'Ops_Read',
        },
        {
          Id: 'c02',
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Queue',
          [COMPONENT_REFERENCE_FIELD]: 'Support_Queue',
        },
        {
          Id: 'c03',
          [COMPONENT_PERSONA_FIELD]: 'a02',
          [COMPONENT_TYPE_FIELD]: 'Public Group',
          [COMPONENT_REFERENCE_FIELD]: 'Support_Group',
        },
      ],
    });

    const result = await readOrgPersonas(connection({ query }));

    expect(result.count).to.equal(2);
    expect(result.document).to.deep.equal({
      personas: {
        ops: { permissionSets: ['Ops_Read'], permissionSetGroups: [], publicGroups: [], queues: ['Support_Queue'] },
        support: { permissionSets: [], permissionSetGroups: [], publicGroups: ['Support_Group'], queues: [] },
      },
    });
  });

  it('reads active held personas by user and excludes revoked assignments', async () => {
    const query = sinon.stub().resolves({
      records: [
        {
          Id: 'a10',
          wdn_User__c: '005-user',
          wdn_Persona__r: { [PERSONA_API_NAME_FIELD]: 'support' },
        },
      ],
    });

    const result = await readHeldPersonas(connection({ query }), ['005-user']);

    expect(result).to.deep.equal([{ id: 'a10', userId: '005-user', persona: 'support' }]);
    expect(query.firstCall.args[0]).to.include(`FROM ${PERSONA_ASSIGNMENT_OBJECT}`);
    expect(query.firstCall.args[0]).to.include(`${PERSONA_ASSIGNMENT_STATUS_FIELD} = 'Active'`);
  });

  it('follows queryMore pages for readHeldPersonas across a 200-id batch', async () => {
    const userIds = Array.from({ length: 200 }, (_, index) => `005-${index}`);
    const query = sinon.stub().resolves({
      records: [
        { Id: 'a10', wdn_User__c: '005-0', wdn_Persona__r: { [PERSONA_API_NAME_FIELD]: 'ops' } },
      ],
      done: false,
      nextRecordsUrl: '/cursor-1',
    });
    const queryMore = sinon.stub().withArgs('/cursor-1').resolves({
      records: [
        { Id: 'a11', wdn_User__c: '005-199', wdn_Persona__r: { [PERSONA_API_NAME_FIELD]: 'support' } },
      ],
      done: true,
    });

    const result = await readHeldPersonas(connection({ query, queryMore }), userIds);

    expect(query.callCount).to.equal(1);
    expect(queryMore.calledOnceWithExactly('/cursor-1')).to.equal(true);
    expect(result).to.deep.equal([
      { id: 'a10', userId: '005-0', persona: 'ops' },
      { id: 'a11', userId: '005-199', persona: 'support' },
    ]);
  });

  it('adds missing components and only prunes them when requested', async () => {
    const query = sinon.stub();
    query.onFirstCall().resolves({ records: [{ Id: 'a01', [PERSONA_API_NAME_FIELD]: 'ops' }] });
    query.onSecondCall().resolves({
      records: [
        {
          Id: 'c01',
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: 'Old',
        },
      ],
    });
    const upsert = sinon.stub().resolves({ success: true, id: 'a01' });
    const create = sinon.stub().resolves({ success: true, id: 'c02' });
    const remove = sinon.stub().resolves({ success: true, id: 'c01' });
    const personaSObject = { upsert };
    const componentSObject = { create, delete: remove };
    const sobject = sinon.stub();
    sobject.withArgs(PERSONA_OBJECT).returns(personaSObject);
    sobject.withArgs(PERSONA_COMPONENT_OBJECT).returns(componentSObject);

    const result = await importOrgPersonas(
      connection({ query, sobject }),
      { personas: { ops: { permissionSets: ['New'] } } },
      false
    );

    expect(result).to.deep.equal({ personas: 1, components: 1 });
    expect(
      create.calledOnceWithExactly([
        {
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: 'New',
        },
      ])
    ).to.equal(true);
    expect(remove.notCalled).to.equal(true);

    query.resetHistory();
    query.onFirstCall().resolves({ records: [{ Id: 'a01', [PERSONA_API_NAME_FIELD]: 'ops' }] });
    query.onSecondCall().resolves({
      records: [
        {
          Id: 'c01',
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: 'Old',
        },
      ],
    });
    await importOrgPersonas(connection({ query, sobject }), { personas: { ops: { permissionSets: ['New'] } } }, true);
    expect(remove.calledOnceWithExactly(['c01'])).to.equal(true);
  });

  it('sets a deterministic standard Name when creating a new persona', async () => {
    const query = sinon.stub();
    query.onFirstCall().resolves({ records: [{ Id: 'a-new', [PERSONA_API_NAME_FIELD]: 'new' }] });
    query.onSecondCall().resolves({ records: [] });
    const upsert = sinon.stub().resolves({ success: true, id: 'a-new' });
    const sobject = sinon.stub().withArgs(PERSONA_OBJECT).returns({ upsert });

    await importOrgPersonas(connection({ query, sobject }), { personas: { new: {} } });

    expect(
      upsert.calledOnceWithExactly(
        [{ [PERSONA_NAME_FIELD]: 'new', [PERSONA_API_NAME_FIELD]: 'new', [PERSONA_ACTIVE_FIELD]: true }],
        PERSONA_API_NAME_FIELD
      )
    ).to.equal(true);
  });

  it('batches large persona imports across queries and collection writes', async () => {
    const names = Array.from({ length: 201 }, (_, index) => `persona-${index}`);
    const personaRecords = names.map((name, index) => ({ Id: `a${index}`, [PERSONA_API_NAME_FIELD]: name }));
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes(PERSONA_API_NAME_FIELD)) return { records: personaRecords };
      return { records: [] };
    });
    const upsert = sinon
      .stub()
      .callsFake(async (records: unknown[]) => records.map((_, index) => ({ success: true, id: `a${index}` })));
    const create = sinon
      .stub()
      .callsFake(async (records: unknown[]) => records.map((_, index) => ({ success: true, id: `c${index}` })));
    const personaSObject = { upsert };
    const componentSObject = { create, delete: sinon.stub() };
    const sobject = sinon.stub();
    sobject.withArgs(PERSONA_OBJECT).returns(personaSObject);
    sobject.withArgs(PERSONA_COMPONENT_OBJECT).returns(componentSObject);

    const result = await importOrgPersonas(connection({ query, sobject }), {
      personas: Object.fromEntries(names.map((name) => [name, { permissionSets: [`${name}-read`] }])),
    });

    expect(result).to.deep.equal({ personas: 201, components: 201 });
    expect(upsert.callCount).to.equal(2);
    expect(upsert.getCall(0).args[0]).to.have.length(200);
    expect(upsert.getCall(1).args[0]).to.have.length(1);
    expect(create.getCall(0).args[0]).to.have.length(200);
    expect(create.getCall(1).args[0]).to.have.length(1);
    expect(query.getCalls().map((call) => (call.args[0] as string).match(/'[^']*'/g)?.length)).to.deep.equal([
      200, 1, 200, 1,
    ]);
  });

  it('batches pruned component deletes', async () => {
    const names = Array.from({ length: 201 }, (_, index) => `persona-${index}`);
    const personaRecords = names.map((name, index) => ({ Id: `a${index}`, [PERSONA_API_NAME_FIELD]: name }));
    const existingComponents = names.map((name, index) => ({
      Id: `c${index}`,
      [COMPONENT_PERSONA_FIELD]: `a${index}`,
      [COMPONENT_TYPE_FIELD]: 'Permission Set',
      [COMPONENT_REFERENCE_FIELD]: `${name}-old`,
    }));
    let componentQuery = 0;
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes(PERSONA_API_NAME_FIELD)) return { records: personaRecords };
      const start = componentQuery++ === 0 ? 0 : 200;
      return { records: existingComponents.slice(start, start + 200) };
    });
    const upsert = sinon
      .stub()
      .callsFake(async (records: unknown[]) => records.map((_, index) => ({ success: true, id: `a${index}` })));
    const remove = sinon.stub().callsFake(async (ids: string[]) => ids.map((id) => ({ success: true, id })));
    const sobject = sinon.stub();
    sobject.withArgs(PERSONA_OBJECT).returns({ upsert });
    sobject.withArgs(PERSONA_COMPONENT_OBJECT).returns({ create: sinon.stub(), delete: remove });

    const result = await importOrgPersonas(
      connection({ query, sobject }),
      { personas: Object.fromEntries(names.map((name) => [name, {}])) },
      true
    );

    expect(result).to.deep.equal({ personas: 201, components: 0, prunedComponents: 201 });
    expect(remove.getCall(0).args[0]).to.have.length(200);
    expect(remove.getCall(1).args[0]).to.have.length(1);
  });

  it('fails when a later parent upsert batch returns an error', async () => {
    const names = Array.from({ length: 201 }, (_, index) => `persona-${index}`);
    const query = sinon.stub();
    const upsert = sinon.stub();
    upsert
      .onFirstCall()
      .callsFake(async (records: unknown[]) => records.map((_, index) => ({ success: true, id: `a${index}` })));
    upsert.onSecondCall().resolves({ success: false, errors: [{ message: 'second batch failed' }] });
    const sobject = sinon.stub().withArgs(PERSONA_OBJECT).returns({ upsert });

    let error: unknown;
    try {
      await importOrgPersonas(connection({ query, sobject }), {
        personas: Object.fromEntries(names.map((name) => [name, {}])),
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).to.be.instanceOf(Error);
    expect((error as Error).message).to.include('second batch failed');
    expect(upsert.callCount).to.equal(2);
    expect(query.notCalled).to.equal(true);
  });

  it('classifies added, removed, and changed persona definitions', () => {
    const result = diffPersonaDocuments(
      { personas: { ops: { permissionSets: ['New'] }, added: {} } },
      { personas: { ops: { permissionSets: ['Old'] }, removed: {} } }
    );
    expect(result.added).to.deep.equal(['added']);
    expect(result.removed).to.deep.equal(['removed']);
    expect(result.changed.map(({ name }) => name)).to.deep.equal(['ops']);
  });

  it('renders an empty persona diff with zero counts', () => {
    expect(renderPersonaDiff({ added: [], removed: [], changed: [] })).to.equal('Added: 0\nRemoved: 0\nChanged: 0');
  });

  it('renders added, removed, and changed persona names in order', () => {
    const diff: PersonaDiff = {
      added: ['alpha', 'beta'],
      removed: ['legacy', 'retired'],
      changed: [
        { name: 'ops', before: { permissionSets: ['Old'] }, after: { permissionSets: ['New'] } },
        { name: 'support', before: { queues: ['Old_Queue'] }, after: { queues: ['New_Queue'] } },
      ],
    };

    expect(renderPersonaDiff(diff)).to.equal(
      [
        'Added: 2',
        'Removed: 2',
        'Changed: 2',
        '  + alpha',
        '  + beta',
        '  - legacy',
        '  - retired',
        '  ~ ops',
        '  ~ support',
      ].join('\n')
    );
  });

  it('renders the names produced by diffPersonaDocuments', () => {
    const diff = diffPersonaDocuments(
      { personas: { added: {}, shared: { permissionSets: ['New'] } } },
      { personas: { shared: { permissionSets: ['Old'] }, removed: {} } }
    );

    expect(renderPersonaDiff(diff)).to.equal(
      ['Added: 1', 'Removed: 1', 'Changed: 1', '  + added', '  - removed', '  ~ shared'].join('\n')
    );
  });

  it('treats omitted persona lists as empty when comparing with org personas', () => {
    const result = diffPersonaDocuments(
      { personas: { ops: { permissionSets: ['B', 'A'] } } },
      { personas: { ops: { permissionSets: ['A', 'B'], permissionSetGroups: [], publicGroups: [], queues: [] } } }
    );
    expect(result).to.deep.equal({ added: [], removed: [], changed: [] });
  });

  it('normalizes and deduplicates component identities in diffs while preserving types, other fields, and spellings', () => {
    const equivalent = diffPersonaDocuments(
      { personas: { ops: { permissionSets: ['  ops_read  ', 'OPS_READ'], queues: ['Ops_Queue'] } } },
      {
        personas: {
          ops: {
            permissionSets: ['Ops_Read'],
            permissionSetGroups: [],
            publicGroups: [],
            queues: ['  ops_queue '],
          },
        },
      }
    );
    expect(equivalent).to.deep.equal({ added: [], removed: [], changed: [] });

    const distinctType = diffPersonaDocuments(
      { personas: { ops: { queues: ['Ops_Read'] } } },
      { personas: { ops: { permissionSets: ['Ops_Read'], permissionSetGroups: [], publicGroups: [], queues: [] } } }
    );
    expect(distinctType.changed).to.have.length(1);
    expect(distinctType.changed[0].before.permissionSets).to.deep.equal(['Ops_Read']);
    expect(distinctType.changed[0].after.queues).to.deep.equal(['Ops_Read']);

    const otherFields = diffPersonaDocuments(
      {
        personas: {
          ops: {
            profile: 'Standard User',
            userAttributes: { Department: 'sales' },
            permissionSets: ['  ops_read  '],
          },
        },
      },
      {
        personas: {
          ops: {
            profile: 'Standard User',
            userAttributes: { Department: 'Sales' },
            permissionSets: ['Ops_Read'],
            permissionSetGroups: [],
            publicGroups: [],
            queues: [],
          },
        },
      }
    );
    expect(otherFields.changed).to.have.length(1);
    expect(otherFields.changed[0].before.permissionSets).to.deep.equal(['Ops_Read']);
    expect(otherFields.changed[0].after.permissionSets).to.deep.equal(['  ops_read  ']);
  });

  it('maps case and whitespace component type variants and keeps first spelling when reading org personas', async () => {
    const query = sinon.stub();
    query.onFirstCall().resolves({
      records: [{ Id: 'a01', [PERSONA_API_NAME_FIELD]: 'ops', [PERSONA_ACTIVE_FIELD]: true }],
    });
    query.onSecondCall().resolves({
      records: [
        {
          Id: 'c01',
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: '  permission set  ',
          [COMPONENT_REFERENCE_FIELD]: 'Ops_Read',
        },
        {
          Id: 'c02',
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: '  ops_read  ',
        },
      ],
    });

    const result = await readOrgPersonas(connection({ query }));

    expect(result.document).to.deep.equal({
      personas: {
        ops: { permissionSets: ['Ops_Read'], permissionSetGroups: [], publicGroups: [], queues: [] },
      },
    });
  });

  it('skips creates and retains matches for case and whitespace component variants during prune', async () => {
    const query = sinon.stub();
    query.onFirstCall().resolves({ records: [{ Id: 'a01', [PERSONA_API_NAME_FIELD]: 'ops' }] });
    query.onSecondCall().resolves({
      records: [
        {
          Id: 'c01',
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'permission set',
          [COMPONENT_REFERENCE_FIELD]: 'Ops_Read',
        },
        {
          Id: 'c02',
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: 'Unrelated_Perm',
        },
      ],
    });
    const upsert = sinon.stub().resolves({ success: true, id: 'a01' });
    const create = sinon.stub().resolves([]);
    const remove = sinon.stub().resolves({ success: true, id: 'c02' });
    const sobject = sinon.stub();
    sobject.withArgs(PERSONA_OBJECT).returns({ upsert });
    sobject.withArgs(PERSONA_COMPONENT_OBJECT).returns({ create, delete: remove });

    const result = await importOrgPersonas(
      connection({ query, sobject }),
      { personas: { ops: { permissionSets: ['  ops_read  '] } } },
      true
    );

    expect(result).to.deep.equal({ personas: 1, components: 1, prunedComponents: 1 });
    expect(create.notCalled).to.equal(true);
    expect(remove.calledOnceWithExactly(['c02'])).to.equal(true);
  });

  it('deduplicates equivalent desired components while keeping distinct types, personas, and first values', async () => {
    const query = sinon.stub();
    query.onFirstCall().resolves({
      records: [
        { Id: 'a01', [PERSONA_API_NAME_FIELD]: 'ops' },
        { Id: 'a02', [PERSONA_API_NAME_FIELD]: 'support' },
      ],
    });
    query.onSecondCall().resolves({ records: [] });
    const upsert = sinon.stub().resolves([
      { success: true, id: 'a01' },
      { success: true, id: 'a02' },
    ]);
    const create = sinon.stub().resolves([
      { success: true, id: 'c01' },
      { success: true, id: 'c02' },
      { success: true, id: 'c03' },
    ]);
    const sobject = sinon.stub();
    sobject.withArgs(PERSONA_OBJECT).returns({ upsert });
    sobject.withArgs(PERSONA_COMPONENT_OBJECT).returns({ create, delete: sinon.stub() });

    const result = await importOrgPersonas(connection({ query, sobject }), {
      personas: {
        ops: { permissionSets: ['Ops_Read', '  ops_read  '], queues: ['Ops_Read'] },
        support: { permissionSets: ['ops_read'] },
      },
    });

    expect(result).to.deep.equal({ personas: 2, components: 3 });
    expect(
      create.calledOnceWithExactly([
        {
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: 'Ops_Read',
        },
        {
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Queue',
          [COMPONENT_REFERENCE_FIELD]: 'Ops_Read',
        },
        {
          [COMPONENT_PERSONA_FIELD]: 'a02',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: 'ops_read',
        },
      ])
    ).to.equal(true);
  });

  it('does not collide across component tuples containing delimiter characters', async () => {
    const query = sinon.stub();
    query.onFirstCall().resolves({ records: [{ Id: 'a01', [PERSONA_API_NAME_FIELD]: 'ops' }] });
    query.onSecondCall().resolves({
      records: [
        {
          Id: 'c01',
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set|A',
          [COMPONENT_REFERENCE_FIELD]: 'B',
        },
      ],
    });
    const upsert = sinon.stub().resolves({ success: true, id: 'a01' });
    const create = sinon.stub().resolves({ success: true, id: 'c02' });
    const remove = sinon.stub().resolves({ success: true, id: 'c01' });
    const sobject = sinon.stub();
    sobject.withArgs(PERSONA_OBJECT).returns({ upsert });
    sobject.withArgs(PERSONA_COMPONENT_OBJECT).returns({ create, delete: remove });

    const result = await importOrgPersonas(
      connection({ query, sobject }),
      { personas: { ops: { permissionSets: ['A|B'] } } },
      true
    );

    expect(result).to.deep.equal({ personas: 1, components: 1, prunedComponents: 1 });
    expect(
      create.calledOnceWithExactly([
        {
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: 'A|B',
        },
      ])
    ).to.equal(true);
    expect(remove.calledOnceWithExactly(['c01'])).to.equal(true);
  });

  it('translates DUPLICATE_VALUE component insert errors into a readable conflict before pruning', async () => {
    const query = sinon.stub();
    query.onFirstCall().resolves({ records: [{ Id: 'a01', [PERSONA_API_NAME_FIELD]: 'ops' }] });
    query.onSecondCall().resolves({
      records: [
        {
          Id: 'c-old',
          [COMPONENT_PERSONA_FIELD]: 'a01',
          [COMPONENT_TYPE_FIELD]: 'Permission Set',
          [COMPONENT_REFERENCE_FIELD]: 'Old_Perm',
        },
      ],
    });
    const upsert = sinon.stub().resolves({ success: true, id: 'a01' });
    const create = sinon.stub().resolves([
      { success: true, id: 'c01' },
      {
        success: false,
        errors: [{ statusCode: 'DUPLICATE_VALUE', message: 'duplicate value found on wdn_Component_Key__c' }],
      },
    ]);
    const remove = sinon.stub().resolves([]);
    const sobject = sinon.stub();
    sobject.withArgs(PERSONA_OBJECT).returns({ upsert });
    sobject.withArgs(PERSONA_COMPONENT_OBJECT).returns({ create, delete: remove });

    let error: unknown;
    try {
      await importOrgPersonas(
        connection({ query, sobject }),
        { personas: { ops: { permissionSets: ['First_Perm', 'Race_Perm'] } } },
        true
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).to.be.instanceOf(Error);
    expect((error as Error).message).to.include('Permission Set');
    expect((error as Error).message).to.include('Race_Perm');
    expect((error as Error).message).to.include('already exists on the persona');
    expect((error as Error).message).to.not.include('First_Perm');
    expect(remove.notCalled).to.equal(true);
  });

  it('preserves propagation for non-duplicate component insert failures', async () => {
    const query = sinon.stub();
    query.onFirstCall().resolves({ records: [{ Id: 'a01', [PERSONA_API_NAME_FIELD]: 'ops' }] });
    query.onSecondCall().resolves({ records: [] });
    const upsert = sinon.stub().resolves({ success: true, id: 'a01' });
    const create = sinon.stub().resolves([
      {
        success: false,
        errors: [{ statusCode: 'FIELD_CUSTOM_VALIDATION_EXCEPTION', message: 'validation boom' }],
      },
    ]);
    const sobject = sinon.stub();
    sobject.withArgs(PERSONA_OBJECT).returns({ upsert });
    sobject.withArgs(PERSONA_COMPONENT_OBJECT).returns({ create, delete: sinon.stub() });

    let error: unknown;
    try {
      await importOrgPersonas(connection({ query, sobject }), {
        personas: { ops: { permissionSets: ['Broken_Perm'] } },
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).to.be.instanceOf(Error);
    expect((error as Error).message).to.include('Persona component insert failed');
    expect((error as Error).message).to.include('FIELD_CUSTOM_VALIDATION_EXCEPTION');
    expect((error as Error).message).to.include('validation boom');
  });

  describe('private sharing write-error hints', () => {
    const mockPreflight = (
      sharingModel = 'Private',
      mode: 'missing' | 'direct' | 'effective' | 'unavailable' = 'missing'
    ) => ({
      identity: sinon.stub().resolves({ user_id: '005000000000001AAA' }),
      tooling: {
        query: sinon.stub().resolves({
          records: [{ QualifiedApiName: PERSONA_OBJECT, InternalSharingModel: sharingModel }],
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
        if (soql.includes(PERSONA_API_NAME_FIELD)) return { records: [{ Id: 'a01', [PERSONA_API_NAME_FIELD]: 'ops' }] };
        return { records: [] };
      }),
    });

    it('adds the membership hint and retains cause for DUPLICATE_VALUE on wdn_Api_Name__c during persona upsert', async () => {
      for (const dupError of [
        { statusCode: 'DUPLICATE_VALUE', message: 'duplicate value found: wdn_Api_Name__c duplicates record a01' },
        { statusCode: 'DUPLICATE_VALUE', message: 'duplicate value found', fields: ['wdn_Api_Name__c'] },
      ]) {
        const preflight = mockPreflight('Private', 'missing');
        const upsert = sinon.stub().resolves({ success: false, errors: [dupError] });
        const sobject = sinon.stub().withArgs(PERSONA_OBJECT).returns({ upsert });

        let caught: unknown;
        try {
          // eslint-disable-next-line no-await-in-loop
          await importOrgPersonas(connection({ ...preflight, sobject }), { personas: { ops: {} } });
        } catch (error) {
          caught = error;
        }

        expect(caught).to.be.instanceOf(Error);
        expect((caught as Error).message).to.include('DUPLICATE_VALUE');
        expect((caught as Error).message).to.include('wdn_ReadWrite');
        expect((caught as Error).message).to.include('record ownership');
        expect((caught as { cause?: unknown }).cause).to.be.instanceOf(Error);
      }
    });

    it('leaves DUPLICATE_VALUE unchanged for Public ReadWrite orgs and unrelated fields', async () => {
      const publicPreflight = mockPreflight('ReadWrite', 'missing');
      const dupPersona = { statusCode: 'DUPLICATE_VALUE', message: 'duplicate value on wdn_Api_Name__c' };
      const publicSobject = sinon
        .stub()
        .withArgs(PERSONA_OBJECT)
        .returns({ upsert: sinon.stub().resolves({ success: false, errors: [dupPersona] }) });

      let publicErr: unknown;
      try {
        await importOrgPersonas(connection({ ...publicPreflight, sobject: publicSobject }), { personas: { ops: {} } });
      } catch (error) {
        publicErr = error;
      }
      expect((publicErr as Error).message).to.include('DUPLICATE_VALUE');
      expect((publicErr as Error).message).to.not.include('wdn_ReadWrite');

      const otherPreflight = mockPreflight('Private', 'missing');
      const dupOther = { statusCode: 'DUPLICATE_VALUE', message: 'duplicate value on Other_Unique__c' };
      const otherSobject = sinon
        .stub()
        .withArgs(PERSONA_OBJECT)
        .returns({ upsert: sinon.stub().resolves({ success: false, errors: [dupOther] }) });

      let otherErr: unknown;
      try {
        await importOrgPersonas(connection({ ...otherPreflight, sobject: otherSobject }), { personas: { ops: {} } });
      } catch (error) {
        otherErr = error;
      }
      expect((otherErr as Error).message).to.include('Other_Unique__c');
      expect((otherErr as Error).message).to.not.include('wdn_ReadWrite');
      expect(otherPreflight.tooling.query.notCalled).to.equal(true);
    });

    it('adds the membership hint for INSUFFICIENT_ACCESS errors on persona upsert, component insert, and component delete', async () => {
      const accessErr = {
        statusCode: 'INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY',
        message: 'insufficient access rights on cross-reference id',
      };
      const preflight = mockPreflight('Private', 'missing');
      const baseQuery = preflight.query as (soql: string) => Promise<{ records: Array<Record<string, unknown>> }>;
      preflight.query = sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes(`FROM ${PERSONA_COMPONENT_OBJECT}`)) {
          return {
            records: [
              {
                Id: 'c-old',
                [COMPONENT_PERSONA_FIELD]: 'a01',
                [COMPONENT_TYPE_FIELD]: 'Permission Set',
                [COMPONENT_REFERENCE_FIELD]: 'Old',
              },
            ],
          };
        }
        return baseQuery(soql);
      });

      const sobject = sinon.stub();
      sobject.withArgs(PERSONA_OBJECT).returns({ upsert: sinon.stub().resolves({ success: true, id: 'a01' }) });
      sobject.withArgs(PERSONA_COMPONENT_OBJECT).returns({
        create: sinon.stub().resolves({ success: false, errors: [accessErr] }),
        delete: sinon.stub().resolves({ success: false, errors: [accessErr] }),
      });

      let insertErr: unknown;
      try {
        await importOrgPersonas(connection({ ...preflight, sobject }), {
          personas: { ops: { permissionSets: ['New'] } },
        });
      } catch (error) {
        insertErr = error;
      }
      expect((insertErr as Error).message).to.include('INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY');
      expect((insertErr as Error).message).to.include('wdn_ReadWrite');
      expect((insertErr as { cause?: unknown }).cause).to.be.instanceOf(Error);

      let deleteErr: unknown;
      try {
        await importOrgPersonas(connection({ ...preflight, sobject }), { personas: { ops: {} } }, true);
      } catch (error) {
        deleteErr = error;
      }
      expect((deleteErr as Error).message).to.include('INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY');
      expect((deleteErr as Error).message).to.include('wdn_ReadWrite');
      expect((deleteErr as { cause?: unknown }).cause).to.be.instanceOf(Error);
    });

    it('suppresses the hint and preserves the original failure for effective membership and unavailable checks', async () => {
      const dupPersona = {
        statusCode: 'DUPLICATE_VALUE',
        message: 'duplicate value found: wdn_Api_Name__c duplicates record a01',
      };
      for (const mode of ['effective', 'unavailable'] as const) {
        const preflight = mockPreflight('Private', mode);
        const sobject = sinon
          .stub()
          .withArgs(PERSONA_OBJECT)
          .returns({ upsert: sinon.stub().resolves({ success: false, errors: [dupPersona] }) });

        let caught: unknown;
        try {
          // eslint-disable-next-line no-await-in-loop
          await importOrgPersonas(connection({ ...preflight, sobject }), { personas: { ops: {} } });
        } catch (error) {
          caught = error;
        }

        expect(caught).to.be.instanceOf(Error);
        expect((caught as Error).message).to.include('DUPLICATE_VALUE');
        expect((caught as Error).message).to.include('wdn_Api_Name__c duplicates record a01');
        expect((caught as Error).message).to.not.include('wdn_ReadWrite');
        expect((caught as { cause?: unknown }).cause).to.equal(undefined);
        expect(preflight.tooling.query.callCount).to.equal(1);
      }
    });
  });
});
