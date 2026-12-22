/* eslint-disable camelcase */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Connection } from '@salesforce/core';
import type { ProvisionResult } from '@syntax-syllogism/warden-core';
import { GRANT_TYPE, GRANT_TYPES, ITEM_CATEGORY, ITEM_STATUS } from './orgPicklists.js';
import type { PersonaDocument } from './personas.js';
import {
  createWriteAccessPreflight,
  isSharingRelatedError,
  sharingHintForErrors,
  type WriteAccessPreflightCheck,
  type WriteErrorContext,
} from './sharingPreflight.js';
import { asArray, bestEffortOrgWrite, saveBatches, saveCollectionBatches, soqlLiteral } from './sobjectBatch.js';
import type { JsonRecord, SaveBatchFailure, SaveResult } from './sobjectBatch.js';

export { bestEffortOrgWrite } from './sobjectBatch.js';

export const WARDEN_LEDGER_OBJECT = 'wdn_Provisioned_Grant__c';
export const WARDEN_RUN_OBJECT = 'wdn_Reconciliation_Run__c';
export const WARDEN_ITEM_OBJECT = 'wdn_Reconciliation_Item__c';
export const WARDEN_SOURCE_SYSTEM = 'warden-cli';
const ITEM_DETAIL_MAX_LENGTH = 32_768;

export type ConnectedPackage = {
  ledgerAvailable: boolean;
  runAvailable: boolean;
};

export type LedgerProvenance = {
  id: string;
  userId: string;
  persona?: string;
  targetId: string;
};

export type GrantType = (typeof GRANT_TYPES)[number];
type GroupGrantType = typeof GRANT_TYPE.PublicGroup | typeof GRANT_TYPE.Queue;

export type CapturedGrant = {
  userId: string;
  type: GrantType;
  targetId: string;
};

export type Provenance = {
  sourceSystem: string;
  cliVersion?: string;
  invokingUser?: string;
  ciJob?: string;
  definitionPath?: string;
  definitionSha?: string;
};

export type LedgerRow = {
  wdn_User__c: string;
  wdn_Persona__c?: string;
  wdn_Type__c: GrantType;
  wdn_Target_Id__c: string;
  wdn_Target_Label__c: string;
  wdn_Granted_On__c: string;
  wdn_Granted_By_Run__c?: string;
};

export type ReconciliationItem = {
  wdn_Reconciliation_Run__c: string;
  wdn_User_Key__c: string;
  wdn_User_Id__c: string;
  wdn_Category__c: (typeof ITEM_CATEGORY)[keyof typeof ITEM_CATEGORY];
  wdn_Action__c: string;
  wdn_Status__c: (typeof ITEM_STATUS)[keyof typeof ITEM_STATUS];
  wdn_Detail__c: string;
  wdn_Error__c: string;
};

type QueryResult = { records?: Array<Record<string, unknown>> };

export type CaptureState = {
  grants: CapturedGrant[];
  labelsByTypeAndId: Map<string, Map<string, string>>;
  referenceIdsByType: Map<string, Map<string, string>>;
  groupTypesById: Map<string, GroupGrantType>;
  unknownGroupTypeIds: Set<string>;
};

export type SerializedCaptureState = {
  labelsByTypeAndId: Array<[string, Array<[string, string]>]>;
  referenceIdsByType: Array<[string, Array<[string, string]>]>;
  groupTypesById: Array<[string, GroupGrantType]>;
  unknownGroupTypeIds?: string[];
};

const packageVersion = (): string | undefined => {
  try {
    const packagePath = fileURLToPath(new URL('../../package.json', import.meta.url));
    const packageJson = JSON.parse(readFileSync(packagePath, 'utf8')) as { version?: unknown };
    return typeof packageJson.version === 'string' ? packageJson.version : undefined;
  } catch {
    return undefined;
  }
};

export const describeObject = async (connection: Connection, objectName: string): Promise<boolean> => {
  try {
    const description = (await connection.describe(objectName)) as { name?: unknown };
    return description.name === objectName;
  } catch {
    return false;
  }
};

