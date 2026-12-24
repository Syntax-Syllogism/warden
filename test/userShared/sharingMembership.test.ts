import { expect } from 'chai';
import sinon from 'sinon';
import { resolveGroupMembership, WARDEN_READ_WRITE_GROUP } from '../../src/userShared/sharingMembership.js';

type QueryPage = { records: Array<Record<string, unknown>>; done?: boolean; nextRecordsUrl?: string };

const mockMembershipConnection = (options: {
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
  const extractQuoted = (soql: string): string[] => [...soql.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  const cursorPages = new Map<string, QueryPage>();
  let nextCursorId = 0;

  const paginate = (records: Array<Record<string, unknown>>, pageSize?: number): QueryPage => {
    if (!pageSize || records.length <= pageSize) return { records, done: true };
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

  const query = sinon.stub().callsFake(async (soql: string): Promise<QueryPage> => {
    if (soql.includes('FROM GroupMember')) {
      if (options.groupMemberError) throw options.groupMemberError;
      const records = extractQuoted(soql).flatMap((groupId) =>
        (options.groupMembers?.[groupId] ?? []).map((memberId) => ({ GroupId: groupId, UserOrGroupId: memberId }))
      );
      return paginate(records, options.groupMemberPageSize);
    }
    if (soql.includes('FROM Group WHERE Id IN')) {
      if (options.nestedGroupError) throw options.nestedGroupError;
      return {
        records: extractQuoted(soql).flatMap((id) => (options.groupsById?.[id] ? [options.groupsById[id]] : [])),
      };
    }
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
    throw new Error(`Unexpected query: ${soql}`);
  });

  const queryMore = options.noQueryMore
    ? undefined
    : sinon.stub().callsFake(async (url: string) => {
        if (options.queryMoreError) throw options.queryMoreError;
        const page = cursorPages.get(url);
        if (!page) throw new Error(`Unknown queryMore cursor: ${url}`);
        return page;
      });

  return { connection: { query, ...(queryMore ? { queryMore } : {}) }, query, queryMore };
};

describe('sharing group membership resolver', () => {
  afterEach(() => sinon.restore());

  it('matches direct membership using 15-vs-18-char Salesforce ids', async () => {
    const mock = mockMembershipConnection({
      groupMembers: { '00G000000000001AAA': ['005000000000001'] },
    });
    const result = await resolveGroupMembership(
      mock.connection as never,
      '00G000000000001AAA',
      false,
      '005000000000001AAA'
    );
    expect(result).to.deep.equal({ state: 'direct' });
  });

  it('resolves nested Regular groups and Organization membership', async () => {
    const nested = mockMembershipConnection({
      groupMembers: {
        '00G000000000001AAA': ['00G000000000002AAA'],
        '00G000000000002AAA': ['005000000000001AAA'],
      },
      groupsById: { '00G000000000002AAA': { Id: '00G000000000002AAA', Type: 'Regular', DoesIncludeBosses: false } },
    });
    expect(
      await resolveGroupMembership(nested.connection as never, '00G000000000001AAA', false, '005000000000001AAA')
    ).to.deep.equal({ state: 'effective' });

    const org = mockMembershipConnection({
      groupMembers: { '00G000000000001AAA': ['00G000000000009AAA'] },
      groupsById: { '00G000000000009AAA': { Id: '00G000000000009AAA', Type: 'Organization' } },
      user: { UserType: 'Standard' },
    });
    expect(
      await resolveGroupMembership(org.connection as never, '00G000000000001AAA', false, '005000000000001AAA')
    ).to.deep.equal({ state: 'effective' });

    const externalOrg = mockMembershipConnection({
      groupMembers: { '00G000000000001AAA': ['00G000000000009AAA'] },
      groupsById: { '00G000000000009AAA': { Id: '00G000000000009AAA', Type: 'Organization' } },
      user: { UserType: 'PowerPartner' },
    });
    expect(
      await resolveGroupMembership(externalOrg.connection as never, '00G000000000001AAA', false, '005000000000001AAA')
    ).to.deep.equal({ state: 'none' });
  });

  it('resolves Role and RoleAndSubordinatesInternal membership and terminates on cycles', async () => {
    const role = mockMembershipConnection({
      groupMembers: { '00G000000000001AAA': ['00G000000000003AAA'] },
      groupsById: { '00G000000000003AAA': { Id: '00G000000000003AAA', Type: 'Role', RelatedId: '00E000000000001AAA' } },
      user: { UserRoleId: '00E000000000001AAA', UserType: 'Standard' },
    });
    expect(
      await resolveGroupMembership(role.connection as never, '00G000000000001AAA', false, '005000000000001AAA')
    ).to.deep.equal({ state: 'effective' });

    const cyclic = mockMembershipConnection({
      groupMembers: {
        '00G000000000001AAA': ['00G000000000002AAA'],
        '00G000000000002AAA': ['00G000000000001AAA'],
      },
      groupsById: { '00G000000000002AAA': { Id: '00G000000000002AAA', Type: 'Regular', DoesIncludeBosses: false } },
    });
    expect(
      await resolveGroupMembership(cyclic.connection as never, '00G000000000001AAA', false, '005000000000001AAA')
    ).to.deep.equal({ state: 'none' });
  });

  it('follows paginated GroupMember queries and reports incomplete pagination as unavailable', async () => {
    const paged = mockMembershipConnection({
      groupMembers: {
        '00G000000000001AAA': ['005000000000010AAA', '005000000000001AAA'],
      },
      groupMemberPageSize: 1,
    });
    const pagedResult = await resolveGroupMembership(
      paged.connection as never,
      '00G000000000001AAA',
      false,
      '005000000000001AAA'
    );
    expect(pagedResult).to.deep.equal({ state: 'direct' });
    expect(paged.queryMore?.callCount).to.equal(1);

    const repeated = mockMembershipConnection({
      groupMembers: {
        '00G000000000001AAA': ['005000000000010AAA', '005000000000011AAA', '005000000000012AAA'],
      },
      groupMemberPageSize: 1,
      repeatNextRecordsUrl: true,
    });
    const repeatedResult = await resolveGroupMembership(
      repeated.connection as never,
      '00G000000000001AAA',
      false,
      '005000000000001AAA'
    );
    expect(repeatedResult.state).to.equal('unavailable');
    if (repeatedResult.state === 'unavailable') {
      expect(repeatedResult.detail).to.include('repeated nextRecordsUrl cursor');
    }
  });

  it('reports unsupported group types and root DoesIncludeBosses as unavailable', async () => {
    const unsupported = mockMembershipConnection({
      groupMembers: { '00G000000000001AAA': ['00G000000000005AAA'] },
      groupsById: { '00G000000000005AAA': { Id: '00G000000000005AAA', Type: 'Territory' } },
    });
    const unsupportedResult = await resolveGroupMembership(
      unsupported.connection as never,
      '00G000000000001AAA',
      false,
      '005000000000001AAA'
    );
    expect(unsupportedResult.state).to.equal('unavailable');
    if (unsupportedResult.state === 'unavailable') {
      expect(unsupportedResult.detail).to.include(WARDEN_READ_WRITE_GROUP);
    }

    const bosses = mockMembershipConnection({});
    const bossesResult = await resolveGroupMembership(
      bosses.connection as never,
      '00G000000000001AAA',
      true,
      '005000000000001AAA'
    );
    expect(bossesResult.state).to.equal('unavailable');
  });
});
