import type { Connection } from '@salesforce/core';

export type JsonRecord = Record<string, unknown>;
export type QueryResult = {
  records?: JsonRecord[];
  done?: boolean;
  nextRecordsUrl?: string;
};
export type SaveResult = { success?: boolean; id?: string; errors?: unknown[] };
export type SaveBatchFailure = {
  record: unknown;
  result: SaveResult;
  errors: unknown[];
};

export class SaveBatchError extends Error {
  public constructor(message: string, public readonly failures: SaveBatchFailure[], options?: ErrorOptions) {
    super(message, options);
    this.name = 'SaveBatchError';
  }
}

export const COLLECTION_BATCH_SIZE = 200;

export const asArray = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);

export const soqlLiteral = (value: string): string => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

export const chunk = <T>(items: readonly T[], size = COLLECTION_BATCH_SIZE): T[][] => {
  const batches: T[][] = [];
  for (let start = 0; start < items.length; start += size) batches.push(items.slice(start, start + size));
  return batches;
};

/** Run a SOQL query and follow queryMore cursors until all pages are collected. */
export const queryRecords = async (connection: Connection, soql: string): Promise<JsonRecord[]> => {
  const records: JsonRecord[] = [];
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

export const queryRecordsInBatches = async (
  connection: Connection,
  values: readonly string[],
  query: (batch: string[]) => string
): Promise<JsonRecord[]> => {
  const records: JsonRecord[] = [];
  for (const batch of chunk(values)) {
    // eslint-disable-next-line no-await-in-loop
    records.push(...(await queryRecords(connection, query(batch))));
  }
  return records;
};

export const bestEffortOrgWrite = async <T>(
  operation: () => Promise<T>,
  warn: (message: string) => void,
  label: string,
  onError?: (error: unknown) => Promise<void> | void
): Promise<T | undefined> => {
  try {
    return await operation();
  } catch (error) {
    warn(`Warden org ${label} write failed: ${error instanceof Error ? error.message : String(error)}`);
    if (onError) await onError(error);
    return undefined;
  }
};

export type BatchFailureMode = 'warn' | 'throw';

type BatchOptions = {
  label: string;
} & (
  | {
      failureMode?: 'warn';
      warn: (message: string) => void;
      onFailures?: (failures: SaveBatchFailure[], label: string) => Promise<void> | void;
      onError?: (error: unknown, label: string) => Promise<void> | void;
    }
  | { failureMode: 'throw' }
);

export const saveCollectionBatches = async <T>(
  records: readonly T[],
  save: (batch: T[]) => Promise<SaveResult | SaveResult[]>,
  options: BatchOptions
): Promise<SaveResult[]> => {
  const batches = chunk(records);
  const allResults: SaveResult[] = [];
  for (const [index, batch] of batches.entries()) {
    const label = `${options.label} batch ${index + 1}/${batches.length}`;
    /* eslint-disable no-await-in-loop */
    const result =
      options.failureMode === 'throw'
        ? await save(batch)
        : await bestEffortOrgWrite(
            () => save(batch),
            options.warn,
            label,
            options.onError ? (error): Promise<void> | void => options.onError?.(error, label) : undefined
          );
    /* eslint-enable no-await-in-loop */
    if (!result) continue;
    const results = asArray(result);
    const failures: SaveBatchFailure[] = results.flatMap((item, itemIndex) =>
      item.success !== true ? [{ record: batch[itemIndex], result: item, errors: item.errors ?? [item] }] : []
    );
    if (options.failureMode === 'throw') {
      const strictFailures = failures.filter((failure) => failure.result.success === false);
      if (strictFailures.length > 0) {
        const errors = strictFailures.flatMap((failure) => failure.errors);
        throw new SaveBatchError(`${options.label} failed: ${JSON.stringify(errors)}`, strictFailures);
      }
    } else {
      if (results.length !== batch.length) {
        options.warn(`Warden org ${label} returned ${results.length} result(s) for ${batch.length} record(s).`);
      }
      if (failures.length > 0) {
        options.warn(`Warden org ${label} returned ${failures.length} failed record(s).`);
        // eslint-disable-next-line no-await-in-loop
        if (options.onFailures) await options.onFailures(failures, label);
      }
    }
    allResults.push(...results);
  }
  return allResults;
};

export const saveBatches = async (
  connection: Connection,
  objectName: string,
  operation: 'create' | 'update',
  records: JsonRecord[],
  options: {
    warn: (message: string) => void;
    label: string;
    failureMode?: BatchFailureMode;
    onFailures?: (failures: SaveBatchFailure[], label: string) => Promise<void> | void;
    onError?: (error: unknown, label: string) => Promise<void> | void;
  }
): Promise<SaveResult[] | undefined> => {
  const results = await saveCollectionBatches(
    records,
    (batch) =>
      connection.sobject(objectName)[operation](batch as Array<JsonRecord & { Id: string }>, { allOrNone: false }),
    options.failureMode === 'throw'
      ? { label: options.label, failureMode: 'throw' }
      : { label: options.label, warn: options.warn, onFailures: options.onFailures, onError: options.onError }
  );
  return records.length === 0 || results.some((result) => result.success === true) ? results : undefined;
};