/** Returns field names when the object is available, without assuming a package version. */
export const describeObjectFields = async (
  connection: Connection,
  objectName: string
): Promise<Set<string> | undefined> => {
  try {
    const description = (await connection.describe(objectName)) as {
      name?: unknown;
      fields?: Array<{ name?: unknown }>;
    };
    if (description.name !== objectName) return undefined;
    return new Set((description.fields ?? []).flatMap((field) => (typeof field.name === 'string' ? [field.name] : [])));
  } catch {
    return undefined;
  }
};

export const readLedgerProvenance = async (
  connection: Connection,
  userIds: string[],
  ledgerFields?: ReadonlySet<string>
): Promise<LedgerProvenance[]> => {
  if (userIds.length === 0) return [];
  const fields = ledgerFields ?? (await describeObjectFields(connection, WARDEN_LEDGER_OBJECT));
  const personaSelect = fields?.has('wdn_Persona__c') ? ', wdn_Persona__r.wdn_Api_Name__c' : '';
  const rows: LedgerProvenance[] = [];
  for (let start = 0; start < userIds.length; start += 200) {
    const ids = userIds
      .slice(start, start + 200)
      .map(soqlLiteral)
      .join(',');
    // eslint-disable-next-line no-await-in-loop
    const result = (await connection.query(
      `SELECT Id, wdn_User__c, wdn_Target_Id__c${personaSelect} FROM ${WARDEN_LEDGER_OBJECT} WHERE wdn_User__c IN (${ids}) AND wdn_Revoked_On__c = NULL`
    )) as QueryResult;
    for (const record of result.records ?? []) {
      const relationship = personaSelect ? (record.wdn_Persona__r as JsonRecord | undefined) : undefined;
      const id = record.Id;
      const userId = record.wdn_User__c;
      const targetId = record.wdn_Target_Id__c;
      const persona = relationship?.wdn_Api_Name__c;
      if (typeof id === 'string' && typeof userId === 'string' && typeof targetId === 'string') {
        rows.push({ id, userId, targetId, persona: typeof persona === 'string' ? persona : undefined });
      }
    }
  }
  return rows;
};

/** Detect only through describe; InstalledSubscriberPackage is intentionally not consulted. */
export const detectConnectedPackage = async (connection: Connection): Promise<ConnectedPackage> => {
  const [ledgerAvailable, runAvailable] = await Promise.all([
    describeObject(connection, WARDEN_LEDGER_OBJECT),
    describeObject(connection, WARDEN_RUN_OBJECT),
  ]);
  return { ledgerAvailable, runAvailable };
};

const mapFor = (maps: Map<string, Map<string, string>>, key: string): Map<string, string> => {
  let map = maps.get(key);
  if (!map) {
    map = new Map<string, string>();
    maps.set(key, map);
  }
  return map;
};

const rememberReference = (state: CaptureState, type: GrantType, record: JsonRecord): void => {
  const id = typeof record.Id === 'string' ? record.Id : undefined;
  if (!id) return;
  const label = typeof record.Name === 'string' ? record.Name : undefined;
  const developerName = typeof record.DeveloperName === 'string' ? record.DeveloperName : undefined;
  const references = mapFor(state.referenceIdsByType, type);
  if (label) references.set(label, id);
  if (developerName) references.set(developerName, id);
  if (label) mapFor(state.labelsByTypeAndId, type).set(id, label);
  if (type === GRANT_TYPE.PublicGroup || type === GRANT_TYPE.Queue) state.groupTypesById.set(id, type);
};

const rememberQueryRecords = (state: CaptureState, soql: string, result: QueryResult): void => {
  const objectMatch = /\bFROM\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(soql);
  const objectName = objectMatch?.[1];
  if (!objectName) return;
  const type =
    objectName === 'PermissionSet'
      ? GRANT_TYPE.PermissionSet
      : objectName === 'PermissionSetGroup'
      ? GRANT_TYPE.PermissionSetGroup
      : undefined;
  const groupTypeFromQuery = /\bType\s*=\s*'Queue'/i.test(soql)
    ? GRANT_TYPE.Queue
    : /\bType\s*=\s*'Regular'/i.test(soql)
    ? GRANT_TYPE.PublicGroup
    : undefined;
  for (const record of result.records ?? []) {
    if (objectName === 'Group') {
      const groupType =
        record.Type === 'Queue'
          ? GRANT_TYPE.Queue
          : record.Type === 'Regular'
          ? GRANT_TYPE.PublicGroup
          : groupTypeFromQuery;
      if (groupType) rememberReference(state, groupType, record);
    } else if (type) {
      rememberReference(state, type, record);
    }
  }
};

