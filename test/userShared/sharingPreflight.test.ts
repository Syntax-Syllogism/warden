/* eslint-disable camelcase */
import { expect } from 'chai';
import sinon from 'sinon';
import {
  checkWriteAccessPreflight,
  createWriteAccessPreflight,
  isSharingRelatedError,
  sharingHintForErrors,
  WARDEN_READ_WRITE_GROUP,
  WARDEN_SHARING_CHECK_OBJECT,
} from '../../src/userShared/sharingPreflight.js';
import Doctor from '../../src/commands/warden/doctor.js';

type QueryPage = { records: Array<Record<string, unknown>>; done?: boolean; nextRecordsUrl?: string };
type QueryHandler = (soql: string) => Promise<QueryPage>;

const mockConnection = (options: {
  sharingModel?: string | null;
  toolingError?: Error;
  noTooling?: boolean;
  userId?: string | null;
  identityError?: Error;
  noIdentity?: boolean;
  modifyAllData?: boolean;
  modifyAllError?: Error;
  readWriteGroup?: { Id: string; DoesIncludeBosses?: boolean } | null;
  groupError?: Error;
  groupMembers?: Record<string, string[]>;
  groupMemberPageSize?: number;
  groupMemberError?: Error;
  queryMoreError?: Error;
  noQueryMore?: boolean;
  omitNextRecordsUrl?: boolean;
  repeatNextRecordsUrl?: boolean;
  groupsById?: Record<string, { Id: string; Type: string; RelatedId?: string; DoesIncludeBosses?: boolean }>;
  nestedGroupError?: Error;
  user?: { UserRoleId?: string; UserType?: string } | null;
  userError?: Error;
  roleParents?: Record<string, string | undefined>;
  missingRoleIds?: string[];
  roleError?: Error;
}) => {
  const toolingQuery = sinon.stub().callsFake(async () => {
    if (options.toolingError) throw options.toolingError;
    if (options.sharingModel === null) return { records: [] };
    return {
      records: [
        {
          QualifiedApiName: WARDEN_SHARING_CHECK_OBJECT,
          InternalSharingModel: options.sharingModel ?? 'Private',
        },
      ],
    };
  });

  const extractQuoted = (soql: string): string[] => [...soql.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  const cursorPages = new Map<string, QueryPage>();
  let nextCursorId = 0;

  const paginate = (records: Array<Record<string, unknown>>, pageSize?: number): QueryPage => {
    if (!pageSize || records.length <= pageSize) {
      return { records, done: true };
    }
    const pages: Array<Array<Record<string, unknown>>> = [];
    for (let start = 0; start < records.length; start += pageSize) {
      pages.push(records.slice(start, start + pageSize));
    }
    const cursors = pages.map(() => `/services/data/v60.0/query/cursor-${(nextCursorId += 1)}`);
    for (let idx = 1; idx < pages.length; idx += 1) {
      const hasMore = idx < pages.length - 1;
      const nextUrl = options.repeatNextRecordsUrl ? cursors[idx] : cursors[idx + 1];
      cursorPages.set(cursors[idx], {
        records: pages[idx],
        done: !hasMore,
        ...(hasMore ? { nextRecordsUrl: nextUrl } : {}),
      });
    }
    return {
      records: pages[0],
      done: false,
      ...(options.omitNextRecordsUrl ? {} : { nextRecordsUrl: cursors[1] }),
    };
  };

  const handleGroupQuery = (soql: string): QueryPage | undefined => {
    if (soql.includes('FROM GroupMember')) {
      if (options.groupMemberError) throw options.groupMemberError;
      const records = extractQuoted(soql).flatMap((groupId) =>
        (options.groupMembers?.[groupId] ?? []).map((memberId) => ({ GroupId: groupId, UserOrGroupId: memberId }))
      );
      return paginate(records, options.groupMemberPageSize);
    }
    if (soql.includes(`DeveloperName = '${WARDEN_READ_WRITE_GROUP}'`)) {
      if (options.groupError) throw options.groupError;
      if (options.readWriteGroup === null) return { records: [] };
      const group = options.readWriteGroup ?? { Id: '00G000000000001AAA', DoesIncludeBosses: false };
      return {
        records: [
          {
            Id: group.Id,
            DeveloperName: WARDEN_READ_WRITE_GROUP,
            DoesIncludeBosses: group.DoesIncludeBosses ?? false,
          },
        ],
      };
    }
    if (soql.includes('FROM Group WHERE Id IN')) {
      if (options.nestedGroupError) throw options.nestedGroupError;
      return {
        records: extractQuoted(soql).flatMap((id) => (options.groupsById?.[id] ? [options.groupsById[id]] : [])),
      };
    }
    return undefined;
  };

  const handleUserOrRoleQuery = (soql: string): QueryPage | undefined => {
    if (soql.includes('FROM User WHERE Id =')) {
      if (options.userError) throw options.userError;
      return { records: options.user === null ? [] : [options.user ?? { UserType: 'Standard' }] };
    }
    if (soql.includes('FROM UserRole WHERE Id =')) {
      if (options.roleError) throw options.roleError;
      const id = extractQuoted(soql)[0];
      if (!id || options.missingRoleIds?.includes(id)) return { records: [] };
      return { records: [{ Id: id, ParentRoleId: options.roleParents?.[id] }] };
    }
    return undefined;
  };

  const queryHandler: QueryHandler = async (soql: string) => {
    if (soql.includes('FROM PermissionSetAssignment')) {
      if (options.modifyAllError) throw options.modifyAllError;
      return { records: options.modifyAllData ? [{ Id: '0Pa000000000001AAA' }] : [] };
    }
    const groupResult = handleGroupQuery(soql);
    if (groupResult) return groupResult;
    const userOrRoleResult = handleUserOrRoleQuery(soql);
    if (userOrRoleResult) return userOrRoleResult;
    throw new Error(`Unexpected query: ${soql}`);
  };

  const query = sinon.stub().callsFake(queryHandler);
  const queryMore = options.noQueryMore
    ? undefined
    : sinon.stub().callsFake(async (url: string) => {
        if (options.queryMoreError) throw options.queryMoreError;
        const page = cursorPages.get(url);
        if (!page) throw new Error(`Unknown queryMore cursor: ${url}`);
        return page;
      });
  const identity = options.noIdentity
    ? undefined
    : sinon.stub().callsFake(async () => {
        if (options.identityError) throw options.identityError;
        return options.userId === null ? {} : { user_id: options.userId ?? '005000000000001AAA' };
      });

  return {
    connection: {
      ...(options.noTooling ? {} : { tooling: { query: toolingQuery } }),
      query,
      ...(queryMore ? { queryMore } : {}),
      ...(identity ? { identity } : {}),
    },
    toolingQuery,
    query,
    queryMore,
    identity,
  };
};

describe('Private sharing preflight', () => {
  afterEach(() => {
    sinon.restore();
    process.exitCode = undefined;
  });

  it('skips enforcement for older Public ReadWrite base packages', async () => {
    const mock = mockConnection({ sharingModel: 'ReadWrite' });
    const result = await checkWriteAccessPreflight(mock.connection as never);

    expect(result.status).to.equal('not-applicable');
    expect(result.sharingModel).to.equal('ReadWrite');
    expect(result.reason).to.equal('non-private-sharing');
    expect(mock.query.notCalled).to.equal(true);
  });

  it('returns not-applicable when wdn_Persona__c is not installed', async () => {
    const mock = mockConnection({ sharingModel: null });
    const result = await checkWriteAccessPreflight(mock.connection as never);

    expect(result.status).to.equal('not-applicable');
    expect(result.reason).to.equal('package-not-installed');
    expect(mock.query.notCalled).to.equal(true);
  });

  it('accepts direct wdn_ReadWrite membership (including 15-vs-18-char id matching)', async () => {
    const mock = mockConnection({
      userId: '005000000000001AAA',
      groupMembers: { '00G000000000001AAA': ['005000000000001'] },
    });
    const result = await checkWriteAccessPreflight(mock.connection as never);

    expect(result.status).to.equal('ok');
    expect(result.membership).to.equal('direct');
    expect(result.reason).to.equal('direct-member');
  });

  it('accepts effective membership via nested Regular public groups', async () => {
    const mock = mockConnection({
      userId: '005000000000001AAA',
      groupMembers: {
        '00G000000000001AAA': ['00G000000000002AAA'],
        '00G000000000002AAA': ['005000000000001AAA'],
      },
      groupsById: {
        '00G000000000002AAA': { Id: '00G000000000002AAA', Type: 'Regular', DoesIncludeBosses: false },
      },
    });
    const result = await checkWriteAccessPreflight(mock.connection as never);

    expect(result.status).to.equal('ok');
    expect(result.membership).to.equal('effective');
  });

  it('accepts effective membership via Role and RoleAndSubordinates groups', async () => {
    const roleMock = mockConnection({
      userId: '005000000000001AAA',
      groupMembers: { '00G000000000001AAA': ['00G000000000003AAA'] },
      groupsById: { '00G000000000003AAA': { Id: '00G000000000003AAA', Type: 'Role', RelatedId: '00E000000000001AAA' } },
      user: { UserRoleId: '00E000000000001AAA', UserType: 'Standard' },
    });
    expect((await checkWriteAccessPreflight(roleMock.connection as never)).status).to.equal('ok');

    const subMock = mockConnection({
      userId: '005000000000001AAA',
      groupMembers: { '00G000000000001AAA': ['00G000000000004AAA'] },
      groupsById: {
        '00G000000000004AAA': {
          Id: '00G000000000004AAA',
          Type: 'RoleAndSubordinatesInternal',
          RelatedId: '00E000000000001AAA',
        },
      },
      user: { UserRoleId: '00E000000000003AAA', UserType: 'Standard' },
      roleParents: {
        '00E000000000003AAA': '00E000000000002AAA',
        '00E000000000002AAA': '00E000000000001AAA',
      },
    });
    const subResult = await checkWriteAccessPreflight(subMock.connection as never);
    expect(subResult.status).to.equal('ok');
    expect(subResult.membership).to.equal('effective');
  });

  it('does not count RoleAndSubordinatesInternal membership for non-Standard users', async () => {
    const mock = mockConnection({
      userId: '005000000000001AAA',
      groupMembers: { '00G000000000001AAA': ['00G000000000004AAA'] },
      groupsById: {
        '00G000000000004AAA': {
          Id: '00G000000000004AAA',
          Type: 'RoleAndSubordinatesInternal',
          RelatedId: '00E000000000001AAA',
        },
      },
      user: { UserRoleId: '00E000000000001AAA', UserType: 'PowerPartner' },
    });
    const result = await checkWriteAccessPreflight(mock.connection as never);

    expect(result.status).to.equal('missing-membership');
  });

  it('terminates on cyclic nested public groups', async () => {
    const mock = mockConnection({
      groupMembers: {
        '00G000000000001AAA': ['00G000000000002AAA'],
        '00G000000000002AAA': ['00G000000000001AAA'],
      },
      groupsById: {
        '00G000000000002AAA': { Id: '00G000000000002AAA', Type: 'Regular', DoesIncludeBosses: false },
      },
    });
    const result = await checkWriteAccessPreflight(mock.connection as never);

    expect(result.status).to.equal('missing-membership');
    expect(result.hint).to.include('wdn_ReadWrite');
  });

  it('passes for administrators with Modify All Data bypass', async () => {
    const mock = mockConnection({ modifyAllData: true });
    const result = await checkWriteAccessPreflight(mock.connection as never);

    expect(result.status).to.equal('ok');
    expect(result.hasModifyAllData).to.equal(true);
    expect(result.reason).to.equal('modify-all-data');
  });

  it('reports missing-membership with an actionable hint for Private base non-members', async () => {
    const mock = mockConnection({ groupMembers: { '00G000000000001AAA': ['005000000000099AAA'] } });
    const result = await checkWriteAccessPreflight(mock.connection as never);

    expect(result.status).to.equal('missing-membership');
    expect(result.membership).to.equal('none');
    expect(result.hint).to.include('wdn_ReadWrite');
    expect(result.hint).to.include('persona');
    expect(result.hint).to.include('record ownership');
  });

  it('reports missing-group when wdn_ReadWrite does not exist on a Private base', async () => {
    const mock = mockConnection({ readWriteGroup: null });
    const result = await checkWriteAccessPreflight(mock.connection as never);

    expect(result.status).to.equal('missing-group');
    expect(result.hint).to.include('wdn_ReadWrite');
    expect(result.hint).to.include('record ownership');
  });

  it('distinguishes unavailable checks from negative membership results', async () => {
    const toolingFail = await checkWriteAccessPreflight(
      mockConnection({ toolingError: new Error('Tooling disabled') }).connection as never
    );
    expect(toolingFail.status).to.equal('unavailable');
    expect(toolingFail.reason).to.equal('sharing-model-unavailable');
    expect(toolingFail.hint).to.equal(undefined);

    const noIdentity = await checkWriteAccessPreflight(mockConnection({ noIdentity: true }).connection as never);
    expect(noIdentity.status).to.equal('unavailable');
    expect(noIdentity.reason).to.equal('identity-unavailable');

    const memberFail = await checkWriteAccessPreflight(
      mockConnection({ groupMemberError: new Error('INSUFFICIENT_ACCESS') }).connection as never
    );
    expect(memberFail.status).to.equal('unavailable');
    expect(memberFail.reason).to.equal('membership-unavailable');

    const bypassFailNonMember = await checkWriteAccessPreflight(
      mockConnection({ modifyAllError: new Error('PermissionSetAssignment denied') }).connection as never
    );
    expect(bypassFailNonMember.status).to.equal('unavailable');
    expect(bypassFailNonMember.reason).to.equal('bypass-check-unavailable');

    const bypassFailDirectMember = await checkWriteAccessPreflight(
      mockConnection({
        modifyAllError: new Error('PermissionSetAssignment denied'),
        groupMembers: { '00G000000000001AAA': ['005000000000001AAA'] },
      }).connection as never
    );
    expect(bypassFailDirectMember.status).to.equal('ok');
    expect(bypassFailDirectMember.membership).to.equal('direct');

    const unsupportedGroup = await checkWriteAccessPreflight(
      mockConnection({
        groupMembers: { '00G000000000001AAA': ['00G000000000005AAA'] },
        groupsById: { '00G000000000005AAA': { Id: '00G000000000005AAA', Type: 'Territory' } },
      }).connection as never
    );
    expect(unsupportedGroup.status).to.equal('unavailable');
    expect(unsupportedGroup.reason).to.equal('effective-membership-unavailable');

    const bossesIncluded = await checkWriteAccessPreflight(
      mockConnection({ readWriteGroup: { Id: '00G000000000001AAA', DoesIncludeBosses: true } }).connection as never
    );
    expect(bossesIncluded.status).to.equal('unavailable');
    expect(bossesIncluded.reason).to.equal('effective-membership-unavailable');
  });

  it('follows GroupMember queryMore cursors for direct and nested members on subsequent pages', async () => {
    const directMock = mockConnection({
      userId: '005000000000001AAA',
      groupMembers: {
        '00G000000000001AAA': ['005000000000010AAA', '005000000000011AAA', '005000000000001AAA'],
      },
      groupMemberPageSize: 1,
    });
    const directResult = await checkWriteAccessPreflight(directMock.connection as never);
    expect(directResult.status).to.equal('ok');
    expect(directResult.membership).to.equal('direct');
    expect(directMock.queryMore?.callCount).to.equal(2);

    const nestedMock = mockConnection({
      userId: '005000000000001AAA',
      groupMembers: {
        '00G000000000001AAA': ['005000000000010AAA', '00G000000000002AAA'],
        '00G000000000002AAA': ['005000000000011AAA', '005000000000001AAA'],
      },
      groupsById: {
        '00G000000000002AAA': { Id: '00G000000000002AAA', Type: 'Regular', DoesIncludeBosses: false },
      },
      groupMemberPageSize: 1,
    });
    const nestedResult = await checkWriteAccessPreflight(nestedMock.connection as never);
    expect(nestedResult.status).to.equal('ok');
    expect(nestedResult.membership).to.equal('effective');
    expect(nestedMock.queryMore?.callCount).to.equal(2);
  });

  it('returns unavailable when GroupMember pagination cannot be completed', async () => {
    const queryMoreFail = await checkWriteAccessPreflight(
      mockConnection({
        groupMembers: { '00G000000000001AAA': ['005000000000010AAA', '005000000000011AAA'] },
        groupMemberPageSize: 1,
        queryMoreError: new Error('Cursor expired'),
      }).connection as never
    );
    expect(queryMoreFail.status).to.equal('unavailable');
    expect(queryMoreFail.reason).to.equal('membership-unavailable');
    expect(queryMoreFail.message).to.include('Cursor expired');

    const noQueryMore = await checkWriteAccessPreflight(
      mockConnection({
        groupMembers: { '00G000000000001AAA': ['005000000000010AAA', '005000000000011AAA'] },
        groupMemberPageSize: 1,
        noQueryMore: true,
      }).connection as never
    );
    expect(noQueryMore.status).to.equal('unavailable');
    expect(noQueryMore.reason).to.equal('membership-unavailable');

    const missingCursor = await checkWriteAccessPreflight(
      mockConnection({
        groupMembers: { '00G000000000001AAA': ['005000000000010AAA', '005000000000011AAA'] },
        groupMemberPageSize: 1,
        omitNextRecordsUrl: true,
      }).connection as never
    );
    expect(missingCursor.status).to.equal('unavailable');
    expect(missingCursor.reason).to.equal('membership-unavailable');
  });

  it('returns unavailable when nested Group metadata is missing unless another positive path matches', async () => {
    const missingGroup = await checkWriteAccessPreflight(
      mockConnection({
        groupMembers: { '00G000000000001AAA': ['00G000000000099AAA'] },
        groupsById: {},
      }).connection as never
    );
    expect(missingGroup.status).to.equal('unavailable');
    expect(missingGroup.reason).to.equal('effective-membership-unavailable');
    expect(missingGroup.message).to.include('00G000000000099AAA');

    const missingPlusValid = await checkWriteAccessPreflight(
      mockConnection({
        userId: '005000000000001AAA',
        groupMembers: {
          '00G000000000001AAA': ['00G000000000099AAA', '00G000000000002AAA'],
          '00G000000000002AAA': ['005000000000001AAA'],
        },
        groupsById: {
          '00G000000000002AAA': { Id: '00G000000000002AAA', Type: 'Regular', DoesIncludeBosses: false },
        },
      }).connection as never
    );
    expect(missingPlusValid.status).to.equal('ok');
    expect(missingPlusValid.membership).to.equal('effective');
  });

  it('returns unavailable when a UserRole row is absent during hierarchy traversal', async () => {
    const missingStartRole = await checkWriteAccessPreflight(
      mockConnection({
        userId: '005000000000001AAA',
        groupMembers: { '00G000000000001AAA': ['00G000000000004AAA'] },
        groupsById: {
          '00G000000000004AAA': {
            Id: '00G000000000004AAA',
            Type: 'RoleAndSubordinates',
            RelatedId: '00E000000000001AAA',
          },
        },
        user: { UserRoleId: '00E000000000003AAA', UserType: 'Standard' },
        missingRoleIds: ['00E000000000003AAA'],
      }).connection as never
    );
    expect(missingStartRole.status).to.equal('unavailable');
    expect(missingStartRole.reason).to.equal('effective-membership-unavailable');
    expect(missingStartRole.message).to.include('00E000000000003AAA');

    const missingParentRole = await checkWriteAccessPreflight(
      mockConnection({
        userId: '005000000000001AAA',
        groupMembers: { '00G000000000001AAA': ['00G000000000004AAA'] },
        groupsById: {
          '00G000000000004AAA': {
            Id: '00G000000000004AAA',
            Type: 'RoleAndSubordinates',
            RelatedId: '00E000000000001AAA',
          },
        },
        user: { UserRoleId: '00E000000000003AAA', UserType: 'Standard' },
        roleParents: { '00E000000000003AAA': '00E000000000002AAA' },
        missingRoleIds: ['00E000000000002AAA'],
      }).connection as never
    );
    expect(missingParentRole.status).to.equal('unavailable');
    expect(missingParentRole.reason).to.equal('effective-membership-unavailable');
    expect(missingParentRole.message).to.include('00E000000000002AAA');

    const topOfHierarchy = await checkWriteAccessPreflight(
      mockConnection({
        userId: '005000000000001AAA',
        groupMembers: { '00G000000000001AAA': ['00G000000000004AAA'] },
        groupsById: {
          '00G000000000004AAA': {
            Id: '00G000000000004AAA',
            Type: 'RoleAndSubordinates',
            RelatedId: '00E000000000001AAA',
          },
        },
        user: { UserRoleId: '00E000000000003AAA', UserType: 'Standard' },
        roleParents: { '00E000000000003AAA': undefined },
      }).connection as never
    );
    expect(topOfHierarchy.status).to.equal('missing-membership');

    const matchBelowMissingAncestor = await checkWriteAccessPreflight(
      mockConnection({
        userId: '005000000000001AAA',
        groupMembers: { '00G000000000001AAA': ['00G000000000004AAA', '00G000000000005AAA'] },
        groupsById: {
          '00G000000000004AAA': {
            Id: '00G000000000004AAA',
            Type: 'RoleAndSubordinates',
            RelatedId: '00E000000000001AAA',
          },
          '00G000000000005AAA': {
            Id: '00G000000000005AAA',
            Type: 'RoleAndSubordinatesInternal',
            RelatedId: '00E000000000002AAA',
          },
        },
        user: { UserRoleId: '00E000000000003AAA', UserType: 'Standard' },
        roleParents: { '00E000000000003AAA': '00E000000000002AAA' },
        missingRoleIds: ['00E000000000002AAA'],
      }).connection as never
    );
    expect(matchBelowMissingAncestor.status).to.equal('ok');
    expect(matchBelowMissingAncestor.membership).to.equal('effective');
  });

  it('caches preflight results per created check', async () => {
    const mock = mockConnection({ groupMembers: {} });
    const check = createWriteAccessPreflight(mock.connection as never);
    const [first, second] = await Promise.all([check(), check()]);
    const third = await check();

    expect(first).to.equal(second);
    expect(second).to.equal(third);
    expect(mock.toolingQuery.callCount).to.equal(1);
  });

  it('matches only relevant sharing errors and persona wdn_Api_Name__c duplicates', async () => {
    const insufficient = { statusCode: 'INSUFFICIENT_ACCESS_OR_READONLY', message: 'insufficient access rights' };
    const crossRef = { errorCode: 'INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY', message: 'bad parent ref' };
    const personaDupByMsg = {
      statusCode: 'DUPLICATE_VALUE',
      message: 'duplicate value found: wdn_Api_Name__c duplicates value on record with id: a01',
    };
    const personaDupByField = {
      statusCode: 'DUPLICATE_VALUE',
      message: 'duplicate value found',
      fields: ['wdn_Api_Name__c'],
    };
    const otherDup = { statusCode: 'DUPLICATE_VALUE', message: 'duplicate value on wdn_Component_Key__c' };

    expect(
      isSharingRelatedError(insufficient, { objectName: 'wdn_Reconciliation_Run__c', operation: 'update' })
    ).to.equal(true);
    expect(isSharingRelatedError(crossRef, { objectName: 'wdn_Reconciliation_Item__c', operation: 'create' })).to.equal(
      true
    );
    expect(isSharingRelatedError(insufficient, { objectName: 'Account', operation: 'update' })).to.equal(false);
    expect(
      isSharingRelatedError(personaDupByMsg, {
        objectName: 'wdn_Persona__c',
        operation: 'upsert',
        externalIdField: 'wdn_Api_Name__c',
      })
    ).to.equal(true);
    expect(
      isSharingRelatedError(personaDupByField, {
        objectName: 'wdn_Persona__c',
        operation: 'upsert',
        externalIdField: 'wdn_Api_Name__c',
      })
    ).to.equal(true);
    expect(
      isSharingRelatedError(otherDup, {
        objectName: 'wdn_Persona__c',
        operation: 'upsert',
        externalIdField: 'wdn_Api_Name__c',
      })
    ).to.equal(false);
    expect(
      isSharingRelatedError(personaDupByMsg, {
        objectName: 'wdn_Persona__c',
        operation: 'create',
      })
    ).to.equal(false);
    expect(
      isSharingRelatedError(otherDup, {
        objectName: 'wdn_Persona_Component__c',
        operation: 'create',
      })
    ).to.equal(false);

    const check = sinon
      .stub()
      .resolves({ status: 'missing-membership', reason: 'missing-membership', message: 'x', hint: 'HINT' });
    expect(
      await sharingHintForErrors([otherDup], { objectName: 'wdn_Persona_Component__c', operation: 'create' }, check)
    ).to.equal(undefined);
    expect(check.notCalled).to.equal(true);

    expect(
      await sharingHintForErrors(
        [insufficient],
        { objectName: 'wdn_Reconciliation_Run__c', operation: 'update' },
        check
      )
    ).to.equal('HINT');
    expect(check.calledOnce).to.equal(true);
  });

  describe('sf warden doctor command', () => {
    const createCommand = (connection: unknown, json = false): { command: Doctor; logs: string[] } => {
      const logs: string[] = [];
      const command = new Doctor(json ? ['--target-org', 'my-org', '--json'] : ['--target-org', 'my-org'], {} as never);
      sinon.stub(command as unknown as Record<string, unknown>, 'parse').resolves({
        flags: { 'target-org': { getConnection: () => connection }, 'api-version': undefined },
      });
      sinon.stub(command, 'log').callsFake((message?: string) => {
        if (message !== undefined) logs.push(message);
      });
      return { command, logs };
    };

    it('prints an error and sets exitCode 1 when membership is missing', async () => {
      const mock = mockConnection({ groupMembers: {} });
      const { command, logs } = createCommand(mock.connection);

      const result = await command.run();

      expect(result.status).to.equal('missing-membership');
      expect(process.exitCode).to.equal(1);
      expect(logs[0]).to.include('[ERROR]');
      expect(logs[1]).to.include('wdn_ReadWrite');
    });

    it('leaves exitCode unset for ok, not-applicable, and unavailable results', async () => {
      for (const options of [
        { modifyAllData: true },
        { sharingModel: 'ReadWrite' },
        { toolingError: new Error('unavailable') },
      ]) {
        sinon.restore();
        process.exitCode = undefined;
        const mock = mockConnection(options);
        const { command } = createCommand(mock.connection, true);
        // eslint-disable-next-line no-await-in-loop
        const result = await command.run();
        expect(result.status).to.be.oneOf(['ok', 'not-applicable', 'unavailable']);
        expect(process.exitCode).to.equal(undefined);
      }
    });
  });
});
