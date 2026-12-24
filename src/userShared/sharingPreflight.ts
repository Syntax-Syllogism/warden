import type { Connection } from '@salesforce/core';
import { CLI_CONTRACT_USAGE } from './orgContract.js';
import { PERSONA_API_NAME_FIELD, PERSONA_OBJECT } from './orgObjects.js';
import { resolveGroupMembership, WARDEN_READ_WRITE_GROUP, type MembershipResolution } from './sharingMembership.js';
import { queryRecords, soqlLiteral, type QueryResult } from './sobjectBatch.js';

export { WARDEN_READ_WRITE_GROUP } from './sharingMembership.js';

export const WARDEN_SHARING_CHECK_OBJECT = PERSONA_OBJECT;
const PRIVATE_SHARING_MODEL = 'Private';

/** Derived from CLI_CONTRACT_USAGE so object coverage cannot drift from the contract pin. */
export const WARDEN_OBJECTS: ReadonlySet<string> = new Set(Object.keys(CLI_CONTRACT_USAGE));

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

const MISSING_MEMBERSHIP_HINT =
  'Your user is not a member of the Warden Read/Write public group (wdn_ReadWrite), which is required for cross-owner writes when Warden objects use Private sharing. Assign the appropriate Warden persona (for example, warden_operator or warden_publisher) or ask an administrator to add your user to wdn_ReadWrite and inspect record ownership (only records owned by wdn_ReadWrite members are shared).';

const MISSING_GROUP_HINT =
  'The Warden Read/Write public group (wdn_ReadWrite) was not found in the target org. With Private sharing, cross-owner Warden writes require the wdn_ReadWrite group and sharing rules. Ask an administrator to verify the warden-base installation, unpackaged sharing rules, persona assignment, and record ownership.';

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const asString = (record: Record<string, unknown>, field: string): string | undefined =>
  typeof record[field] === 'string' ? record[field] : undefined;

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
  const target = PERSONA_API_NAME_FIELD.toLowerCase();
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
    context.externalIdField === PERSONA_API_NAME_FIELD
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
