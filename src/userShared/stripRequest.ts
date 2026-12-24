/* eslint-disable camelcase */
import type { Connection } from '@salesforce/core';
import {
  buildSnapshotFile,
  describeUserFields,
  detectInputFormat,
  loadAssignmentState,
  makeNotice,
  readProvisionDefinitions,
  strip,
  stripOptionsSchema,
  writeSnapshotFile,
  type LedgerTargetProvenance,
  type LifecycleResult,
  type StripOptions,
  type UseCaseContext,
} from '@syntax-syllogism/warden-core';
import { warnBasePackageVersion } from './basePackageVersion.js';
import { isAppliedRemovalAction } from './coreActions.js';
import { ASSIGNMENT_STATUS, RUN_MODE } from './orgPicklists.js';
import {
  PERSONA_ASSIGNMENT_OBJECT,
  PERSONA_ASSIGNMENT_STATUS_FIELD,
  personaPackageDetected,
  readHeldPersonas,
  readOrgPersonas,
  type HeldPersonaAssignment,
} from './personas.js';
import {
  describeObjectFields,
  readLedgerProvenance,
  saveRun,
  updateBatch,
  WARDEN_LEDGER_OBJECT,
  WARDEN_RUN_OBJECT,
  WARDEN_SOURCE_SYSTEM,
  type LedgerProvenance,
} from './orgWrites.js';
import { validateUserTarget } from './useCaseOptions.js';
import { createWriteAccessPreflight, type WriteAccessPreflightCheck } from './sharingPreflight.js';
import { requireExactlyOne } from './targetFlags.js';

type StripTarget = { Id: string; field: string; value: string };
type StripPlan = Awaited<ReturnType<typeof strip.plan>>;

export type StripRequestInput = {
  user?: string;
  usersDef?: string;
  externalId?: string;
  inputFormat?: 'json' | 'csv';
  csvListDelimiter?: string;
  noFreeze: boolean;
  noDeactivate: boolean;
  keepPermsets: boolean;
  keepPermsetGroups: boolean;
  keepLicenses: boolean;
  keepPublicGroups: boolean;
  keepQueues: boolean;
  personas: string[];
  allPersonas: boolean;
  personasDef?: string;
  personaSource: 'file' | 'org';
  freeze: boolean;
  deactivate: boolean;
};

export type StripRequestHooks = {
  invalidUserMatchField: (field: string) => string;
  warn: (message: string) => void;
  ctx?: UseCaseContext;
};

export type PlannedStripRequest = {
  core: StripPlan;
  personaMode: boolean;
  heldAssignments: HeldPersonaAssignment[];
  ledgerProvenance?: LedgerProvenance[];
  removedPersonasByUser: Record<string, string[]>;
  orgPersonaSelection?: Pick<StripRequestInput, 'personas' | 'allPersonas'>;
};

const heldPersonasForTarget = (usersDoc: { users?: unknown }, target: StripTarget): string[] => {
  if (!Array.isArray(usersDoc.users)) return [];
  const user = usersDoc.users.find((candidate): candidate is Record<string, unknown> => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
    const record = candidate as Record<string, unknown>;
    const match = typeof record.match === 'string' && record.match.length > 0 ? record.match : target.field;
    const value = Object.entries(record).find(([key]) => key.toLowerCase() === match.toLowerCase())?.[1];
    return typeof value === 'string' && value === target.value;
  });
  return Array.isArray(user?.personas)
    ? user.personas.filter((persona): persona is string => typeof persona === 'string')
    : [];
};

const selectedPersonasByUser = (
  assignments: HeldPersonaAssignment[],
  requestedPersonas: string[],
  allPersonas: boolean
): Map<string, Set<string>> => {
  const selected = new Map<string, Set<string>>();
  for (const assignment of assignments) {
    if (!allPersonas && !requestedPersonas.includes(assignment.persona)) continue;
    const personas = selected.get(assignment.userId) ?? new Set<string>();
    personas.add(assignment.persona);
    selected.set(assignment.userId, personas);
  }
  return selected;
};

