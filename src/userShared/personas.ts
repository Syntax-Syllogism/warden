import { readFile } from 'node:fs/promises';
import {
  parsePersonaDefinitions,
  type PersonaDefinition,
  type PersonaDefinitionsFile,
} from '@syntax-syllogism/warden-core';
import type { Connection } from '@salesforce/core';
import { describeObject } from './orgWrites.js';
import { ASSIGNMENT_STATUS, GRANT_TYPE } from './orgPicklists.js';
import {
  createWriteAccessPreflight,
  sharingHintForErrors,
  type WriteAccessPreflightCheck,
  type WriteErrorContext,
} from './sharingPreflight.js';
import { chunk, SaveBatchError, saveCollectionBatches, soqlLiteral } from './sobjectBatch.js';
import type { JsonRecord } from './sobjectBatch.js';

export const PERSONA_OBJECT = 'wdn_Persona__c';
export const PERSONA_COMPONENT_OBJECT = 'wdn_Persona_Component__c';
export const PERSONA_ASSIGNMENT_OBJECT = 'wdn_Persona_Assignment__c';
export const PERSONA_ASSIGNMENT_USER_FIELD = 'wdn_User__c';
export const PERSONA_ASSIGNMENT_PERSONA_FIELD = 'wdn_Persona__c';
export const PERSONA_ASSIGNMENT_STATUS_FIELD = 'wdn_Status__c';
export const PERSONA_NAME_FIELD = 'Name';
export const PERSONA_API_NAME_FIELD = 'wdn_Api_Name__c';
export const PERSONA_ACTIVE_FIELD = 'wdn_Active__c';
export const COMPONENT_PERSONA_FIELD = 'wdn_Persona__c';
export const COMPONENT_TYPE_FIELD = 'wdn_Type__c';
export const COMPONENT_REFERENCE_FIELD = 'wdn_Reference__c';

type QueryResult = { records?: JsonRecord[] };

export type PersonaDocument = PersonaDefinitionsFile;

export type OrgPersonaRead = {
  document: PersonaDocument;
  count: number;
};

export type HeldPersonaAssignment = {
  id: string;
  userId: string;
  persona: string;
};

export type PersonaPromotionResult = {
  personas: number;
  components: number;
  prunedComponents?: number;
};

export const personaPackageDetected = (connection: Connection): Promise<boolean> =>
  describeObject(connection, PERSONA_OBJECT);

const listFields = {
  [GRANT_TYPE.PermissionSet]: 'permissionSets',
  [GRANT_TYPE.PermissionSetGroup]: 'permissionSetGroups',
  [GRANT_TYPE.PublicGroup]: 'publicGroups',
  [GRANT_TYPE.Queue]: 'queues',
} as const;

type ListField = (typeof listFields)[keyof typeof listFields];

const asString = (record: JsonRecord, field: string): string | undefined =>
  typeof record[field] === 'string' ? record[field] : undefined;

const soqlValues = (values: string[]): string => values.map(soqlLiteral).join(',');

const queryRecords = async (connection: Connection, soql: string): Promise<JsonRecord[]> => {
  const result = (await connection.query(soql)) as QueryResult;
  return result.records ?? [];
};

const queryRecordsInBatches = async (
  connection: Connection,
  values: string[],
  query: (batch: string[]) => string
): Promise<JsonRecord[]> => {
  const records: JsonRecord[] = [];
  for (const batch of chunk(values)) {
    // eslint-disable-next-line no-await-in-loop
    records.push(...(await queryRecords(connection, query(batch))));
  }
  return records;
};

const emptyPersona = (): PersonaDefinition => ({
  permissionSets: [],
  permissionSetGroups: [],
  publicGroups: [],
  queues: [],
});

const normalizedTypeKey = (type: string): string => type.trim().toLowerCase();

const listFieldsByNormalizedType = new Map<string, ListField>(
  Object.entries(listFields).map(([type, field]) => [normalizedTypeKey(type), field])
);

const componentKey = (personaId: string, type: string, reference: string): string =>
  JSON.stringify([personaId, normalizedTypeKey(type), reference.trim().toLowerCase()]);

const addComponent = (persona: PersonaDefinition, type: string, reference: string): PersonaDefinition => {
  const field = listFieldsByNormalizedType.get(normalizedTypeKey(type));
  if (!field) return persona;
  const values = persona[field] ?? [];
  const key = componentKey('', type, reference);
  return values.some((existing) => componentKey('', type, existing) === key)
    ? persona
    : { ...persona, [field]: [...values, reference] };
};

