import type { Connection } from '@salesforce/core';
import { soqlLiteral } from './sobjectBatch.js';

export const WARDEN_READ_WRITE_GROUP = 'wdn_ReadWrite';
export const WARDEN_SHARING_CHECK_OBJECT = 'wdn_Persona__c';
const PERSONA_API_NAME_FIELD_NAME = 'wdn_Api_Name__c';
const PRIVATE_SHARING_MODEL = 'Private';
const MAX_GROUP_DEPTH = 10;
const MAX_ROLE_DEPTH = 25;
const ID_BATCH_SIZE = 200;

export const WARDEN_OBJECTS: ReadonlySet<string> = new Set([
  'wdn_Persona__c',
  'wdn_Persona_Component__c',
  'wdn_Persona_Assignment__c',
  'wdn_Provisioned_Grant__c',
  'wdn_Reconciliation_Run__c',
  'wdn_Reconciliation_Item__c',
]);

const SHARING_ACCESS_ERROR_CODES = new Set([
  'INSUFFICIENT_ACCESS_OR_READONLY',
  'INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY',
]);
const DUPLICATE_VALUE_CODE = 'DUPLICATE_VALUE';

export type WriteAccessPreflightStatus =
  | 'ok'
  | 'not-applicable'
  | 'missing-membership'
  | 'missing-group'
  | 'unavailable';

export type WriteAccessPreflightResult = {
  status: WriteAccessPreflightStatus;
  sharingModel?: string;
  userId?: string;
  groupId?: string;
  membership?: 'direct' | 'effective' | 'none';
  hasModifyAllData?: boolean;
  reason: string;
  message: string;
  hint?: string;
};

export type WriteAccessPreflightCheck = () => Promise<WriteAccessPreflightResult>;

export type WriteErrorContext = {
  objectName: string;
  operation: 'create' | 'update' | 'delete' | 'upsert';
  externalIdField?: string;
};

type QueryResult = {
  records?: Array<Record<string, unknown>>;
  done?: boolean;
  nextRecordsUrl?: string;
};

const MISSING_MEMBERSHIP_HINT =
  'Your user is not a member of the Warden Read/Write public group (wdn_ReadWrite), which is required for cross-owner writes when Warden objects use Private sharing. Assign the appropriate Warden persona (for example, warden_operator or warden_publisher) or ask an administrator to add your user to wdn_ReadWrite and inspect record ownership (only records owned by wdn_ReadWrite members are shared).';

const MISSING_GROUP_HINT =
  'The Warden Read/Write public group (wdn_ReadWrite) was not found in the target org. With Private sharing, cross-owner Warden writes require the wdn_ReadWrite group and sharing rules. Ask an administrator to verify the warden-base installation, unpackaged sharing rules, persona assignment, and record ownership.';

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const sameSalesforceId = (left: string, right: string): boolean => left.slice(0, 15) === right.slice(0, 15);

const idKey = (id: string): string => id.slice(0, 15);

const asString = (record: Record<string, unknown>, field: string): string | undefined =>
  typeof record[field] === 'string' ? record[field] : undefined;

const chunkIds = (ids: readonly string[]): string[][] => {
  const batches: string[][] = [];
  for (let start = 0; start < ids.length; start += ID_BATCH_SIZE) {
    batches.push(ids.slice(start, start + ID_BATCH_SIZE));
  }
  return batches;
};

const queryRecords = async (connection: Connection, soql: string): Promise<Array<Record<string, unknown>>> => {
  const records: Array<Record<string, unknown>> = [];
  let page = (await connection.query(soql)) as QueryResult;
  const queryMoreFn = (connection as unknown as { queryMore?: (url: string) => Promise<QueryResult> }).queryMore;
  const seenCursors = new Set<string>();

  for (;;) {
    if (Array.isArray(page.records)) {
      records.push(...page.records);
    }
    if (page.done !== false && !page.nextRecordsUrl) {
      return records;
    }
    if (!page.nextRecordsUrl) {
      throw new Error('SOQL query returned done=false without a nextRecordsUrl cursor.');
    }
    if (seenCursors.has(page.nextRecordsUrl)) {
      throw new Error('SOQL query returned a repeated nextRecordsUrl cursor.');
    }
    if (typeof queryMoreFn !== 'function') {
      throw new Error('SOQL query returned additional pages, but connection.queryMore is unavailable.');
    }
    seenCursors.add(page.nextRecordsUrl);
    // eslint-disable-next-line no-await-in-loop
    page = await queryMoreFn.call(connection, page.nextRecordsUrl);
  }
};