const selectedFilePersonasByUser = async (
  conn: Connection,
  states: StripPlan['states'],
  input: StripRequestInput
): Promise<Map<string, Set<string>>> => {
  if (!input.usersDef) return new Map();
  const inputFormat = detectInputFormat(input.usersDef, input.inputFormat);
  const definitions = await readProvisionDefinitions(input.usersDef, input.personasDef, {
    ...(inputFormat === 'csv'
      ? { inputFormat, fieldMap: await describeUserFields(conn), csvListDelimiter: input.csvListDelimiter }
      : {}),
  });
  const selected = new Map<string, Set<string>>();
  for (const state of states) {
    const held = heldPersonasForTarget(definitions.usersDoc, state.target);
    const removed = input.allPersonas ? held : held.filter((persona) => input.personas.includes(persona));
    if (removed.length > 0) selected.set(state.target.Id, new Set(removed));
  }
  return selected;
};

const jsonPersonas = (selected: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string[]> =>
  Object.fromEntries([...selected].map(([userId, personas]) => [userId, [...personas]]));

const buildBaseOptions = (input: StripRequestInput): Partial<StripOptions> => ({
  user: input.user,
  usersPath: input.usersDef,
  externalId: input.externalId,
  inputFormat: input.inputFormat,
  csvListDelimiter: input.csvListDelimiter,
  noFreeze: input.noFreeze,
  noDeactivate: input.noDeactivate,
  keepPermsets: input.keepPermsets,
  keepPermsetGroups: input.keepPermsetGroups,
  keepPublicGroups: input.keepPublicGroups,
  keepQueues: input.keepQueues,
  keepLicenses: input.keepLicenses,
});

const buildPersonaOptions = (
  input: StripRequestInput
): Pick<StripRequestInput, 'personas' | 'allPersonas' | 'freeze' | 'deactivate'> => ({
  personas: input.personas,
  allPersonas: input.allPersonas,
  freeze: input.freeze,
  deactivate: input.deactivate,
});

const selectTargets = async (
  conn: Connection,
  options: Partial<StripOptions>,
  ctx?: UseCaseContext
): Promise<StripPlan['states']> => (await strip.plan(conn, stripOptionsSchema.parse(options), ctx)).states;

const stripTargetIds = (states: StripPlan['states']): string[] => states.map(({ target }) => target.Id);

const resolveOrgPersonaOptions = async (
  conn: Connection,
  input: StripRequestInput,
  states: StripPlan['states']
): Promise<{ options: Partial<StripOptions>; heldAssignments: HeldPersonaAssignment[] }> => {
  const [orgPersonas, heldAssignments] = await Promise.all([
    readOrgPersonas(conn, true),
    readHeldPersonas(conn, stripTargetIds(states)),
  ]);
  const heldByUser = new Map<string, string[]>();
  for (const assignment of heldAssignments) {
    const held = heldByUser.get(assignment.userId) ?? [];
    held.push(assignment.persona);
    heldByUser.set(assignment.userId, held);
  }
  return {
    heldAssignments,
    options: {
      ...buildPersonaOptions(input),
      usersDoc: {
        users: states.map(({ target }) => ({
          match: target.field,
          [target.field]: target.value,
          personas: heldByUser.get(target.Id) ?? [],
        })),
      },
      personasDoc: orgPersonas.document,
      personaSource: 'file',
    },
  };
};

const readHeldAssignments = async (
  conn: Connection,
  targetIds: string[],
  warn: StripRequestHooks['warn'],
  fallback?: HeldPersonaAssignment[]
): Promise<HeldPersonaAssignment[]> => {
  try {
    return await readHeldPersonas(conn, targetIds);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warn(
      `Could not read Warden persona assignments: ${reason}${
        fallback ? '. Using assignments from the strip plan.' : ''
      }`
    );
    return fallback ?? [];
  }
};

const resolveLedgerProvenance = async (
  conn: Connection,
  ledgerFields: ReadonlySet<string> | undefined,
  userIds: string[],
  warn: StripRequestHooks['warn']
): Promise<{ ledgerProvenance?: LedgerProvenance[]; ledgerTargets?: LedgerTargetProvenance[] }> => {
  if (!ledgerFields) return {};
  try {
    const ledgerProvenance = await readLedgerProvenance(conn, userIds, ledgerFields);
    const ledgerTargets = ledgerFields.has('wdn_Persona__c')
      ? ledgerProvenance.flatMap(({ userId, targetId, persona }) =>
          persona === undefined ? [] : [{ userId, targetId, persona }]
        )
      : undefined;
    return { ledgerProvenance, ledgerTargets };
  } catch (error) {
    warn(`Could not read Warden ledger provenance: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
};

const resolvePersonaPlanning = async (
  conn: Connection,
  input: StripRequestInput,
  baseOptions: Partial<StripOptions>,
  hooks: StripRequestHooks
): Promise<{
  options?: Partial<StripOptions>;
  heldAssignments: HeldPersonaAssignment[];
  ledgerProvenance?: LedgerProvenance[];
  ledgerTargets?: LedgerTargetProvenance[];
}> => {
  if (input.personaSource === 'org') {
    if (!(await personaPackageDetected(conn))) {
      throw new Error('--persona-source org requires the Warden package with persona objects installed.');
    }
    const states = await selectTargets(conn, baseOptions, hooks.ctx);
    const { options, heldAssignments } = await resolveOrgPersonaOptions(conn, input, states);
    const ledgerFields = await describeObjectFields(conn, WARDEN_LEDGER_OBJECT);
    const ledgerUserIds = [...new Set(heldAssignments.map(({ userId }) => userId))];
    const ledger = await resolveLedgerProvenance(conn, ledgerFields, ledgerUserIds, hooks.warn);
    return { options, heldAssignments, ...ledger };
  }

  const ledgerFields = await describeObjectFields(conn, WARDEN_LEDGER_OBJECT);
  const states = await selectTargets(conn, baseOptions, hooks.ctx);
  const targetIds = stripTargetIds(states);
  const heldAssignments = (await personaPackageDetected(conn))
    ? await readHeldAssignments(conn, targetIds, hooks.warn)
    : [];
  const ledger = await resolveLedgerProvenance(conn, ledgerFields, targetIds, hooks.warn);
  return { heldAssignments, ...ledger };
};

const resolveRemovedPersonas = async (
  conn: Connection,
  input: StripRequestInput,
  states: StripPlan['states'],
  heldAssignments: HeldPersonaAssignment[]
): Promise<Map<string, Set<string>>> =>
  input.personaSource === 'org'
    ? selectedPersonasByUser(heldAssignments, input.personas, input.allPersonas)
    : selectedFilePersonasByUser(conn, states, input);

/** Validate targets, resolve persona and ledger inputs, then plan strip and record the selected removals. */
export async function planStripRequest(
  conn: Connection,
  input: StripRequestInput,
  hooks: StripRequestHooks
): Promise<PlannedStripRequest> {
  const personaMode = input.personas.length > 0 || input.allPersonas;
  if (!personaMode || input.personaSource !== 'file') requireExactlyOne(input, ['user', 'usersDef']);
  await validateUserTarget(conn, input.user, hooks.invalidUserMatchField);

  const baseOptions = buildBaseOptions(input);
  const persona = personaMode ? await resolvePersonaPlanning(conn, input, baseOptions, hooks) : undefined;
  const options = persona?.options ?? {
    ...buildPersonaOptions(input),
    personasPath: input.personasDef,
    personaSource: input.personaSource,
  };
  const core = await strip.plan(
    conn,
    { ...stripOptionsSchema.parse({ ...baseOptions, ...options }), ledgerTargets: persona?.ledgerTargets },
    hooks.ctx
  );
  const heldAssignments = persona?.heldAssignments ?? [];
  const removedPersonasByUser = personaMode
    ? jsonPersonas(await resolveRemovedPersonas(conn, input, core.states, heldAssignments))
    : {};
  return {
    core,
    personaMode,
    heldAssignments,
    ledgerProvenance: persona?.ledgerProvenance,
    removedPersonasByUser,
    ...(personaMode && input.personaSource === 'org'
      ? { orgPersonaSelection: { personas: [...input.personas], allPersonas: input.allPersonas } }
      : {}),
  };
}

type RevocationContext = {
  assignmentsAvailable: boolean;
  ledgerFields?: ReadonlySet<string>;
  runFields?: ReadonlySet<string>;
  revokedBy?: string;
  now: string;
};

const loadRevocationContext = async (conn: Connection, warn: StripRequestHooks['warn']): Promise<RevocationContext> => {
  const [assignmentFields, ledgerFields, runFields] = await Promise.all([
    describeObjectFields(conn, PERSONA_ASSIGNMENT_OBJECT),
    describeObjectFields(conn, WARDEN_LEDGER_OBJECT),
    describeObjectFields(conn, WARDEN_RUN_OBJECT),
  ]);
  const assignmentsAvailable = Boolean(
    assignmentFields &&
      [PERSONA_ASSIGNMENT_STATUS_FIELD, 'wdn_Revoked_On__c', 'wdn_Revoked_By__c'].every((field) =>
        assignmentFields.has(field)
      )
  );
  if (!assignmentsAvailable)
    warn('Warden persona revocation fields are unavailable; skipped persona-assignment revocation bookkeeping.');
  let identity: { user_id?: string } | undefined;
  try {
    identity = await (conn as unknown as { identity?: () => Promise<{ user_id?: string }> }).identity?.();
  } catch (error) {
    warn(
      `Could not determine the running user for persona revocation: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  const now = new Date().toISOString();
  return { assignmentsAvailable, ledgerFields, runFields, revokedBy: identity?.user_id, now };
};

const saveRevocationRun = async (
  conn: Connection,
  runFields: ReadonlySet<string> | undefined,
  checkWriteAccess: WriteAccessPreflightCheck
): Promise<{ runId?: string; saveError?: string }> => {
  // Report a failed Revoke run once, with the consequence for the ledger.
  let saveError: string | undefined;
  const runId =
    runFields?.has('wdn_Mode__c') && runFields.has('wdn_Source_System__c')
      ? await saveRun(
          conn,
          { wdn_Mode__c: RUN_MODE.Revoke, wdn_Source_System__c: WARDEN_SOURCE_SYSTEM },
          (message) => {
            saveError = message;
          },
          checkWriteAccess
        )
      : undefined;
  return { runId, saveError };
};

const revokePersonaAssignments = async (
  conn: Connection,
  { assignmentsAvailable, revokedBy, now }: RevocationContext,
  assignments: HeldPersonaAssignment[],
  output: LifecycleResult,
  removedPersonasByUser: Record<string, string[]>,
  warn: StripRequestHooks['warn'],
  checkWriteAccess: WriteAccessPreflightCheck
): Promise<void> => {
  if (!assignmentsAvailable) return;
  const successfulUserIds = new Set(
    output.users.filter((user) => user.status !== 'failed').flatMap((user) => (user.id ? [user.id] : []))
  );
  const removedAssignments = assignments.filter(
    (assignment) =>
      successfulUserIds.has(assignment.userId) && removedPersonasByUser[assignment.userId]?.includes(assignment.persona)
  );
  await updateBatch(
    conn,
    PERSONA_ASSIGNMENT_OBJECT,
    removedAssignments.map((assignment) => ({
      Id: assignment.id,
      [PERSONA_ASSIGNMENT_STATUS_FIELD]: ASSIGNMENT_STATUS.Revoked,
      wdn_Revoked_On__c: now,
      ...(revokedBy ? { wdn_Revoked_By__c: revokedBy } : {}),
    })),
    warn,
    'persona assignment revocation',
    checkWriteAccess
  );
};

const revokeLedgerRows = async (
  conn: Connection,
  { ledgerFields, now }: RevocationContext,
  { runId, saveError }: Awaited<ReturnType<typeof saveRevocationRun>>,
  ledger: LedgerProvenance[],
  output: LifecycleResult,
  removedPersonasByUser: Record<string, string[]>,
  warn: StripRequestHooks['warn'],
  checkWriteAccess: WriteAccessPreflightCheck
): Promise<void> => {
  if (!runId) {
    warn(
      `Revoke run could not be saved; skipped ledger revocation bookkeeping (the ledger guard requires wdn_Revoked_By_Run__c).${
        saveError ? ` ${saveError}` : ''
      }`
    );
    return;
  }
  const unscopedCount = ledger.filter((row) => row.persona === undefined).length;
  if (unscopedCount > 0) {
    const reason = ledgerFields && !ledgerFields.has('wdn_Persona__c') ? ' (package lacks Grant.wdn_Persona__c)' : '';
    warn(`${unscopedCount} ledger row(s) have no persona${reason}; not revoked.`);
  }
  const successfulTargets = new Map<string, Set<string>>();
  for (const user of output.users) {
    if (!user.id) continue;
    successfulTargets.set(
      user.id,
      new Set(
        user.actions
          .filter((action) => isAppliedRemovalAction(action.key))
          .flatMap((action) => action.items ?? [])
          .map((item) => item.id)
      )
    );
  }
  if (!ledgerFields || ['wdn_Revoked_On__c', 'wdn_Revoked_By_Run__c'].some((field) => !ledgerFields.has(field))) {
    warn('Warden ledger revocation fields are unavailable; skipped ledger revocation bookkeeping.');
    return;
  }
  await updateBatch(
    conn,
    WARDEN_LEDGER_OBJECT,
    ledger
      .filter(
        (row) =>
          row.persona !== undefined &&
          successfulTargets.get(row.userId)?.has(row.targetId) &&
          removedPersonasByUser[row.userId]?.includes(row.persona)
      )
      .map((row) => ({ Id: row.id, wdn_Revoked_On__c: now, wdn_Revoked_By_Run__c: runId })),
    warn,
    'ledger revocation',
    checkWriteAccess
  );
};

const refreshLedgerProvenance = async (
  conn: Connection,
  ledgerFields: ReadonlySet<string> | undefined,
  targetIds: string[],
  warn: StripRequestHooks['warn'],
  fallback?: LedgerProvenance[]
): Promise<LedgerProvenance[]> => {
  if (!ledgerFields) return fallback ?? [];
  try {
    return await readLedgerProvenance(conn, targetIds, ledgerFields);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warn(
      `Could not read Warden ledger provenance: ${reason}${
        fallback ? '. Using ledger provenance from the strip plan.' : ''
      }`
    );
    return fallback ?? [];
  }
};

export const applyStripRequest = async (
  conn: Connection,
  planned: PlannedStripRequest,
  hooks: StripRequestHooks & { refreshHeldAssignments?: boolean }
): Promise<LifecycleResult> => {
  const result = await strip.apply(conn, planned.core, hooks.ctx);
  if (planned.personaMode) {
    const checkWriteAccess = createWriteAccessPreflight(conn);
    const targetIds = stripTargetIds(planned.core.states);
    const assignments = hooks.refreshHeldAssignments
      ? await readHeldAssignments(conn, targetIds, hooks.warn, planned.heldAssignments)
      : planned.heldAssignments;
    const selection = planned.orgPersonaSelection;
    const removedPersonasByUser =
      hooks.refreshHeldAssignments && selection
        ? jsonPersonas(selectedPersonasByUser(assignments, selection.personas, selection.allPersonas))
        : planned.removedPersonasByUser;
    const context = await loadRevocationContext(conn, hooks.warn);
    const ledger = hooks.refreshHeldAssignments
      ? await refreshLedgerProvenance(conn, context.ledgerFields, targetIds, hooks.warn, planned.ledgerProvenance)
      : planned.ledgerProvenance ?? [];
    if (context.assignmentsAvailable || context.runFields) await warnBasePackageVersion(conn, hooks.warn);
    const run = await saveRevocationRun(conn, context.runFields, checkWriteAccess);
    await revokePersonaAssignments(
      conn,
      context,
      assignments,
      result,
      removedPersonasByUser,
      hooks.warn,
      checkWriteAccess
    );
    await revokeLedgerRows(conn, context, run, ledger, result, removedPersonasByUser, hooks.warn, checkWriteAccess);
  }
  return result;
};

export const writeStripSnapshot = async (
  conn: Connection,
  planned: PlannedStripRequest,
  path: string,
  org: string | undefined,
  users: Array<{ status: string; actions: Array<ReturnType<typeof makeNotice>> }> = planned.core.states.map(
    (state) => state.result
  )
): Promise<void> => {
  const targets = planned.core.states.map((state) => state.target);
  const stateMaps = await loadAssignmentState(
    conn,
    targets.map((target) => target.Id)
  );
  const file = await buildSnapshotFile(conn, targets, stateMaps, org);
  await writeSnapshotFile(path, file);
  for (const user of users) if (user.status !== 'failed') user.actions.push(makeNotice('snapshotWritten'));
};
