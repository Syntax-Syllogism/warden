/* eslint-disable camelcase */
import type { Connection } from '@salesforce/core';
import { describeObjectFields, WARDEN_LEDGER_OBJECT } from './orgWrites.js';
import { GRANT_TYPE } from './orgPicklists.js';
import {
  asArray,
  queryRecords,
  queryRecordsInBatches,
  saveCollectionBatches,
  soqlLiteral,
  type JsonRecord,
} from './sobjectBatch.js';

export const TARGET_API_NAME_FIELD = 'wdn_Target_Api_Name__c';
export const LEDGER_MAINTENANCE_PERMISSION = 'wdn_Ledger_Maintenance';

export type LedgerBackfillFailure = {
  id: string;
  targetId: string;
  error: string;
};

export type LedgerBackfillUnmatched = {
  id: string;
  type: string;
  targetId: string;
};

export type LedgerBackfillResult = {
  dryRun: boolean;
  scanned: number;
  matched: number;
  updated: number;
  unmatched: LedgerBackfillUnmatched[];
  failed: LedgerBackfillFailure[];
};

const formatError = (error: unknown): string => {
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message);
  return String(error);
};

const resolveCurrentUserId = async (connection: Connection): Promise<string | undefined> => {
  const identityFn = (connection as unknown as { identity?: () => Promise<{ user_id?: unknown }> }).identity;
  if (typeof identityFn === 'function') {
    const info = await identityFn.call(connection);
    if (typeof info?.user_id === 'string' && info.user_id.length > 0) return info.user_id;
  }
  const username = connection.getUsername?.();
  if (typeof username === 'string' && username.length > 0) {
    const rows = await queryRecords(
      connection,
      `SELECT Id FROM User WHERE Username = ${soqlLiteral(username)} LIMIT 1`
    );
    const id = rows[0]?.Id;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return undefined;
};

export const hasLedgerMaintenancePermission = async (connection: Connection): Promise<boolean> => {
  const userId = await resolveCurrentUserId(connection);
  if (!userId) {
    throw new Error(
      `Could not determine the running user to verify ${LEDGER_MAINTENANCE_PERMISSION}. Grant ${LEDGER_MAINTENANCE_PERMISSION} and retry.`
    );
  }
  const customPerms = await queryRecords(
    connection,
    `SELECT Id FROM CustomPermission WHERE DeveloperName = ${soqlLiteral(LEDGER_MAINTENANCE_PERMISSION)}`
  );
  const permIds = customPerms.flatMap((row) => (typeof row.Id === 'string' ? [row.Id] : []));
  if (permIds.length === 0) return false;

  const accessRows = await queryRecordsInBatches(
    connection,
    permIds,
    (batch) =>
      `SELECT ParentId FROM SetupEntityAccess WHERE SetupEntityType = 'CustomPermission' AND SetupEntityId IN (${batch
        .map(soqlLiteral)
        .join(',')})`
  );
  const parentIds = [...new Set(accessRows.flatMap((row) => (typeof row.ParentId === 'string' ? [row.ParentId] : [])))];
  if (parentIds.length === 0) return false;

  const assignments = await queryRecordsInBatches(
    connection,
    parentIds,
    (batch) =>
      `SELECT Id FROM PermissionSetAssignment WHERE AssigneeId = ${soqlLiteral(userId)} AND PermissionSetId IN (${batch
        .map(soqlLiteral)
        .join(',')}) LIMIT 1`
  );
  return assignments.length > 0;
};

const queryApiNameMap = async (
  connection: Connection,
  objectName: string,
  fieldName: 'Name' | 'DeveloperName',
  ids: readonly string[]
): Promise<Map<string, string>> => {
  const uniqueIds = [...new Set(ids.filter((id) => id.length > 0))];
  const map = new Map<string, string>();
  if (uniqueIds.length === 0) return map;
  const rows = await queryRecordsInBatches(
    connection,
    uniqueIds,
    (batch) => `SELECT Id, ${fieldName} FROM ${objectName} WHERE Id IN (${batch.map(soqlLiteral).join(',')})`
  );
  for (const row of rows) {
    const id = row.Id;
    const value = row[fieldName];
    if (typeof id === 'string' && typeof value === 'string' && value.length > 0) {
      map.set(id, value);
    }
  }
  return map;
};

type LedgerTargetRow = {
  id: string;
  type: string;
  targetId: string;
};

const readMissingRows = async (connection: Connection): Promise<LedgerTargetRow[]> => {
  const records = await queryRecords(
    connection,
    `SELECT Id, wdn_Type__c, wdn_Target_Id__c FROM ${WARDEN_LEDGER_OBJECT} WHERE ${TARGET_API_NAME_FIELD} = NULL`
  );
  return records.flatMap((row: JsonRecord) => {
    const id = row.Id;
    const type = row.wdn_Type__c;
    const targetId = row.wdn_Target_Id__c;
    if (typeof id !== 'string' || typeof type !== 'string' || typeof targetId !== 'string') return [];
    return [{ id, type, targetId }];
  });
};

export const backfillLedgerTargetApiNames = async (
  connection: Connection,
  options: { dryRun?: boolean } = {}
): Promise<LedgerBackfillResult> => {
  const dryRun = Boolean(options.dryRun);
  const fields = await describeObjectFields(connection, WARDEN_LEDGER_OBJECT);
  if (!fields) {
    throw new Error(
      `The target org does not have ${WARDEN_LEDGER_OBJECT}. Install warden-base 0.5.0 or newer before running ledger backfill.`
    );
  }
  if (!fields.has(TARGET_API_NAME_FIELD)) {
    throw new Error(
      `${WARDEN_LEDGER_OBJECT}.${TARGET_API_NAME_FIELD} is not present in the target org. Upgrade warden-base to 0.5.0 or newer before running ledger backfill.`
    );
  }

  const permitted = await hasLedgerMaintenancePermission(connection);
  if (!permitted) {
    throw new Error(
      `Backfilling ${TARGET_API_NAME_FIELD} requires the ${LEDGER_MAINTENANCE_PERMISSION} permission set (otherwise the ledger guard blocks updates). Assign ${LEDGER_MAINTENANCE_PERMISSION} to the connected user and retry.`
    );
  }

  const missingRows = await readMissingRows(connection);
  const psIds: string[] = [];
  const psgIds: string[] = [];
  const groupIds: string[] = [];
  for (const row of missingRows) {
    if (row.type === GRANT_TYPE.PermissionSet) psIds.push(row.targetId);
    else if (row.type === GRANT_TYPE.PermissionSetGroup) psgIds.push(row.targetId);
    else if (row.type === GRANT_TYPE.PublicGroup || row.type === GRANT_TYPE.Queue) groupIds.push(row.targetId);
  }

  const [psMap, psgMap, groupMap] = await Promise.all([
    queryApiNameMap(connection, 'PermissionSet', 'Name', psIds),
    queryApiNameMap(connection, 'PermissionSetGroup', 'DeveloperName', psgIds),
    queryApiNameMap(connection, 'Group', 'DeveloperName', groupIds),
  ]);

  const updates: Array<{ Id: string; wdn_Target_Api_Name__c: string; targetId: string }> = [];
  const unmatched: LedgerBackfillUnmatched[] = [];
  for (const row of missingRows) {
    const apiName =
      row.type === GRANT_TYPE.PermissionSet
        ? psMap.get(row.targetId)
        : row.type === GRANT_TYPE.PermissionSetGroup
        ? psgMap.get(row.targetId)
        : row.type === GRANT_TYPE.PublicGroup || row.type === GRANT_TYPE.Queue
        ? groupMap.get(row.targetId)
        : undefined;
    if (apiName) {
      updates.push({ Id: row.id, wdn_Target_Api_Name__c: apiName, targetId: row.targetId });
    } else {
      unmatched.push(row);
    }
  }

  if (dryRun || updates.length === 0) {
    return {
      dryRun,
      scanned: missingRows.length,
      matched: updates.length,
      updated: 0,
      unmatched,
      failed: [],
    };
  }

  const failed: LedgerBackfillFailure[] = [];
  let updated = 0;
  await saveCollectionBatches(
    updates,
    async (batch) => {
      const payload = batch.map(({ Id, wdn_Target_Api_Name__c }) => ({ Id, wdn_Target_Api_Name__c }));
      const results = asArray(await connection.sobject(WARDEN_LEDGER_OBJECT).update(payload));
      for (const [index, result] of results.entries()) {
        if (result.success) {
          updated += 1;
        } else {
          const entry = batch[index];
          const error = (result.errors ?? []).map(formatError).join('; ') || 'Update failed.';
          failed.push({ id: entry.Id, targetId: entry.targetId, error });
        }
      }
      return results;
    },
    { label: 'ledger backfill', failureMode: 'throw' }
  );

  return {
    dryRun: false,
    scanned: missingRows.length,
    matched: updates.length,
    updated,
    unmatched,
    failed,
  };
};
