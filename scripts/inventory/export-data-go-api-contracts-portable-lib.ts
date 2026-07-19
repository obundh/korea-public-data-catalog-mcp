import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { DATA_GO_API_CONTRACT_SOURCE_ID } from "./data-go-api-contracts-collector-lib.js";
import { canonicalJson } from "./data-go-api-contracts-lib.js";
import { iterateDataGoApiContractStagedObservations } from "./data-go-api-contracts-store.js";

export const DATA_GO_PORTABLE_CONTRACT_SCHEMA_VERSION =
  "data-go-kr-portable-api-contract-observation-v1" as const;
export const DATA_GO_PORTABLE_CONTRACT_MANIFEST_SCHEMA_VERSION =
  "data-go-kr-portable-api-contract-export-manifest-v1" as const;

const PORTABLE_FILENAME_PREFIX = "data-go-kr-api-contracts-";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const DATA_GO_PORTABLE_IO_CHUNK_BYTES = 64 * 1024;
const CONTRACT_RECORD_TYPES = [
  "DATA_GO_KR_API_CONTRACT",
  "DATA_GO_KR_API_OPERATION",
  "DATA_GO_KR_API_LINK",
  "DATA_GO_KR_API_CONTRACT_BLOCKER",
] as const;

export type DataGoPortableContractRecordType =
  (typeof CONTRACT_RECORD_TYPES)[number];

export interface DataGoPortableContractObservation {
  schema_version: typeof DATA_GO_PORTABLE_CONTRACT_SCHEMA_VERSION;
  source_id: typeof DATA_GO_API_CONTRACT_SOURCE_ID;
  external_id: string;
  record_type: DataGoPortableContractRecordType;
  title: string;
  description: string;
  classification: string;
  provider_code: string;
  provider_name: string;
  landing_url: string;
  payload_sha256: string;
  observation_sha256: string;
  payload: Record<string, unknown>;
}

export interface DataGoPortableContractExportManifest {
  schema_version: typeof DATA_GO_PORTABLE_CONTRACT_MANIFEST_SCHEMA_VERSION;
  artifact_schema_version: typeof DATA_GO_PORTABLE_CONTRACT_SCHEMA_VERSION;
  source_id: typeof DATA_GO_API_CONTRACT_SOURCE_ID;
  media_type: "application/x-ndjson";
  filename: string;
  sha256: string;
  byte_length: number;
  observation_count: number;
  payload_aggregate_sha256: string;
  observation_aggregate_sha256: string;
  record_type_counts: Record<DataGoPortableContractRecordType, number>;
}

export interface DataGoPortableContractExportResult {
  /** Run-local provenance. Deliberately excluded from artifact bytes/manifest. */
  run_id: string;
  absolute_path: string;
  manifest: DataGoPortableContractExportManifest;
  streaming_statistics: DataGoPortableContractStreamingStatistics;
}

export interface DataGoPortableContractStreamingStatistics {
  io_chunk_byte_length: typeof DATA_GO_PORTABLE_IO_CHUNK_BYTES;
  /** The exporter fetches one full observation at a time after sorting small keys. */
  peak_database_observations_in_memory: 1;
  max_record_byte_length: number;
}

export interface DataGoPortableContractVerificationResult {
  manifest: DataGoPortableContractExportManifest;
  streaming_statistics: Omit<
    DataGoPortableContractStreamingStatistics,
    "peak_database_observations_in_memory"
  >;
}

export interface DataGoPortableContractExportOptions {
  /** Shared run-scoped derived-artifact budget; charged before each line write. */
  outputByteBudget?: { consume(byteLength: number): void };
}

