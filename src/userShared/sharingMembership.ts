import type { Connection } from '@salesforce/core';
import { queryRecords, queryRecordsInBatches, soqlLiteral } from './sobjectBatch.js';

export const WARDEN_READ_WRITE_GROUP = 'wdn_ReadWrite';
const MAX_GROUP_DEPTH = 10;
const MAX_ROLE_DEPTH = 25;

export type MembershipResolution =
  | { state: 'direct' }
  | { state: 'effective' }
  | { state: 'none' }
  | { state: 'unavailable'; reason: string; detail: string };

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const sameSalesforceId = (left: string, right: string): boolean => left.slice(0, 15) === right.slice(0, 15);

const idKey = (id: string): string => id.slice(0, 15);

const asString = (record: Record<string, unknown>, field: string): string | undefined =>
  typeof record[field] === 'string' ? record[field] : undefined;

const resolveUserInfo = async (
  connection: Connection,
  userId: string
): Promise<{ userRoleId?: string; userType?: string } | { unavailable: string }> => {
  try {
    const records = await queryRecords(
      connection,
      `SELECT UserRoleId, UserType FROM User WHERE Id = ${soqlLiteral(userId)} LIMIT 1`
    );
    const record = records[0];
    if (!record) return { unavailable: 'Connected user record was not returned.' };
    return {
      userRoleId: asString(record, 'UserRoleId'),
      userType: asString(record, 'UserType'),
    };
  } catch (error) {
    return { unavailable: errorMessage(error) };
  }
};

const isDescendantRole = async (
  connection: Connection,
  userRoleId: string,
  targetRoleKeys: ReadonlySet<string>
): Promise<boolean | { unavailable: string }> => {
  const visited = new Set<string>();
  let current: string | undefined = userRoleId;
  let depth = 0;

  while (current) {
    const currentKey = idKey(current);
    if (targetRoleKeys.has(currentKey)) return true;
    if (visited.has(currentKey)) return false;
    if (depth >= MAX_ROLE_DEPTH) {
      return { unavailable: `Role hierarchy check exceeded max depth (${MAX_ROLE_DEPTH}).` };
    }
    visited.add(currentKey);
    depth += 1;
    try {
      // eslint-disable-next-line no-await-in-loop
      const records = await queryRecords(
        connection,
        `SELECT Id, ParentRoleId FROM UserRole WHERE Id = ${soqlLiteral(current)} LIMIT 1`
      );
      if (!records[0]) {
        return { unavailable: `UserRole metadata was not returned for role ${current}.` };
      }
      current = asString(records[0], 'ParentRoleId');
    } catch (error) {
      return { unavailable: errorMessage(error) };
    }
  }
  return false;
};

const resolveRoleAndOrgMembership = async (
  connection: Connection,
  userId: string,
  directRoleKeys: ReadonlySet<string>,
  roleAndSubKeys: ReadonlySet<string>,
  roleAndSubInternalKeys: ReadonlySet<string>,
  hasOrganizationMember: boolean
): Promise<MembershipResolution | undefined> => {
  if (
    !hasOrganizationMember &&
    directRoleKeys.size === 0 &&
    roleAndSubKeys.size === 0 &&
    roleAndSubInternalKeys.size === 0
  ) {
    return undefined;
  }

  const userInfo = await resolveUserInfo(connection, userId);
  if ('unavailable' in userInfo) {
    return { state: 'unavailable', reason: 'effective-membership-unavailable', detail: userInfo.unavailable };
  }

  const isStandard = userInfo.userType === 'Standard';
  if (hasOrganizationMember && isStandard) return { state: 'effective' };

  if (userInfo.userRoleId) {
    const userRoleKey = idKey(userInfo.userRoleId);
    if (directRoleKeys.has(userRoleKey)) return { state: 'effective' };
    const effectiveRoleAndSubTargets = new Set<string>([
      ...roleAndSubKeys,
      ...(isStandard ? roleAndSubInternalKeys : []),
    ]);
    if (effectiveRoleAndSubTargets.size > 0) {
      const matched = await isDescendantRole(connection, userInfo.userRoleId, effectiveRoleAndSubTargets);
      if (typeof matched === 'object') {
        return { state: 'unavailable', reason: 'effective-membership-unavailable', detail: matched.unavailable };
      }
      if (matched) return { state: 'effective' };
    }
  }

  return undefined;
};

type NestedGroupClassification = {
  nextLevel: string[];
  unresolvedDetail?: string;
};

const classifyNestedGroups = (
  nestedGroups: Array<Record<string, unknown>>,
  directRoleKeys: Set<string>,
  roleAndSubKeys: Set<string>,
  roleAndSubInternalKeys: Set<string>,
  onOrganization: () => void,
  rootGroupName: string
): NestedGroupClassification => {
  const nextLevel: string[] = [];
  let unresolvedDetail: string | undefined;
  for (const group of nestedGroups) {
    const groupId = asString(group, 'Id');
    const type = asString(group, 'Type');
    const relatedId = asString(group, 'RelatedId');
    if (!groupId || !type) {
      unresolvedDetail ??= 'Nested group metadata was incomplete.';
      continue;
    }
    if (type === 'Regular') {
      if (group.DoesIncludeBosses === true) {
        unresolvedDetail ??= 'A nested public group includes bosses via role hierarchy.';
      }
      nextLevel.push(groupId);
    } else if (type === 'Role' && relatedId) {
      directRoleKeys.add(idKey(relatedId));
    } else if (type === 'RoleAndSubordinates' && relatedId) {
      roleAndSubKeys.add(idKey(relatedId));
    } else if (type === 'RoleAndSubordinatesInternal' && relatedId) {
      roleAndSubInternalKeys.add(idKey(relatedId));
    } else if (type === 'Organization') {
      onOrganization();
    } else {
      unresolvedDetail ??= `Unsupported nested group type "${type}" inside ${rootGroupName}.`;
    }
  }
  return { nextLevel, unresolvedDetail };
};