const isDuplicateValueError = (entry: unknown): boolean =>
  typeof entry === 'object' && entry !== null && (entry as { statusCode?: unknown }).statusCode === 'DUPLICATE_VALUE';

const translateDuplicateComponentError = (error: unknown): unknown => {
  if (!(error instanceof SaveBatchError)) return error;
  const duplicates = error.failures.filter((failure) => failure.errors.some(isDuplicateValueError));
  if (duplicates.length === 0) return error;
  const details = duplicates.map((failure) => {
    const record = failure.record && typeof failure.record === 'object' ? (failure.record as JsonRecord) : undefined;
    const type = (record && asString(record, COMPONENT_TYPE_FIELD)) ?? 'unknown';
    const reference = (record && asString(record, COMPONENT_REFERENCE_FIELD)) ?? 'unknown';
    return `${type} "${reference}"`;
  });
  const otherErrors = error.failures.flatMap((failure) =>
    failure.errors.filter((entry) => !isDuplicateValueError(entry))
  );
  const message = `Persona component already exists on the persona: ${details.join(', ')}.`;
  return otherErrors.length > 0
    ? new Error(`${message} Additional errors: ${JSON.stringify(otherErrors)}`, { cause: error })
    : new Error(message, { cause: error });
};

export const readOrgPersonas = async (connection: Connection, activeOnly = true): Promise<OrgPersonaRead> => {
  const activeClause = activeOnly ? ` WHERE ${PERSONA_ACTIVE_FIELD} = true` : '';
  const personas = await queryRecords(
    connection,
    `SELECT Id, ${PERSONA_API_NAME_FIELD}, ${PERSONA_ACTIVE_FIELD} FROM ${PERSONA_OBJECT}${activeClause}`
  );
  const ids = personas.map((persona) => asString(persona, 'Id')).filter((id): id is string => Boolean(id));
  const components = await queryRecordsInBatches(
    connection,
    ids,
    (batch) =>
      `SELECT Id, ${COMPONENT_PERSONA_FIELD}, ${COMPONENT_TYPE_FIELD}, ${COMPONENT_REFERENCE_FIELD} FROM ${PERSONA_COMPONENT_OBJECT} WHERE ${COMPONENT_PERSONA_FIELD} IN (${soqlValues(
        batch
      )})`
  );
  const personaById = new Map<string, { name: string; definition: PersonaDefinition }>();
  for (const persona of personas) {
    const id = asString(persona, 'Id');
    const name = asString(persona, PERSONA_API_NAME_FIELD);
    if (id && name) personaById.set(id, { name, definition: emptyPersona() });
  }
  for (const component of components) {
    const parentId = asString(component, COMPONENT_PERSONA_FIELD);
    const type = asString(component, COMPONENT_TYPE_FIELD);
    const reference = asString(component, COMPONENT_REFERENCE_FIELD);
    const persona = parentId ? personaById.get(parentId) : undefined;
    if (persona && type && reference) persona.definition = addComponent(persona.definition, type, reference);
  }
  const definitions: Record<string, PersonaDefinition> = {};
  for (const { name, definition } of personaById.values()) definitions[name] = definition;
  return { document: { personas: definitions }, count: Object.keys(definitions).length };
};

/** Read only active package assignments; Revoked assignments deliberately do not grant access. */
export const readHeldPersonas = async (connection: Connection, userIds: string[]): Promise<HeldPersonaAssignment[]> => {
  if (userIds.length === 0) return [];
  const records = await queryRecordsInBatches(
    connection,
    userIds,
    (batch) =>
      `SELECT Id, ${PERSONA_ASSIGNMENT_USER_FIELD}, ${PERSONA_ASSIGNMENT_PERSONA_FIELD}, wdn_Persona__r.${PERSONA_API_NAME_FIELD} FROM ${PERSONA_ASSIGNMENT_OBJECT} WHERE ${PERSONA_ASSIGNMENT_USER_FIELD} IN (${soqlValues(
        batch
      )}) AND ${PERSONA_ASSIGNMENT_STATUS_FIELD} = ${soqlLiteral(ASSIGNMENT_STATUS.Active)}`
  );
  return records.flatMap((record) => {
    const id = asString(record, 'Id');
    const userId = asString(record, PERSONA_ASSIGNMENT_USER_FIELD);
    const relationship = record.wdn_Persona__r as JsonRecord | undefined;
    const persona = relationship ? asString(relationship, PERSONA_API_NAME_FIELD) : undefined;
    return id && userId && persona ? [{ id, userId, persona }] : [];
  });
};