const captureSuccessfulAssignments = (
  state: CaptureState,
  objectName: string,
  records: unknown[],
  results: SaveResult[]
): void => {
  if (objectName !== 'PermissionSetAssignment' && objectName !== 'GroupMember') return;
  records.forEach((value, index) => {
    const record = value as JsonRecord;
    if (results[index]?.success !== true) return;
    const userId = objectName === 'PermissionSetAssignment' ? record.AssigneeId : record.UserOrGroupId;
    const targetId =
      objectName === 'PermissionSetAssignment' ? record.PermissionSetId ?? record.PermissionSetGroupId : record.GroupId;
    if (typeof userId !== 'string' || typeof targetId !== 'string') return;
    let type: GrantType;
    if (objectName === 'GroupMember') {
      const groupType = state.groupTypesById.get(targetId);
      if (!groupType) state.unknownGroupTypeIds.add(targetId);
      type = groupType ?? GRANT_TYPE.PublicGroup;
    } else {
      type = typeof record.PermissionSetGroupId === 'string' ? GRANT_TYPE.PermissionSetGroup : GRANT_TYPE.PermissionSet;
    }
    state.grants.push({ userId, type, targetId });
  });
};

const wrapSObject = (sobject: object, objectName: string, state: CaptureState): object => {
  const originalCreate = Reflect.get(sobject, 'create') as unknown as (
    ...args: unknown[]
  ) => Promise<SaveResult | SaveResult[]>;
  return new Proxy(sobject, {
    get(target, property, receiver): unknown {
      if (property !== 'create') return Reflect.get(target, property, receiver) as unknown;
      return async (...args: unknown[]): Promise<SaveResult | SaveResult[]> => {
        const records = asArray(args[0]);
        const result = await originalCreate.apply(sobject, args);
        captureSuccessfulAssignments(state, objectName, records, asArray(result));
        return result;
      };
    },
  });
};

export const serializeCaptureState = (state: CaptureState): SerializedCaptureState => ({
  labelsByTypeAndId: [...state.labelsByTypeAndId].map(([type, labels]) => [type, [...labels]]),
  referenceIdsByType: [...state.referenceIdsByType].map(([type, references]) => [type, [...references]]),
  groupTypesById: [...state.groupTypesById],
  unknownGroupTypeIds: [...state.unknownGroupTypeIds],
});

const captureStateFrom = (seed?: SerializedCaptureState): CaptureState => ({
  grants: [],
  labelsByTypeAndId: new Map(seed?.labelsByTypeAndId.map(([type, labels]) => [type, new Map(labels)])),
  referenceIdsByType: new Map(seed?.referenceIdsByType.map(([type, references]) => [type, new Map(references)])),
  groupTypesById: new Map(seed?.groupTypesById),
  unknownGroupTypeIds: new Set(seed?.unknownGroupTypeIds),
});