const collectNextLevelGroups = (
  members: Array<Record<string, unknown>>,
  userId: string,
  visitedGroups: Set<string>
): { matched: boolean; nestedGroupIds: string[] } => {
  const nestedGroupIds: string[] = [];
  for (const member of members) {
    const memberId = asString(member, 'UserOrGroupId');
    if (!memberId) continue;
    if (sameSalesforceId(memberId, userId)) return { matched: true, nestedGroupIds: [] };
    if (memberId.startsWith('00G') && !visitedGroups.has(idKey(memberId))) {
      visitedGroups.add(idKey(memberId));
      nestedGroupIds.push(memberId);
    }
  }
  return { matched: false, nestedGroupIds };
};

const missingGroupDetail = (
  requestedIds: readonly string[],
  nestedGroups: Array<Record<string, unknown>>
): string | undefined => {
  const returnedGroupKeys = new Set(
    nestedGroups
      .map((group) => asString(group, 'Id'))
      .filter((id): id is string => Boolean(id))
      .map(idKey)
  );
  const missingGroupIds = requestedIds.filter((id) => !returnedGroupKeys.has(idKey(id)));
  if (missingGroupIds.length === 0) return undefined;
  const preview = missingGroupIds.slice(0, 5).join(', ');
  const suffix = missingGroupIds.length > 5 ? ', ...' : '';
  return `Nested group metadata was not returned for: ${preview}${suffix}.`;
};

export const resolveGroupMembership = async (
  connection: Connection,
  rootGroupId: string,
  rootDoesIncludeBosses: boolean,
  userId: string,
  rootGroupName = WARDEN_READ_WRITE_GROUP
): Promise<MembershipResolution> => {
  const visitedGroups = new Set<string>([idKey(rootGroupId)]);
  let currentLevelGroupIds = [rootGroupId];
  let depth = 0;

  const directRoleKeys = new Set<string>();
  const roleAndSubKeys = new Set<string>();
  const roleAndSubInternalKeys = new Set<string>();
  let hasOrganizationMember = false;
  let unresolvedDetail: string | undefined = rootDoesIncludeBosses
    ? `${rootGroupName} includes bosses via role hierarchy; effective non-membership cannot be confirmed.`
    : undefined;

  while (currentLevelGroupIds.length > 0) {
    let members: Array<Record<string, unknown>>;
    try {
      // eslint-disable-next-line no-await-in-loop
      members = await queryRecordsInBatches(
        connection,
        currentLevelGroupIds,
        (batch) => `SELECT GroupId, UserOrGroupId FROM GroupMember WHERE GroupId IN (${batch.map(soqlLiteral).join(',')})`
      );
    } catch (error) {
      return { state: 'unavailable', reason: 'membership-unavailable', detail: errorMessage(error) };
    }

    const collected = collectNextLevelGroups(members, userId, visitedGroups);
    if (collected.matched) return { state: depth === 0 ? 'direct' : 'effective' };
    if (collected.nestedGroupIds.length === 0) break;
    if (depth >= MAX_GROUP_DEPTH) {
      unresolvedDetail ??= `Nested group membership check exceeded max depth (${MAX_GROUP_DEPTH}).`;
      break;
    }

    let nestedGroups: Array<Record<string, unknown>>;
    try {
      // eslint-disable-next-line no-await-in-loop
      nestedGroups = await queryRecordsInBatches(
        connection,
        collected.nestedGroupIds,
        (batch) =>
          `SELECT Id, Type, RelatedId, DoesIncludeBosses FROM Group WHERE Id IN (${batch.map(soqlLiteral).join(',')})`
      );
    } catch (error) {
      unresolvedDetail ??= errorMessage(error);
      break;
    }

    unresolvedDetail ??= missingGroupDetail(collected.nestedGroupIds, nestedGroups);

    const classified = classifyNestedGroups(
      nestedGroups,
      directRoleKeys,
      roleAndSubKeys,
      roleAndSubInternalKeys,
      () => {
        hasOrganizationMember = true;
      },
      rootGroupName
    );
    unresolvedDetail ??= classified.unresolvedDetail;
    currentLevelGroupIds = classified.nextLevel;
    depth += 1;
  }

  const roleOrOrg = await resolveRoleAndOrgMembership(
    connection,
    userId,
    directRoleKeys,
    roleAndSubKeys,
    roleAndSubInternalKeys,
    hasOrganizationMember
  );
  if (roleOrOrg?.state === 'effective' || roleOrOrg?.state === 'unavailable') return roleOrOrg;

  if (unresolvedDetail) {
    return { state: 'unavailable', reason: 'effective-membership-unavailable', detail: unresolvedDetail };
  }
  return { state: 'none' };
};