export const readPersonaFile = async (path: string): Promise<PersonaDocument> =>
  parsePersonaDefinitions(JSON.parse(await readFile(path, 'utf8')));

const componentRecords = (document: PersonaDocument): Array<Record<string, string>> =>
  Object.entries(document.personas).flatMap(([apiName, persona]) => {
    const entries: Array<Record<string, string>> = [];
    for (const [type, field] of Object.entries(listFields)) {
      for (const reference of persona[field] ?? []) {
        entries.push({ apiName, type, reference });
      }
    }
    return entries;
  });

/** Resolve package persona lookup ids from their stable API names. */
export const readPersonaIds = async (connection: Connection, names: string[]): Promise<Map<string, string>> => {
  if (names.length === 0) return new Map();
  const records = await queryRecordsInBatches(
    connection,
    names,
    (batch) =>
      `SELECT Id, ${PERSONA_API_NAME_FIELD} FROM ${PERSONA_OBJECT} WHERE ${PERSONA_API_NAME_FIELD} IN (${soqlValues(
        batch
      )})`
  );
  return new Map(
    records.flatMap((record) => {
      const id = asString(record, 'Id');
      const name = asString(record, PERSONA_API_NAME_FIELD);
      return id && name ? [[name, id] as const] : [];
    })
  );
};