/** Observe core's batched assignment DML while leaving its connection contract unchanged. */
export const captureProvisioningWrites = (
  connection: Connection,
  seed?: SerializedCaptureState
): { connection: Connection; state: CaptureState } => {
  const state = captureStateFrom(seed);
  const originalSobject = connection.sobject.bind(connection);
  const originalQuery = connection.query.bind(connection);
  const wrapped = new Proxy(connection, {
    get(target, property, receiver): unknown {
      if (property === 'sobject') {
        return (objectName: string): object => wrapSObject(originalSobject(objectName), objectName, state);
      }
      if (property === 'query') {
        return async (...args: unknown[]): Promise<unknown> => {
          const result = (await originalQuery(...(args as Parameters<typeof originalQuery>))) as QueryResult;
          if (typeof args[0] === 'string') rememberQueryRecords(state, args[0], result);
          return result;
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
  return { connection: wrapped, state };
};

const refsForType = (persona: PersonaDocument['personas'][string], type: GrantType): string[] => {
  const key =
    type === GRANT_TYPE.PermissionSet
      ? 'permissionSets'
      : type === GRANT_TYPE.PermissionSetGroup
      ? 'permissionSetGroups'
      : type === GRANT_TYPE.PublicGroup
      ? 'publicGroups'
      : 'queues';
  const refs = persona[key];
  return Array.isArray(refs) ? refs.filter((ref): ref is string => typeof ref === 'string') : [];
};

const matchingPersonas = (
  userPersonas: string[],
  personas: PersonaDocument['personas'] | undefined,
  grant: CapturedGrant,
  referenceIdsByType: Map<string, Map<string, string>>
): string[] => {
  const referenceIds = referenceIdsByType.get(grant.type);
  return userPersonas.filter((personaName) => {
    const refs = refsForType(personas?.[personaName] ?? {}, grant.type);
    return refs.some((ref) => (referenceIds?.get(ref) ?? ref) === grant.targetId);
  });
};

export const buildLedgerRows = (options: {
  grants: CapturedGrant[];
  result?: ProvisionResult;
  personasDoc?: PersonaDocument;
  labelsByTypeAndId?: Map<string, Map<string, string>>;
  referenceIdsByType?: Map<string, Map<string, string>>;
  personaIdsByName?: Map<string, string>;
  runId?: string;
  grantedOn?: string;
}): LedgerRow[] => {
  const usersById = new Map(options.result?.users.filter((user) => user.id).map((user) => [user.id as string, user]));
  const rows: LedgerRow[] = [];
  for (const grant of options.grants) {
    const user = usersById.get(grant.userId);
    const personas = matchingPersonas(
      user?.personas ?? [],
      options.personasDoc?.personas,
      grant,
      options.referenceIdsByType ?? new Map<string, Map<string, string>>()
    );
    // Preserve a ledger row for an observed grant even when it cannot be tied to a persona.
    const contributingPersonas = personas.length > 0 ? personas : [undefined];
    const label = options.labelsByTypeAndId?.get(grant.type)?.get(grant.targetId) ?? grant.targetId;
    for (const persona of contributingPersonas) {
      rows.push({
        wdn_User__c: grant.userId,
        ...(persona && options.personaIdsByName?.get(persona)
          ? { wdn_Persona__c: options.personaIdsByName.get(persona) }
          : {}),
        wdn_Type__c: grant.type,
        wdn_Target_Id__c: grant.targetId,
        wdn_Target_Label__c: label,
        wdn_Granted_On__c: options.grantedOn ?? new Date().toISOString(),
        ...(options.runId ? { wdn_Granted_By_Run__c: options.runId } : {}),
      });
    }
  }
  return rows;
};

const actionCategory = (action: string): ReconciliationItem['wdn_Category__c'] => {
  if (action.includes('PermissionSetGroup')) return ITEM_CATEGORY.PermissionSetGroup;
  if (action.includes('PermissionSet')) return ITEM_CATEGORY.PermissionSet;
  if (action.includes('PublicGroup')) return ITEM_CATEGORY.PublicGroup;
  if (action.includes('Queue')) return ITEM_CATEGORY.Queue;
  return ITEM_CATEGORY.User;
};

const itemStatus = (status: ProvisionResult['users'][number]['status']): ReconciliationItem['wdn_Status__c'] => {
  if (status === 'planned') return ITEM_STATUS.Planned;
  if (status === 'failed') return ITEM_STATUS.Failed;
  return ITEM_STATUS.Applied;
};

/** The row expansion intentionally follows renderProvisionCsv's action/error behavior. */
export const buildReconciliationItems = (result: ProvisionResult, runId: string): ReconciliationItem[] => {
  const items: ReconciliationItem[] = [];
  for (const user of result.users) {
    const base = {
      wdn_Reconciliation_Run__c: runId,
      wdn_User_Key__c: user.key,
      wdn_User_Id__c: user.id ?? '',
      wdn_Status__c: itemStatus(user.status),
    } as const;
    for (const action of user.actions) {
      items.push({
        ...base,
        wdn_Category__c: actionCategory(action),
        wdn_Action__c: action,
        wdn_Detail__c: '',
        wdn_Error__c: '',
      });
    }
    for (const related of user.relatedRecords ?? []) {
      const detail = `${related.sobject} ${related.relationship} ${related.phase} ${related.action}`;
      items.push({
        ...base,
        wdn_Category__c: ITEM_CATEGORY.Related,
        wdn_Action__c: 'related',
        wdn_Detail__c: detail.slice(0, ITEM_DETAIL_MAX_LENGTH),
        wdn_Error__c: related.error ?? '',
      });
    }
    for (const error of user.errors) {
      items.push({
        ...base,
        wdn_Category__c: ITEM_CATEGORY.User,
        wdn_Action__c: '',
        wdn_Detail__c: '',
        wdn_Error__c: error,
      });
    }
    if (user.actions.length === 0 && (user.relatedRecords?.length ?? 0) === 0 && user.errors.length === 0) {
      items.push({
        ...base,
        wdn_Category__c: ITEM_CATEGORY.User,
        wdn_Action__c: '',
        wdn_Detail__c: '',
        wdn_Error__c: '',
      });
    }
  }
  return items;
};

export const buildProvenance = (
  options: {
    definitionPath?: string;
    env?: NodeJS.ProcessEnv;
    cliVersion?: string;
    invokingUser?: string;
    gitSha?: (path: string) => string | undefined;
  } = {}
): Provenance => {
  const env = options.env ?? process.env;
  const definitionPath = options.definitionPath ? resolve(options.definitionPath) : undefined;
  const defaultGitSha = (path: string): string | undefined => {
    try {
      return (
        execFileSync('git', ['-C', dirname(path), 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim() || undefined
      );
    } catch {
      return undefined;
    }
  };
  let invokingUser = options.invokingUser;
  if (!invokingUser) {
    try {
      invokingUser = userInfo().username;
    } catch {
      invokingUser = undefined;
    }
  }
  const ciJob = env.GITHUB_JOB ?? env.GITHUB_WORKFLOW ?? (env.CI ? 'CI' : undefined);
  return {
    sourceSystem: WARDEN_SOURCE_SYSTEM,
    cliVersion: options.cliVersion ?? packageVersion(),
    invokingUser,
    ciJob,
    definitionPath,
    definitionSha: definitionPath ? (options.gitSha ?? defaultGitSha)(definitionPath) : undefined,
  };
};

const formatErrorEntry = (error: unknown): string => {
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message);
  return String(error);
};

const formatMatchingSharingErrors = (errors: readonly unknown[], context: WriteErrorContext): string => {
  const details = errors
    .filter((entry) => isSharingRelatedError(entry, context))
    .map((entry) => {
      if (typeof entry !== 'object' || entry === null) return String(entry);
      const record = entry as { statusCode?: unknown; errorCode?: unknown; message?: unknown };
      const code =
        typeof record.statusCode === 'string'
          ? record.statusCode
          : typeof record.errorCode === 'string'
          ? record.errorCode
          : undefined;
      const message = typeof record.message === 'string' ? record.message : undefined;
      if (code && message) return `${code}: ${message}`;
      return message ?? code ?? JSON.stringify(entry);
    });
  return [...new Set(details)].join('; ');
};

const warnBatchSharingHint = async (
  errors: readonly unknown[],
  context: WriteErrorContext,
  label: string,
  warn: (message: string) => void,
  checkWriteAccess: WriteAccessPreflightCheck
): Promise<void> => {
  const hint = await sharingHintForErrors(errors, context, checkWriteAccess);
  if (!hint) return;
  const details = formatMatchingSharingErrors(errors, context);
  warn(`Warden org ${label} access error${details ? ` (${details})` : ''}. ${hint}`);
};

const runBatches = (
  connection: Connection,
  objectName: string,
  operation: 'create' | 'update',
  records: JsonRecord[],
  warn: (message: string) => void,
  label: string,
  checkWriteAccess: WriteAccessPreflightCheck = createWriteAccessPreflight(connection)
): Promise<SaveResult[] | undefined> => {
  const context: WriteErrorContext = { objectName, operation };
  return saveBatches(connection, objectName, operation, records, {
    warn,
    label,
    onFailures: (failures: SaveBatchFailure[], batchLabel: string) =>
      warnBatchSharingHint(
        failures.flatMap((failure) => failure.errors),
        context,
        batchLabel,
        warn,
        checkWriteAccess
      ),
    onError: (error: unknown, batchLabel: string) =>
      warnBatchSharingHint([error], context, batchLabel, warn, checkWriteAccess),
  });
};

export const writeBatch = (
  connection: Connection,
  objectName: string,
  records: JsonRecord[],
  warn: (message: string) => void,
  label: string,
  checkWriteAccess?: WriteAccessPreflightCheck
): Promise<SaveResult[] | undefined> =>
  runBatches(connection, objectName, 'create', records, warn, label, checkWriteAccess);

export const updateBatch = (
  connection: Connection,
  objectName: string,
  records: JsonRecord[],
  warn: (message: string) => void,
  label: string,
  checkWriteAccess?: WriteAccessPreflightCheck
): Promise<SaveResult[] | undefined> =>
  runBatches(connection, objectName, 'update', records, warn, label, checkWriteAccess);

export const saveRun = async (
  connection: Connection,
  fields: JsonRecord,
  warn: (message: string) => void,
  checkWriteAccess: WriteAccessPreflightCheck = createWriteAccessPreflight(connection)
): Promise<string | undefined> => {
  const context: WriteErrorContext = { objectName: WARDEN_RUN_OBJECT, operation: 'create' };
  const results = await saveCollectionBatches(
    [fields],
    (batch) => connection.sobject(WARDEN_RUN_OBJECT).create(batch, { allOrNone: false }),
    {
      label: 'run',
      warn,
      onError: (error, batchLabel) => warnBatchSharingHint([error], context, batchLabel, warn, checkWriteAccess),
    }
  );
  const id = results?.[0]?.id;
  if (results.length > 0 && (results[0]?.success !== true || typeof id !== 'string')) {
    const rawErrors = results[0]?.errors ?? [];
    const errors = rawErrors.map(formatErrorEntry);
    const hint = await sharingHintForErrors(rawErrors, context, checkWriteAccess);
    const baseMessage = errors.length
      ? `Warden org run write did not return a record id: ${errors.join('; ')}`
      : 'Warden org run write did not return a record id.';
    warn(hint ? `${baseMessage} ${hint}` : baseMessage);
    return undefined;
  }
  return id;
};

export const updateRun = async (
  connection: Connection,
  runId: string,
  fields: JsonRecord,
  warn: (message: string) => void,
  checkWriteAccess: WriteAccessPreflightCheck = createWriteAccessPreflight(connection)
): Promise<void> => {
  const context: WriteErrorContext = { objectName: WARDEN_RUN_OBJECT, operation: 'update' };
  const result = await bestEffortOrgWrite(
    () =>
      connection.sobject(WARDEN_RUN_OBJECT).update([{ Id: runId, ...fields }], { allOrNone: false }) as Promise<
        SaveResult | SaveResult[]
      >,
    warn,
    'run summary',
    (error) => warnBatchSharingHint([error], context, 'run summary', warn, checkWriteAccess)
  );
  if (!result) return;
  const results = asArray(result);
  for (const [index, saveResult] of results.entries()) {
    if (saveResult.success === true) continue;
    const rawErrors = saveResult.errors ?? [];
    const errors = rawErrors.map(formatErrorEntry);
    // eslint-disable-next-line no-await-in-loop
    const hint = await sharingHintForErrors(rawErrors, context, checkWriteAccess);
    const baseMessage = `Warden org run summary update result ${index + 1}/${results.length} failed${
      errors.length > 0 ? `: ${errors.join('; ')}` : '.'
    }`;
    warn(hint ? `${baseMessage} ${hint}` : baseMessage);
  }
};