interface SnapshotObservationRow {
  observation_id: string;
  source_id: string | null;
  external_id: string | null;
  record_type: string | null;
  title: string | null;
  description: string | null;
  classification: string | null;
  provider_code: string | null;
  provider_name: string | null;
  landing_url: string | null;
  payload_json: string | null;
  payload_sha256: string | null;
  observation_sha256?: string | null;
  last_run_id: string | null;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function compareExact(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isRecordType(value: string): value is DataGoPortableContractRecordType {
  return (CONTRACT_RECORD_TYPES as readonly string[]).includes(value);
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  return value;
}

function requiredNonEmptyString(value: unknown, label: string): string {
  const result = requiredString(value, label);
  if (!result) throw new Error(`${label} must not be empty`);
  return result;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function observationSha256(values: {
  title: string;
  description: string;
  classification: string;
  providerCode: string;
  providerName: string;
  landingUrl: string;
  payloadSha256: string;
}): string {
  return sha256(
    canonicalJson({
      title: values.title,
      description: values.description,
      classification: values.classification,
      provider_code: values.providerCode,
      provider_name: values.providerName,
      landing_url: values.landingUrl,
      payload_sha256: values.payloadSha256,
    }),
  );
}

function validatePortableObservation(
  value: unknown,
  label: string,
): DataGoPortableContractObservation {
  const item = record(value, label);
  const exactKeys = [
    "classification",
    "description",
    "external_id",
    "landing_url",
    "observation_sha256",
    "payload",
    "payload_sha256",
    "provider_code",
    "provider_name",
    "record_type",
    "schema_version",
    "source_id",
    "title",
  ].sort(compareExact);
  const actualKeys = Object.keys(item).sort(compareExact);
  if (canonicalJson(actualKeys) !== canonicalJson(exactKeys)) {
    throw new Error(`${label} has an unexpected field set`);
  }
  if (item.schema_version !== DATA_GO_PORTABLE_CONTRACT_SCHEMA_VERSION) {
    throw new Error(`${label}.schema_version is unsupported`);
  }
  if (item.source_id !== DATA_GO_API_CONTRACT_SOURCE_ID) {
    throw new Error(`${label}.source_id is not ${DATA_GO_API_CONTRACT_SOURCE_ID}`);
  }
  const recordType = requiredNonEmptyString(item.record_type, `${label}.record_type`);
  if (!isRecordType(recordType)) {
    throw new Error(`${label}.record_type is unsupported: ${recordType}`);
  }
  const externalId = requiredNonEmptyString(item.external_id, `${label}.external_id`);
  const title = requiredString(item.title, `${label}.title`);
  const description = requiredString(item.description, `${label}.description`);
  const classification = requiredString(
    item.classification,
    `${label}.classification`,
  );
  const providerCode = requiredString(item.provider_code, `${label}.provider_code`);
  const providerName = requiredString(item.provider_name, `${label}.provider_name`);
  const landingUrl = requiredString(item.landing_url, `${label}.landing_url`);
  const payload = record(item.payload, `${label}.payload`);
  const payloadSha256 = requiredNonEmptyString(
    item.payload_sha256,
    `${label}.payload_sha256`,
  );
  if (!SHA256_PATTERN.test(payloadSha256)) {
    throw new Error(`${label}.payload_sha256 is not a lowercase SHA-256`);
  }
  const expectedPayloadSha256 = sha256(canonicalJson(payload));
  if (payloadSha256 !== expectedPayloadSha256) {
    throw new Error(
      `${label} payload SHA-256 mismatch: ${payloadSha256}/${expectedPayloadSha256}`,
    );
  }
  const storedObservationSha256 = requiredNonEmptyString(
    item.observation_sha256,
    `${label}.observation_sha256`,
  );
  if (!SHA256_PATTERN.test(storedObservationSha256)) {
    throw new Error(`${label}.observation_sha256 is not a lowercase SHA-256`);
  }
  const expectedObservationSha256 = observationSha256({
    title,
    description,
    classification,
    providerCode,
    providerName,
    landingUrl,
    payloadSha256,
  });
  if (storedObservationSha256 !== expectedObservationSha256) {
    throw new Error(
      `${label} observation SHA-256 mismatch: ${storedObservationSha256}/${expectedObservationSha256}`,
    );
  }
  return {
    schema_version: DATA_GO_PORTABLE_CONTRACT_SCHEMA_VERSION,
    source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
    external_id: externalId,
    record_type: recordType,
    title,
    description,
    classification,
    provider_code: providerCode,
    provider_name: providerName,
    landing_url: landingUrl,
    payload_sha256: payloadSha256,
    observation_sha256: storedObservationSha256,
    payload,
  };
}

function compareObservations(
  left: Pick<DataGoPortableContractObservation, "record_type" | "external_id">,
  right: Pick<DataGoPortableContractObservation, "record_type" | "external_id">,
): number {
  return (
    left.record_type.localeCompare(right.record_type) ||
    left.external_id.localeCompare(right.external_id, "en", { numeric: true })
  );
}

/**
 * SQLite has no built-in natural-number collation. This key is used only to
 * make its small-key sorter agree with the collector's ASCII IDs; the emitted
 * sequence is independently checked with compareObservations before publish.
 */
function naturalAsciiSortKey(value: string): Buffer {
  if (/[^\x20-\x7e]/.test(value)) {
    throw new Error(`portable external ID is not printable ASCII: ${value}`);
  }
  const parts = value.match(/\d+|\D+/g) ?? [];
  const buffers: Buffer[] = [];
  for (const part of parts) {
    if (/^\d+$/.test(part)) {
      const normalized = part.replace(/^0+(?=\d)/, "");
      const header = Buffer.allocUnsafe(5);
      header[0] = 1;
      header.writeUInt32BE(Buffer.byteLength(normalized), 1);
      buffers.push(header, Buffer.from(normalized, "ascii"), Buffer.from([0]));
    } else {
      buffers.push(Buffer.from([2]), Buffer.from(part, "ascii"), Buffer.from([0]));
    }
  }
  return Buffer.concat(buffers);
}

interface AggregateState {
  count: number;
  recordTypeCounts: Record<DataGoPortableContractRecordType, number>;
  payloadHash: ReturnType<typeof createHash>;
  observationHash: ReturnType<typeof createHash>;
  previous: Pick<
    DataGoPortableContractObservation,
    "record_type" | "external_id"
  > | null;
}

function aggregateState(): AggregateState {
  return {
    count: 0,
    recordTypeCounts: {
      DATA_GO_KR_API_CONTRACT: 0,
      DATA_GO_KR_API_OPERATION: 0,
      DATA_GO_KR_API_LINK: 0,
      DATA_GO_KR_API_CONTRACT_BLOCKER: 0,
    },
    payloadHash: createHash("sha256").update("["),
    observationHash: createHash("sha256").update("["),
    previous: null,
  };
}

function addAggregateObservation(
  state: AggregateState,
  item: DataGoPortableContractObservation,
): void {
  if (state.previous !== null) {
    const comparison = compareObservations(state.previous, item);
    if (comparison > 0) {
      throw new Error("portable contract observations are not deterministically ordered");
    }
    if (
      state.previous.record_type === item.record_type &&
      state.previous.external_id === item.external_id
    ) {
      throw new Error(
        `duplicate portable contract observation key: ${item.record_type}\0${item.external_id}`,
      );
    }
  }
  const separator = state.count === 0 ? "" : ",";
  state.payloadHash.update(separator).update(
    canonicalJson({
      record_type: item.record_type,
      external_id: item.external_id,
      payload_sha256: item.payload_sha256,
    }),
  );
  state.observationHash.update(separator).update(
    canonicalJson({
      record_type: item.record_type,
      external_id: item.external_id,
      payload_sha256: item.payload_sha256,
      observation_sha256: item.observation_sha256,
    }),
  );
  state.recordTypeCounts[item.record_type] += 1;
  state.count += 1;
  state.previous = {
    record_type: item.record_type,
    external_id: item.external_id,
  };
}

function finishManifest(
  state: AggregateState,
  artifactSha256: string,
  byteLength: number,
): DataGoPortableContractExportManifest {
  if (state.count === 0) {
    throw new Error("portable contract export must contain at least one observation");
  }
  return {
    schema_version: DATA_GO_PORTABLE_CONTRACT_MANIFEST_SCHEMA_VERSION,
    artifact_schema_version: DATA_GO_PORTABLE_CONTRACT_SCHEMA_VERSION,
    source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
    media_type: "application/x-ndjson",
    filename: `${PORTABLE_FILENAME_PREFIX}${artifactSha256}.jsonl`,
    sha256: artifactSha256,
    byte_length: byteLength,
    observation_count: state.count,
    payload_aggregate_sha256: state.payloadHash.update("]").digest("hex"),
    observation_aggregate_sha256: state.observationHash.update("]").digest("hex"),
    record_type_counts: state.recordTypeCounts,
  };
}

function writeAll(descriptor: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("portable export write made no progress");
    offset += written;
  }
}

function hashFile(path: string): { sha256: string; byteLength: number } {
  const descriptor = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(DATA_GO_PORTABLE_IO_CHUNK_BYTES);
  const hash = createHash("sha256");
  let byteLength = 0;
  try {
    while (true) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
      byteLength += count;
    }
  } finally {
    closeSync(descriptor);
  }
  return { sha256: hash.digest("hex"), byteLength };
}

function observationFromRow(
  row: SnapshotObservationRow,
  runId: string,
  index: number,
): DataGoPortableContractObservation {
  const label = `snapshot member ${index} (${row.observation_id})`;
  if (row.source_id === null) {
    throw new Error(`${label} has no joined source observation`);
  }
  if (row.source_id !== DATA_GO_API_CONTRACT_SOURCE_ID) {
    throw new Error(
      `${label} source mismatch: ${row.source_id}/${DATA_GO_API_CONTRACT_SOURCE_ID}`,
    );
  }
  if (row.last_run_id !== runId) {
    throw new Error(
      `${label} no longer reflects run ${runId}; last_run_id=${row.last_run_id ?? "NULL"}`,
    );
  }
  const recordType = requiredNonEmptyString(row.record_type, `${label}.record_type`);
  if (!isRecordType(recordType)) {
    throw new Error(`${label}.record_type is unsupported: ${recordType}`);
  }
  const payloadJson = requiredNonEmptyString(row.payload_json, `${label}.payload_json`);
  let payloadValue: unknown;
  try {
    payloadValue = JSON.parse(payloadJson) as unknown;
  } catch (error) {
    throw new Error(
      `${label}.payload_json is invalid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const payload = record(payloadValue, `${label}.payload_json`);
  const storedPayloadSha256 = requiredNonEmptyString(
    row.payload_sha256,
    `${label}.payload_sha256`,
  );
  if (!SHA256_PATTERN.test(storedPayloadSha256)) {
    throw new Error(`${label}.payload_sha256 is not a lowercase SHA-256`);
  }
  const expectedPayloadSha256 = sha256(canonicalJson(payload));
  if (storedPayloadSha256 !== expectedPayloadSha256) {
    throw new Error(
      `${label} payload SHA-256 mismatch: ${storedPayloadSha256}/${expectedPayloadSha256}`,
    );
  }
  const title = requiredString(row.title, `${label}.title`);
  const description = requiredString(row.description, `${label}.description`);
  const classification = requiredString(row.classification, `${label}.classification`);
  const providerCode = requiredString(row.provider_code, `${label}.provider_code`);
  const providerName = requiredString(row.provider_name, `${label}.provider_name`);
  const landingUrl = requiredString(row.landing_url, `${label}.landing_url`);
  const computedObservationSha256 = observationSha256({
    title,
    description,
    classification,
    providerCode,
    providerName,
    landingUrl,
    payloadSha256: storedPayloadSha256,
  });
  if (
    row.observation_sha256 !== undefined &&
    row.observation_sha256 !== null &&
    row.observation_sha256 !== computedObservationSha256
  ) {
    throw new Error(
      `${label} observation SHA-256 mismatch: ${row.observation_sha256}/${computedObservationSha256}`,
    );
  }
  return validatePortableObservation(
    {
      schema_version: DATA_GO_PORTABLE_CONTRACT_SCHEMA_VERSION,
      source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
      external_id: requiredNonEmptyString(row.external_id, `${label}.external_id`),
      record_type: recordType,
      title,
      description,
      classification,
      provider_code: providerCode,
      provider_name: providerName,
      landing_url: landingUrl,
      payload_sha256: storedPayloadSha256,
      observation_sha256: computedObservationSha256,
      payload,
    },
    label,
  );
}

interface SnapshotSortKeyRow {
  observation_id: string;
}

function* iterateCanonicalRunObservations(
  database: DatabaseSync,
  runId: string,
): IterableIterator<SnapshotObservationRow> {
  const expectedMemberCount = Number(
    database
      .prepare(
        `SELECT COUNT(*) AS count FROM source_snapshot_member WHERE run_id = ?`,
      )
      .get(runId)?.count ?? -1,
  );
  const duplicate = database
    .prepare(
      `SELECT observation_id
       FROM source_snapshot_member
       WHERE run_id = ?
       GROUP BY observation_id
       HAVING COUNT(*) > 1
       LIMIT 1`,
    )
    .get(runId) as { observation_id: string } | undefined;
  if (duplicate !== undefined) {
    throw new Error(`duplicate snapshot observation ID: ${duplicate.observation_id}`);
  }
  const sortFunction = "data_go_portable_natural_sort_key";
  database.function(sortFunction, { deterministic: true }, (value: unknown) => {
    if (typeof value !== "string") return Buffer.alloc(0);
    return naturalAsciiSortKey(value);
  });
  const sortedKeys = database
    .prepare(
      `SELECT member.observation_id
       FROM source_snapshot_member AS member
       LEFT JOIN source_observation AS observation
         ON observation.observation_id = member.observation_id
       WHERE member.run_id = ?
       ORDER BY observation.record_type,
                ${sortFunction}(observation.external_id),
                observation.external_id,
                member.observation_id`,
    )
    .iterate(runId) as IterableIterator<SnapshotSortKeyRow>;
  const selectObservation = database.prepare(
    `SELECT observation_id, source_id, external_id, record_type, title,
            description, classification, provider_code, provider_name,
            landing_url, payload_json, payload_sha256, last_run_id
     FROM source_observation
     WHERE observation_id = ?`,
  );
  let index = 0;
  for (const key of sortedKeys) {
    index += 1;
    const row = selectObservation.get(key.observation_id) as
      | SnapshotObservationRow
      | undefined;
    const exactRow: SnapshotObservationRow = row ?? {
      observation_id: key.observation_id,
      source_id: null,
      external_id: null,
      record_type: null,
      title: null,
      description: null,
      classification: null,
      provider_code: null,
      provider_name: null,
      landing_url: null,
      payload_json: null,
      payload_sha256: null,
      observation_sha256: null,
      last_run_id: null,
    };
    yield exactRow;
  }
  if (index !== expectedMemberCount) {
    throw new Error(
      `snapshot membership count mismatch: ${index}/${expectedMemberCount}`,
    );
  }
}

function streamRunToDescriptor(
  database: DatabaseSync,
  runId: string,
  descriptor: number,
  outputByteBudget?: { consume(byteLength: number): void },
): {
  artifactSha256: string;
  byteLength: number;
  aggregates: AggregateState;
  maxRecordByteLength: number;
} {
  const run = database
    .prepare(`SELECT source_id, status FROM crawl_run WHERE run_id = ?`)
    .get(runId) as { source_id: string; status: string } | undefined;
  if (run === undefined) throw new Error(`contract crawl run does not exist: ${runId}`);
  if (run.source_id !== DATA_GO_API_CONTRACT_SOURCE_ID) {
    throw new Error(
      `crawl run source mismatch: ${run.source_id}/${DATA_GO_API_CONTRACT_SOURCE_ID}`,
    );
  }
  if (
    run.status !== "RUNNING" &&
    run.status !== "COMPLETE" &&
    run.status !== "PARTIAL"
  ) {
    throw new Error(`contract crawl run is not exportable: ${runId}/${run.status}`);
  }
  const rows: Iterable<SnapshotObservationRow> =
    run.status === "RUNNING"
      ? iterateDataGoApiContractStagedObservations(database, runId)
      : iterateCanonicalRunObservations(database, runId);
  if (run.status !== "RUNNING") {
    const stagedCount = Number(
      database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM data_go_api_contract_run_staging
           WHERE run_id = ?`,
        )
        .get(runId)?.count ?? -1,
    );
    if (stagedCount !== 0) {
      throw new Error(
        `terminal contract run still has staged observations: ${runId}/${stagedCount}`,
      );
    }
  }
  const artifactHash = createHash("sha256");
  const aggregates = aggregateState();
  let byteLength = 0;
  let maxRecordByteLength = 0;
  let index = 0;
  for (const row of rows) {
    index += 1;
    const observation = observationFromRow(row, runId, index);
    addAggregateObservation(aggregates, observation);
    const bytes = Buffer.from(`${canonicalJson(observation)}\n`, "utf8");
    outputByteBudget?.consume(bytes.length);
    writeAll(descriptor, bytes);
    artifactHash.update(bytes);
    byteLength += bytes.length;
    maxRecordByteLength = Math.max(maxRecordByteLength, bytes.length - 1);
  }
  return {
    artifactSha256: artifactHash.digest("hex"),
    byteLength,
    aggregates,
    maxRecordByteLength,
  };
}