const queryByIds = async (
  connection: Connection,
  ids: readonly string[],
  buildSoql: (idList: string) => string
): Promise<Array<Record<string, unknown>>> => {
  const records: Array<Record<string, unknown>> = [];
  for (const batch of chunkIds(ids)) {
    // eslint-disable-next-line no-await-in-loop
    records.push(...(await queryRecords(connection, buildSoql(batch.map(soqlLiteral).join(',')))));
  }
  return records;
};

type MembershipResolution =
  | { state: 'direct' }
  | { state: 'effective' }
  | { state: 'none' }
  | { state: 'unavailable'; reason: string; detail: string };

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
  onOrganization: () => void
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
      unresolvedDetail ??= `Unsupported nested group type "${type}" inside ${WARDEN_READ_WRITE_GROUP}.`;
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

const resolveGroupMembership = async (
  connection: Connection,
  rootGroupId: string,
  rootDoesIncludeBosses: boolean,
  userId: string
): Promise<MembershipResolution> => {
  const visitedGroups = new Set<string>([idKey(rootGroupId)]);
  let currentLevelGroupIds = [rootGroupId];
  let depth = 0;

  const directRoleKeys = new Set<string>();
  const roleAndSubKeys = new Set<string>();
  const roleAndSubInternalKeys = new Set<string>();
  let hasOrganizationMember = false;
  let unresolvedDetail: string | undefined = rootDoesIncludeBosses
    ? 'wdn_ReadWrite includes bosses via role hierarchy; effective non-membership cannot be confirmed.'
    : undefined;

  while (currentLevelGroupIds.length > 0) {
    let members: Array<Record<string, unknown>>;
    try {
      // eslint-disable-next-line no-await-in-loop
      members = await queryByIds(
        connection,
        currentLevelGroupIds,
        (idList) => `SELECT GroupId, UserOrGroupId FROM GroupMember WHERE GroupId IN (${idList})`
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
      nestedGroups = await queryByIds(
        connection,
        collected.nestedGroupIds,
        (idList) => `SELECT Id, Type, RelatedId, DoesIncludeBosses FROM Group WHERE Id IN (${idList})`
      );
    } catch (error) {
      unresolvedDetail ??= errorMessage(error);
      break;
    }

    const returnedGroupKeys = new Set(
      nestedGroups.map((group) => asString(group, 'Id')).filter((id): id is string => Boolean(id)).map(idKey)
    );
    const missingGroupIds = collected.nestedGroupIds.filter((id) => !returnedGroupKeys.has(idKey(id)));
    if (missingGroupIds.length > 0) {
      const preview = missingGroupIds.slice(0, 5).join(', ');
      const suffix = missingGroupIds.length > 5 ? ', ...' : '';
      unresolvedDetail ??= `Nested group metadata was not returned for: ${preview}${suffix}.`;
    }

    const classified = classifyNestedGroups(
      nestedGroups,
      directRoleKeys,
      roleAndSubKeys,
      roleAndSubInternalKeys,
      () => {
        hasOrganizationMember = true;
      }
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

const checkSharingModel = async (connection: Connection): Promise<{ sharingModel?: string; unavailable?: string }> => {
  const toolingQuery = (connection as unknown as { tooling?: { query?: (soql: string) => Promise<QueryResult> } })
    .tooling?.query;
  if (typeof toolingQuery !== 'function') {
    return { unavailable: 'Tooling API query is unavailable on this connection.' };
  }
  try {
    const result = await toolingQuery.call(
      connection.tooling,
      `SELECT QualifiedApiName, InternalSharingModel FROM EntityDefinition WHERE QualifiedApiName = ${soqlLiteral(
        WARDEN_SHARING_CHECK_OBJECT
      )}`
    );
    const record = result.records?.[0];
    return { sharingModel: record ? asString(record, 'InternalSharingModel') : undefined };
  } catch (error) {
    return { unavailable: errorMessage(error) };
  }
};

const checkModifyAllData = async (
  connection: Connection,
  userId: string
): Promise<{ hasModifyAllData?: boolean; unavailable?: string }> => {
  try {
    const records = await queryRecords(
      connection,
      `SELECT Id FROM PermissionSetAssignment WHERE AssigneeId = ${soqlLiteral(
        userId
      )} AND PermissionSet.PermissionsModifyAllData = true LIMIT 1`
    );
    return { hasModifyAllData: records.length > 0 };
  } catch (error) {
    return { unavailable: errorMessage(error) };
  }
};

const resolveConnectedUserId = async (connection: Connection): Promise<{ userId?: string; message?: string }> => {
  const identityFn = (connection as unknown as { identity?: () => Promise<{ user_id?: unknown }> }).identity;
  if (typeof identityFn !== 'function') {
    return { message: 'Could not determine the connected user id to check wdn_ReadWrite membership.' };
  }
  try {
    const identity = await identityFn.call(connection);
    const userId = typeof identity?.user_id === 'string' && identity.user_id.length > 0 ? identity.user_id : undefined;
    return userId ? { userId } : { message: 'Connected user identity did not include a user_id.' };
  } catch (error) {
    return { message: `Could not determine the connected user id: ${errorMessage(error)}` };
  }
};

const queryReadWriteGroup = async (
  connection: Connection
): Promise<{ groupId?: string; doesIncludeBosses?: boolean; unavailable?: string }> => {
  try {
    const groups = await queryRecords(
      connection,
      `SELECT Id, DeveloperName, DoesIncludeBosses FROM Group WHERE DeveloperName = ${soqlLiteral(
        WARDEN_READ_WRITE_GROUP
      )} AND Type = 'Regular' LIMIT 1`
    );
    const groupRecord = groups[0];
    return {
      groupId: groupRecord ? asString(groupRecord, 'Id') : undefined,
      doesIncludeBosses: groupRecord?.DoesIncludeBosses === true,
    };
  } catch (error) {
    return { unavailable: errorMessage(error) };
  }
};

const formatPreflightOutcome = (
  sharingModel: string,
  userId: string,
  groupId: string,
  membership: MembershipResolution,
  bypass: { hasModifyAllData?: boolean; unavailable?: string }
): WriteAccessPreflightResult => {
  if (membership.state === 'direct' || membership.state === 'effective') {
    return {
      status: 'ok',
      sharingModel,
      userId,
      groupId,
      membership: membership.state,
      ...(bypass.hasModifyAllData === false ? { hasModifyAllData: false } : {}),
      reason: membership.state === 'direct' ? 'direct-member' : 'effective-member',
      message: `Connected user is a ${membership.state} member of ${WARDEN_READ_WRITE_GROUP}.`,
    };
  }
  if (membership.state === 'unavailable') {
    return {
      status: 'unavailable',
      sharingModel,
      userId,
      groupId,
      ...(bypass.hasModifyAllData === false ? { hasModifyAllData: false } : {}),
      reason: membership.reason,
      message: `Could not confirm ${WARDEN_READ_WRITE_GROUP} membership: ${membership.detail}`,
    };
  }
  if (bypass.unavailable !== undefined) {
    return {
      status: 'unavailable',
      sharingModel,
      userId,
      groupId,
      membership: 'none',
      reason: 'bypass-check-unavailable',
      message: `Connected user is not a member of ${WARDEN_READ_WRITE_GROUP}, and organization-wide access (Modify All Data) could not be checked: ${bypass.unavailable}`,
    };
  }
  return {
    status: 'missing-membership',
    sharingModel,
    userId,
    groupId,
    hasModifyAllData: false,
    membership: 'none',
    reason: 'missing-membership',
    message: `Connected user is not a member of ${WARDEN_READ_WRITE_GROUP} and does not have Modify All Data while ${WARDEN_SHARING_CHECK_OBJECT} uses Private sharing.`,
    hint: MISSING_MEMBERSHIP_HINT,
  };
};

export const checkWriteAccessPreflight = async (connection: Connection): Promise<WriteAccessPreflightResult> => {
  const sharing = await checkSharingModel(connection);
  if (sharing.unavailable !== undefined) {
    return {
      status: 'unavailable',
      reason: 'sharing-model-unavailable',
      message: `Could not check the sharing model for ${WARDEN_SHARING_CHECK_OBJECT}: ${sharing.unavailable}`,
    };
  }
  if (!sharing.sharingModel) {
    return {
      status: 'not-applicable',
      reason: 'package-not-installed',
      message: `Warden base object ${WARDEN_SHARING_CHECK_OBJECT} was not found; Private sharing preflight is not applicable.`,
    };
  }
  if (sharing.sharingModel !== PRIVATE_SHARING_MODEL) {
    return {
      status: 'not-applicable',
      sharingModel: sharing.sharingModel,
      reason: 'non-private-sharing',
      message: `${WARDEN_SHARING_CHECK_OBJECT} uses ${sharing.sharingModel} sharing; ${WARDEN_READ_WRITE_GROUP} membership is not required.`,
    };
  }

  const identity = await resolveConnectedUserId(connection);
  if (!identity.userId) {
    return {
      status: 'unavailable',
      sharingModel: sharing.sharingModel,
      reason: 'identity-unavailable',
      message: identity.message ?? 'Could not determine the connected user id.',
    };
  }
  const { userId } = identity;

  const bypass = await checkModifyAllData(connection, userId);
  if (bypass.hasModifyAllData === true) {
    return {
      status: 'ok',
      sharingModel: sharing.sharingModel,
      userId,
      hasModifyAllData: true,
      reason: 'modify-all-data',
      message:
        'Connected user has Modify All Data (organization-wide access bypasses Private sharing for Warden writes).',
    };
  }

  const group = await queryReadWriteGroup(connection);
  if (group.unavailable !== undefined) {
    return {
      status: 'unavailable',
      sharingModel: sharing.sharingModel,
      userId,
      ...(bypass.hasModifyAllData === false ? { hasModifyAllData: false } : {}),
      reason: 'group-query-unavailable',
      message: `Could not query the ${WARDEN_READ_WRITE_GROUP} public group: ${group.unavailable}`,
    };
  }
  if (!group.groupId) {
    if (bypass.unavailable !== undefined) {
      return {
        status: 'unavailable',
        sharingModel: sharing.sharingModel,
        userId,
        reason: 'bypass-check-unavailable',
        message: `The ${WARDEN_READ_WRITE_GROUP} group was not found and organization-wide access could not be checked: ${bypass.unavailable}`,
      };
    }
    return {
      status: 'missing-group',
      sharingModel: sharing.sharingModel,
      userId,
      hasModifyAllData: false,
      membership: 'none',
      reason: 'missing-group',
      message: `The ${WARDEN_READ_WRITE_GROUP} public group was not found while ${WARDEN_SHARING_CHECK_OBJECT} uses Private sharing.`,
      hint: MISSING_GROUP_HINT,
    };
  }

  const membership = await resolveGroupMembership(connection, group.groupId, group.doesIncludeBosses === true, userId);
  return formatPreflightOutcome(sharing.sharingModel, userId, group.groupId, membership, bypass);
};

export const createWriteAccessPreflight = (connection: Connection): WriteAccessPreflightCheck => {
  let pending: Promise<WriteAccessPreflightResult> | undefined;
  return () => (pending ??= checkWriteAccessPreflight(connection));
};

const extractErrorCode = (entry: Record<string, unknown>): string | undefined => {
  if (typeof entry.statusCode === 'string') return entry.statusCode;
  if (typeof entry.errorCode === 'string') return entry.errorCode;
  return undefined;
};

const referencesPersonaApiName = (entry: Record<string, unknown>): boolean => {
  const target = PERSONA_API_NAME_FIELD_NAME.toLowerCase();
  if (
    Array.isArray(entry.fields) &&
    entry.fields.some((field) => typeof field === 'string' && field.toLowerCase() === target)
  ) {
    return true;
  }
  return typeof entry.message === 'string' && entry.message.toLowerCase().includes(target);
};

export const isSharingRelatedError = (entry: unknown, context: WriteErrorContext): boolean => {
  if (!WARDEN_OBJECTS.has(context.objectName)) return false;
  if (!entry || typeof entry !== 'object') return false;
  const record = entry as Record<string, unknown>;
  const code = extractErrorCode(record);
  if (!code) return false;
  if (SHARING_ACCESS_ERROR_CODES.has(code)) return true;
  if (
    code === DUPLICATE_VALUE_CODE &&
    context.objectName === WARDEN_SHARING_CHECK_OBJECT &&
    context.operation === 'upsert' &&
    context.externalIdField === PERSONA_API_NAME_FIELD_NAME
  ) {
    return referencesPersonaApiName(record);
  }
  return false;
};

export const sharingHintForErrors = async (
  errors: readonly unknown[],
  context: WriteErrorContext,
  checkWriteAccess: WriteAccessPreflightCheck
): Promise<string | undefined> => {
  if (!errors.some((entry) => isSharingRelatedError(entry, context))) return undefined;
  const preflight = await checkWriteAccess();
  return preflight.status === 'missing-membership' || preflight.status === 'missing-group' ? preflight.hint : undefined;
};
