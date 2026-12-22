/* eslint-disable camelcase */
import type { Connection } from '@salesforce/core';
import type { ProvisionPlan, ProvisionResult } from '@syntax-syllogism/warden-core';
import { createBaseVersionCheck } from './basePackageVersion.js';
import { readPersonaIds, type PersonaDocument } from './personas.js';
import { applyProvisionRequest } from './provisionRequest.js';
import { createWriteAccessPreflight, type WriteAccessPreflightCheck } from './sharingPreflight.js';
import {
  bestEffortOrgWrite,
  buildLedgerRows,
  buildReconciliationItems,
  describeObjectFields,
  updateRun,
  WARDEN_ITEM_OBJECT,
  WARDEN_LEDGER_OBJECT,
  writeBatch,
  type captureProvisioningWrites,
  type CaptureState,
} from './orgWrites.js';

type GetMessage = (key: string, tokens?: string[]) => string;

const writeProvisionLedger = async (
  connection: Connection,
  options: {
    state: CaptureState;
    output?: ProvisionResult;
    personasDoc?: PersonaDocument;
    runId?: string;
    checkBaseVersion: () => Promise<void>;
    checkWriteAccess: WriteAccessPreflightCheck;
    warn: (message: string) => void;
  }
): Promise<void> => {
  if (options.state.grants.length === 0) return;
  await options.checkBaseVersion();
  const unknownGroupCount = options.state.unknownGroupTypeIds.size;
  if (unknownGroupCount > 0) {
    options.warn(
      `Warden could not determine the group type for ${unknownGroupCount} GroupMember grant(s); recorded as Public Group. Queue grants may be mislabelled.`
    );
  }
  if (!options.output) {
    options.warn(
      'Warden org ledger persona attribution is unavailable because provisioning apply did not return a result.'
    );
  }
  const personaNames = [...new Set(options.output?.users.flatMap((user) => user.personas))];
  const ledgerFields = await describeObjectFields(connection, WARDEN_LEDGER_OBJECT);
  let personaIdsByName: Map<string, string> | undefined;
  if (ledgerFields?.has('wdn_Persona__c') && personaNames.length > 0) {
    personaIdsByName = await bestEffortOrgWrite(
      () => readPersonaIds(connection, personaNames),
      options.warn,
      'ledger persona lookup'
    );
    const resolvedIds = personaIdsByName;
    const unresolved = resolvedIds ? personaNames.filter((name) => !resolvedIds.has(name)) : [];
    if (unresolved.length > 0)
      options.warn(`Warden org ledger provenance is unavailable for persona(s): ${unresolved.join(', ')}.`);
  }
  const ledgerRows = buildLedgerRows({
    grants: options.state.grants,
    result: options.output,
    personasDoc: options.personasDoc,
    labelsByTypeAndId: options.state.labelsByTypeAndId,
    referenceIdsByType: options.state.referenceIdsByType,
    personaIdsByName,
    runId: options.runId,
  });
  await writeBatch(connection, WARDEN_LEDGER_OBJECT, ledgerRows, options.warn, 'ledger', options.checkWriteAccess);
};

type ProvisionAuditOptions = {
  capture?: ReturnType<typeof captureProvisioningWrites>;
  ledgerAvailable?: boolean;
  personasDoc?: PersonaDocument;
  run?: { id: string; logDetail: 'summary' | 'full' };
  checkBaseVersion?: () => Promise<void>;
  warn: (message: string) => void;
  getMessage: GetMessage;
};

export const applyProvisionWithAudit = async (
  connection: Connection,
  plan: ProvisionPlan,
  {
    capture,
    ledgerAvailable = true,
    personasDoc,
    run,
    warn,
    getMessage,
    checkBaseVersion = createBaseVersionCheck(connection, warn),
  }: ProvisionAuditOptions
): Promise<ProvisionResult> => {
  let output: ProvisionResult | undefined;
  const checkWriteAccess = createWriteAccessPreflight(connection);
  try {
    output = await applyProvisionRequest(capture?.connection ?? connection, plan, getMessage);
    return output;
  } finally {
    if (capture && ledgerAvailable) {
      await bestEffortOrgWrite(
        () =>
          writeProvisionLedger(connection, {
            state: capture.state,
            output,
            personasDoc,
            runId: run?.id,
            warn,
            checkBaseVersion,
            checkWriteAccess,
          }),
        warn,
        'ledger'
      );
    }
    if (run) {
      let plannedCount = (output ?? plan.preview).summary.total;
      if (output && run.logDetail === 'full') {
        const result = output;
        await bestEffortOrgWrite(
          async () => {
            const items = buildReconciliationItems(result, run.id);
            plannedCount = items.length;
            await writeBatch(connection, WARDEN_ITEM_OBJECT, items, warn, 'item', checkWriteAccess);
          },
          warn,
          'item'
        );
      }
      await bestEffortOrgWrite(
        () =>
          updateRun(
            connection,
            run.id,
            {
              wdn_Planned_Count__c: plannedCount,
              wdn_Applied_Count__c: output
                ? output.summary.created + output.summary.updated
                : new Set(capture?.state.grants.map((grant) => grant.userId)).size,
              // The Run contract has no failure mode. An error count marks an aborted apply.
              wdn_Error_Count__c: output?.summary.failed ?? 1,
            },
            warn,
            checkWriteAccess
          ),
        warn,
        'run summary'
      );
    }
  }
};

export const insufficientLicenseError = (
  output: ProvisionResult,
  getMessage: GetMessage,
  ErrorType: new (message: string) => Error = Error
): (Error & { result: ProvisionResult }) | undefined => {
  const shortfalls = output.licenses
    ?.filter((license) => license.shortfall > 0)
    .map((license) => `${license.licenseName} (${license.shortfall})`)
    .join(', ');
  if (shortfalls) {
    return Object.assign(new ErrorType(getMessage('errorInsufficientLicense', [shortfalls])), { result: output });
  }
};