/**
 * Exports an immutable, DB-independent contract bundle for exactly one crawl
 * run. It intentionally rejects old snapshot memberships whose mutable
 * source_observation row has since been reused by a later run; export each run
 * during its own finalization instead of reconstructing history from current
 * rows.
 */
export function exportDataGoApiContractsPortable(
  database: DatabaseSync,
  runId: string,
  exportDirectory: string,
  options: DataGoPortableContractExportOptions = {},
): DataGoPortableContractExportResult {
  const exactRunId = requiredNonEmptyString(runId, "runId");
  const directory = resolve(exportDirectory);
  mkdirSync(directory, { recursive: true });
  const temporaryPath = resolve(
    directory,
    `.${PORTABLE_FILENAME_PREFIX}${process.pid}.${randomUUID()}.tmp`,
  );
  let descriptor: number | null = null;
  try {
    descriptor = openSync(temporaryPath, "wx", 0o600);
    const streamed = streamRunToDescriptor(
      database,
      exactRunId,
      descriptor,
      options.outputByteBudget,
    );
    const manifest = finishManifest(
      streamed.aggregates,
      streamed.artifactSha256,
      streamed.byteLength,
    );
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    const absolutePath = resolve(directory, manifest.filename);
    if (existsSync(absolutePath)) {
      const existing = hashFile(absolutePath);
      if (
        existing.byteLength !== manifest.byte_length ||
        existing.sha256 !== manifest.sha256
      ) {
        throw new Error(
          `content-addressed export path contains different bytes: ${absolutePath}`,
        );
      }
      unlinkSync(temporaryPath);
    } else {
      try {
        renameSync(temporaryPath, absolutePath);
      } catch (error) {
        if (!existsSync(absolutePath)) throw error;
        const existing = hashFile(absolutePath);
        if (
          existing.byteLength !== manifest.byte_length ||
          existing.sha256 !== manifest.sha256
        ) {
          throw new Error(
            `content-addressed export path contains different bytes: ${absolutePath}`,
          );
        }
        unlinkSync(temporaryPath);
      }
    }
    const written = statSync(absolutePath);
    if (written.size !== manifest.byte_length) {
      throw new Error(
        `portable export byte-length mismatch after publish: ${written.size}/${manifest.byte_length}`,
      );
    }
    return {
      run_id: exactRunId,
      absolute_path: absolutePath,
      manifest,
      streaming_statistics: {
        io_chunk_byte_length: DATA_GO_PORTABLE_IO_CHUNK_BYTES,
        peak_database_observations_in_memory: 1,
        max_record_byte_length: streamed.maxRecordByteLength,
      },
    };
  } catch (error) {
    if (descriptor !== null) closeSync(descriptor);
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
}

function scanPortableFile(
  path: string,
  collect: boolean,
  visit?: (
    observation: Readonly<DataGoPortableContractObservation>,
    oneBasedLine: number,
  ) => void,
): {
  observations: DataGoPortableContractObservation[];
  verification: DataGoPortableContractVerificationResult;
} {
  const descriptor = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(DATA_GO_PORTABLE_IO_CHUNK_BYTES);
  const artifactHash = createHash("sha256");
  const aggregates = aggregateState();
  const observations: DataGoPortableContractObservation[] = [];
  const pendingParts: Buffer[] = [];
  let pendingLength = 0;
  let byteLength = 0;
  let lineNumber = 0;
  let maxRecordByteLength = 0;
  let lastByteWasLf = false;

  const processLine = (lineBytes: Buffer): void => {
    lineNumber += 1;
    if (lineBytes.length === 0) {
      throw new Error("portable export contains an empty JSONL record");
    }
    maxRecordByteLength = Math.max(maxRecordByteLength, lineBytes.length);
    let line: string;
    try {
      line = new TextDecoder("utf-8", { fatal: true }).decode(lineBytes);
    } catch (error) {
      throw new Error(
        `portable export line ${lineNumber} is not valid UTF-8: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch (error) {
      throw new Error(
        `portable export line ${lineNumber} is invalid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const observation = validatePortableObservation(
      value,
      `portable export line ${lineNumber}`,
    );
    if (line !== canonicalJson(observation)) {
      throw new Error(`portable export line ${lineNumber} is not canonical JSON`);
    }
    addAggregateObservation(aggregates, observation);
    visit?.(observation, lineNumber);
    if (collect) observations.push(observation);
  };

  try {
    while (true) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      const chunk = buffer.subarray(0, count);
      artifactHash.update(chunk);
      byteLength += count;
      if (chunk.includes(0x0d)) {
        throw new Error("portable export must use LF lines and one final newline");
      }
      lastByteWasLf = chunk[count - 1] === 0x0a;
      let start = 0;
      for (let index = 0; index < count; index += 1) {
        if (chunk[index] !== 0x0a) continue;
        const segment = chunk.subarray(start, index);
        let lineBytes: Buffer;
        if (pendingLength === 0) {
          lineBytes = segment;
        } else {
          if (segment.length > 0) {
            pendingParts.push(Buffer.from(segment));
            pendingLength += segment.length;
          }
          lineBytes = Buffer.concat(pendingParts, pendingLength);
        }
        processLine(lineBytes);
        pendingParts.length = 0;
        pendingLength = 0;
        start = index + 1;
      }
      if (start < count) {
        const remainder = Buffer.from(chunk.subarray(start, count));
        pendingParts.push(remainder);
        pendingLength += remainder.length;
      }
    }
  } finally {
    closeSync(descriptor);
  }
  if (!lastByteWasLf || pendingLength !== 0) {
    throw new Error("portable export must use LF lines and one final newline");
  }
  const digest = artifactHash.digest("hex");
  const expectedFilename = `${PORTABLE_FILENAME_PREFIX}${digest}.jsonl`;
  if (basename(path) !== expectedFilename) {
    throw new Error(
      `portable export content-address mismatch: ${basename(path)}/${expectedFilename}`,
    );
  }
  const manifest = finishManifest(aggregates, digest, byteLength);
  return {
    observations,
    verification: {
      manifest,
      streaming_statistics: {
        io_chunk_byte_length: DATA_GO_PORTABLE_IO_CHUNK_BYTES,
        max_record_byte_length: maxRecordByteLength,
      },
    },
  };
}

/** Verifies a content-addressed export with fixed-size I/O and no observation array. */
export function verifyDataGoApiContractsPortable(
  path: string,
): DataGoPortableContractVerificationResult {
  return scanPortableFile(path, false).verification;
}

/**
 * Fully verifies the content-addressed portable export while exposing one
 * validated observation at a time. The visitor must retain only bounded
 * derived state; the scanner itself never materializes the observation set.
 */
export function visitDataGoApiContractsPortable(
  path: string,
  visit: (
    observation: Readonly<DataGoPortableContractObservation>,
    oneBasedLine: number,
  ) => void,
): DataGoPortableContractVerificationResult {
  return scanPortableFile(path, false, visit).verification;
}

/**
 * Reads and fully verifies a portable export. The byte stream is bounded, but
 * this compatibility API intentionally materializes observations for callers
 * that request them; use verifyDataGoApiContractsPortable for O(1)-record
 * verification.
 */
export function readDataGoApiContractsPortable(
  path: string,
): {
  observations: DataGoPortableContractObservation[];
  manifest: DataGoPortableContractExportManifest;
} {
  const scanned = scanPortableFile(path, true);
  return {
    observations: scanned.observations,
    manifest: scanned.verification.manifest,
  };
}