const enrichSharingWriteError = async (
  error: unknown,
  context: WriteErrorContext,
  checkWriteAccess: WriteAccessPreflightCheck
): Promise<unknown> => {
  if (error instanceof SaveBatchError) {
    const errors = error.failures.flatMap((failure) => failure.errors);
    const hint = await sharingHintForErrors(errors, context, checkWriteAccess);
    return hint ? new SaveBatchError(`${error.message}\n${hint}`, error.failures, { cause: error }) : error;
  }
  const hint = await sharingHintForErrors([error], context, checkWriteAccess);
  if (!hint) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${message}\n${hint}`, { cause: error });
};

export const importOrgPersonas = async (
  connection: Connection,
  document: PersonaDocument,
  prune = false
): Promise<PersonaPromotionResult> => {
  const checkWriteAccess = createWriteAccessPreflight(connection);
  const names = Object.keys(document.personas);
  const parentRecords = names.map((apiName) => ({
    [PERSONA_NAME_FIELD]: apiName,
    [PERSONA_API_NAME_FIELD]: apiName,
    [PERSONA_ACTIVE_FIELD]: true,
  }));
  try {
    await saveCollectionBatches(
      parentRecords,
      (batch) => connection.sobject(PERSONA_OBJECT).upsert(batch, PERSONA_API_NAME_FIELD),
      { label: 'Persona upsert', failureMode: 'throw' }
    );
  } catch (error) {
    throw await enrichSharingWriteError(
      error,
      { objectName: PERSONA_OBJECT, operation: 'upsert', externalIdField: PERSONA_API_NAME_FIELD },
      checkWriteAccess
    );
  }
  const personaIds = await readPersonaIds(connection, names);
  const desired = componentRecords(document).flatMap((component) => {
    const personaId = personaIds.get(component.apiName);
    return personaId ? [{ personaId, type: component.type, reference: component.reference }] : [];
  });
  const existing = await queryRecordsInBatches(
    connection,
    [...personaIds.values()],
    (batch) =>
      `SELECT Id, ${COMPONENT_PERSONA_FIELD}, ${COMPONENT_TYPE_FIELD}, ${COMPONENT_REFERENCE_FIELD} FROM ${PERSONA_COMPONENT_OBJECT} WHERE ${COMPONENT_PERSONA_FIELD} IN (${soqlValues(
        batch
      )})`
  );
  const existingKeys = new Set(
    existing
      .flatMap((component) => {
        const id = asString(component, 'Id');
        const personaId = asString(component, COMPONENT_PERSONA_FIELD);
        const type = asString(component, COMPONENT_TYPE_FIELD);
        const reference = asString(component, COMPONENT_REFERENCE_FIELD);
        return id && personaId && type && reference ? [[componentKey(personaId, type, reference), id] as const] : [];
      })
      .map(([key]) => key)
  );
  const seenDesiredKeys = new Set<string>();
  const uniqueDesired = desired.filter((component) => {
    const key = componentKey(component.personaId, component.type, component.reference);
    if (seenDesiredKeys.has(key)) return false;
    seenDesiredKeys.add(key);
    return true;
  });
  const desiredKeys = seenDesiredKeys;
  const toCreate = uniqueDesired
    .filter((component) => !existingKeys.has(componentKey(component.personaId, component.type, component.reference)))
    .map((component) => ({
      [COMPONENT_PERSONA_FIELD]: component.personaId,
      [COMPONENT_TYPE_FIELD]: component.type,
      [COMPONENT_REFERENCE_FIELD]: component.reference,
    }));
  try {
    await saveCollectionBatches(toCreate, (batch) => connection.sobject(PERSONA_COMPONENT_OBJECT).create(batch), {
      label: 'Persona component insert',
      failureMode: 'throw',
    });
  } catch (error) {
    const translated = translateDuplicateComponentError(error);
    throw translated === error
      ? await enrichSharingWriteError(
          error,
          { objectName: PERSONA_COMPONENT_OBJECT, operation: 'create' },
          checkWriteAccess
        )
      : translated;
  }
  let prunedComponents = 0;
  if (prune) {
    const toDelete = existing.flatMap((component) => {
      const id = asString(component, 'Id');
      const personaId = asString(component, COMPONENT_PERSONA_FIELD);
      const type = asString(component, COMPONENT_TYPE_FIELD);
      const reference = asString(component, COMPONENT_REFERENCE_FIELD);
      return id && personaId && type && reference && !desiredKeys.has(componentKey(personaId, type, reference))
        ? [id]
        : [];
    });
    try {
      await saveCollectionBatches(toDelete, (batch) => connection.sobject(PERSONA_COMPONENT_OBJECT).delete(batch), {
        label: 'Persona component delete',
        failureMode: 'throw',
      });
    } catch (error) {
      throw await enrichSharingWriteError(
        error,
        { objectName: PERSONA_COMPONENT_OBJECT, operation: 'delete' },
        checkWriteAccess
      );
    }
    prunedComponents = toDelete.length;
  }
  return { personas: names.length, components: uniqueDesired.length, ...(prune ? { prunedComponents } : {}) };
};

export type PersonaDiff = {
  added: string[];
  removed: string[];
  changed: Array<{ name: string; before: PersonaDefinition; after: PersonaDefinition }>;
};

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value))
    return value.map(canonicalize).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)])
    );
  }
  return value;
};

const stable = (value: unknown): string => JSON.stringify(canonicalize(value));

/** Return normalized, type-scoped component identity keys for a persona definition. */
export const personaComponentKeys = (persona: PersonaDefinition): Set<string> => {
  const keys = new Set<string>();
  for (const [type, field] of Object.entries(listFields)) {
    for (const reference of persona[field] ?? []) {
      keys.add(componentKey('', type, reference));
    }
  }
  return keys;
};

// Org reads always carry every list; a file may omit empty ones.
const withEmptyLists = (persona: PersonaDefinition): PersonaDefinition => {
  const result: PersonaDefinition = { ...persona };
  for (const [type, field] of Object.entries(listFields)) {
    result[field] = [...new Set((persona[field] ?? []).map((reference) => componentKey('', type, reference)))];
  }
  return result;
};

const samePersona = (left: PersonaDefinition, right: PersonaDefinition): boolean =>
  stable(withEmptyLists(left)) === stable(withEmptyLists(right));

export const diffPersonaDocuments = (file: PersonaDocument, org: PersonaDocument): PersonaDiff => {
  const added = Object.keys(file.personas)
    .filter((name) => !(name in org.personas))
    .sort();
  const removed = Object.keys(org.personas)
    .filter((name) => !(name in file.personas))
    .sort();
  const changed = Object.keys(file.personas)
    .filter((name) => name in org.personas && !samePersona(file.personas[name], org.personas[name]))
    .sort()
    .map((name) => ({ name, before: org.personas[name], after: file.personas[name] }));
  return { added, removed, changed };
};

export const renderPersonaDiff = (diff: PersonaDiff): string => {
  const lines = [`Added: ${diff.added.length}`, `Removed: ${diff.removed.length}`, `Changed: ${diff.changed.length}`];
  for (const name of diff.added) lines.push(`  + ${name}`);
  for (const name of diff.removed) lines.push(`  - ${name}`);
  for (const change of diff.changed) lines.push(`  ~ ${change.name}`);
  return lines.join('\n');
};
