import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";

import {
  Headers as UndiciHeaders,
  fetch as undiciFetch,
  type Dispatcher,
  type Response as UndiciResponse,
} from "undici";

import {
  collectDataGoApiContracts,
  DATA_GO_API_CONTRACT_SOURCE_ID,
  DATA_GO_API_EXPECTED_TOTAL,
  DATA_GO_API_PAGE_TEMPLATE,
  DATA_GO_LEGACY_OPERATION_URL,
  type DataGoApiCollectorAudit,
  type DataGoApiCollectorOptions,
  type DataGoEvidenceKind,
  type DataGoEvidenceSink,
  type DataGoHttpClient,
  type DataGoRawEvidenceRecord,
} from "./data-go-api-contracts-collector-lib.js";
import {
  assertExpectedMetadataApiCount,
  buildDataGoMetadataParentProvenance,
  DATA_GO_API_CONTRACT_PERSISTENCE_SCHEMA_VERSION,
  DATA_GO_API_RECONCILIATION_METRIC_NAMES,
  DataGoApiContractRunStore,
  finalizeDataGoApiContractRun,
  iterateDataGoApiContractStagedObservations,
  loadDataGoApiMetadataRows,
  persistDataGoRawArtifacts,
  readDataGoApiContractRunPublicationState,
  runDataGoApiContractStorageTransaction,
  upsertDataGoApiContractSource,
  upsertDataGoApiCountReconciliations,
  type DataGoApiContractRunFinalization,
  type DataGoContractPersistCounts,
  type DataGoMetadataParentProvenance,
  type DataGoRawArtifact,
  type DataGoApiContractStorageGuardContext,
  type DataGoApiContractStorageGuardOptions,
} from "./data-go-api-contracts-store.js";
import { canonicalJson } from "./data-go-api-contracts-lib.js";
import {
  assertDataGoDatabaseGrowthBudget,
  assertDataGoDiskBudget,
  assertDataGoInFlightResponseBudget,
  dataGoDatabaseGrowthEvidence,
  dataGoEmergencyFailureReportAllowanceBytes,
  dataGoSqliteCommitAllowance,
  dataGoSqliteMaximumWorkingAllowance,
  DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES,
  DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES,
  DATA_GO_RESOURCE_BUDGET_DEFAULTS,
  DataGoFreeDiskGuard,
  DataGoPublicationCapacityCoordinator,
  DataGoResourceBudgetExceededError,
  DataGoRunByteBudget,
  readDataGoDatabaseStorageSnapshot,
  type DataGoDatabaseStorageSnapshot,
  type DataGoDiskBudgetPlan,
  type DataGoPublicationCapacityReservation,
  type DataGoSqliteCommitAllowance,
} from "./data-go-api-contract-resource-budget.js";
import {
  prepareDataGoContractPublishJournal,
  recoverDataGoContractPublishJournal,
  type DataGoContractPublishJournal,
} from "./data-go-api-contract-publish-journal.js";
import {
  dataGoApiContractFinalizationReceiptPath,
  writeDataGoApiContractFinalizationReceipt,
} from "./data-go-api-contract-finalization-receipt.js";
import { exportDataGoApiContractsPortable } from "./export-data-go-api-contracts-portable-lib.js";
import { writeDataGoNormalizedContractSnapshot } from "./write-data-go-normalized-contract-snapshot.js";
import {
  assertPublicDataGoContractTarget,
  createPinnedDataGoDispatcher,
  type DataGoHostResolver,
  type ValidatedDataGoContractTarget,
} from "./data-go-http-security.js";
import {
  compactTimestamp,
  defaultDatabasePath,
  openInventoryDatabase,
  repositoryRoot,
  utcNow,
} from "./db.js";

const COLLECTOR_VERSION = "data-go-api-contracts-collector-v6";
const PARSER_VERSION = "data-go-api-contracts-parser-v8";

interface Config {
  epochId: string;
  databasePath: string | null;
  options: DataGoApiCollectorOptions;
  maxResponseBytes: number;
  maxTotalResponseBytes: number;
  maxRawEvidenceBytes: number;
  maxDerivedArtifactBytes: number;
  maxDatabaseGrowthBytes: number;
  publicationControlAllowanceBytes: number;
  emergencyFailureAllowanceBytes: number;
  minimumFreeDiskBytes: number;
  inFlightMemoryMultiplier: number;
  maxInFlightResponseBytes: number;
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function optionalPositiveIntegerEnv(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function loadConfig(): Config {
  const concurrency = positiveIntegerEnv("DATA_GO_API_CONTRACT_CONCURRENCY", 8);
  const maxResponseBytes = positiveIntegerEnv(
    "DATA_GO_API_CONTRACT_MAX_RESPONSE_BYTES",
    32 * 1024 * 1024,
  );
  const maxInFlightResponseBytes = positiveIntegerEnv(
    "DATA_GO_API_CONTRACT_MAX_IN_FLIGHT_RESPONSE_BYTES",
    DATA_GO_RESOURCE_BUDGET_DEFAULTS.maxInFlightResponseBytes,
  );
  const inFlightMemoryMultiplier = positiveIntegerEnv(
    "DATA_GO_API_CONTRACT_IN_FLIGHT_MEMORY_MULTIPLIER",
    DATA_GO_RESOURCE_BUDGET_DEFAULTS.inFlightMemoryMultiplier,
  );
  assertDataGoInFlightResponseBudget({
    concurrency,
    maxResponseBytes,
    memoryMultiplier: inFlightMemoryMultiplier,
    maxInFlightResponseBytes,
  });
  return {
    epochId: process.env.CENSUS_EPOCH_ID ?? "kr-public-data-2026-07-18",
    databasePath: process.env.DATA_GO_API_CONTRACT_DATABASE?.trim() || null,
    options: {
      expectedApiCount: DATA_GO_API_EXPECTED_TOTAL,
      concurrency,
      retries: positiveIntegerEnv("DATA_GO_API_CONTRACT_RETRIES", 4),
      timeoutMs: positiveIntegerEnv("DATA_GO_API_CONTRACT_TIMEOUT_MS", 45_000),
      maxApis: optionalPositiveIntegerEnv("DATA_GO_API_CONTRACT_MAX_APIS"),
    },
    maxResponseBytes,
    maxTotalResponseBytes: positiveIntegerEnv(
      "DATA_GO_API_CONTRACT_MAX_TOTAL_RESPONSE_BYTES",
      DATA_GO_RESOURCE_BUDGET_DEFAULTS.maxTotalResponseBytes,
    ),
    maxRawEvidenceBytes: positiveIntegerEnv(
      "DATA_GO_API_CONTRACT_MAX_RAW_EVIDENCE_BYTES",
      DATA_GO_RESOURCE_BUDGET_DEFAULTS.maxRawEvidenceBytes,
    ),
    maxDerivedArtifactBytes: positiveIntegerEnv(
      "DATA_GO_API_CONTRACT_MAX_DERIVED_ARTIFACT_BYTES",
      DATA_GO_RESOURCE_BUDGET_DEFAULTS.maxDerivedArtifactBytes,
    ),
    maxDatabaseGrowthBytes: positiveIntegerEnv(
      "DATA_GO_API_CONTRACT_MAX_DATABASE_GROWTH_BYTES",
      DATA_GO_RESOURCE_BUDGET_DEFAULTS.maxDatabaseGrowthBytes,
    ),
    publicationControlAllowanceBytes: positiveIntegerEnv(
      "DATA_GO_API_CONTRACT_PUBLICATION_CONTROL_ALLOWANCE_BYTES",
      DATA_GO_RESOURCE_BUDGET_DEFAULTS.publicationControlAllowanceBytes,
    ),
    emergencyFailureAllowanceBytes: positiveIntegerEnv(
      "DATA_GO_API_CONTRACT_EMERGENCY_FAILURE_ALLOWANCE_BYTES",
      DATA_GO_RESOURCE_BUDGET_DEFAULTS.emergencyFailureAllowanceBytes,
    ),
    minimumFreeDiskBytes: positiveIntegerEnv(
      "DATA_GO_API_CONTRACT_MIN_FREE_DISK_BYTES",
      DATA_GO_RESOURCE_BUDGET_DEFAULTS.minimumFreeDiskBytes,
    ),
    inFlightMemoryMultiplier,
    maxInFlightResponseBytes,
  };
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function sha256File(path: string): Promise<string> {
  const digest = createHash("sha256");
  const input = createReadStream(path);
  for await (const chunk of input) digest.update(chunk as Buffer);
  return digest.digest("hex");
}

export async function boundedResponseText(
  response: Pick<UndiciResponse, "body" | "headers">,
  maxResponseBytes: number,
  runByteBudget?: DataGoRunByteBudget,
): Promise<string> {
  const declaredHeader = response.headers.get("content-length");
  const declaredLength = declaredHeader === null ? null : Number(declaredHeader);
  if (
    declaredLength !== null &&
    Number.isFinite(declaredLength) &&
    declaredLength > maxResponseBytes
  ) {
    await response.body?.cancel("declared response too large").catch(() => undefined);
    throw new Error(
      `response Content-Length ${declaredLength} exceeds ${maxResponseBytes}`,
    );
  }
  if (
    declaredLength !== null &&
    Number.isSafeInteger(declaredLength) &&
    declaredLength >= 0 &&
    runByteBudget !== undefined &&
    declaredLength > runByteBudget.snapshot().remaining_bytes
  ) {
    await response.body?.cancel("run response budget exhausted").catch(() => undefined);
    runByteBudget.consume(declaredLength);
  }
  if (!response.body) return "";
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      runByteBudget?.consume(value.byteLength);
      byteLength += value.byteLength;
      if (byteLength > maxResponseBytes) {
        await reader.cancel("response too large").catch(() => undefined);
        throw new Error(`response body exceeds ${maxResponseBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

const SENSITIVE_REDIRECT_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "cookie2",
  "x-api-key",
  "api-key",
  "service-key",
  "servicekey",
  "x-auth-token",
  "referer",
] as const;

export interface DataGoHttpTransportDependencies {
  resolveHost?: DataGoHostResolver;
  fetchImpl?: typeof undiciFetch;
  createDispatcher?: (
    validated: ValidatedDataGoContractTarget,
  ) => Dispatcher;
}

export function createHttpClient(
  maxResponseBytes: number,
  dependencies: DataGoHttpTransportDependencies = {},
  runByteBudget?: DataGoRunByteBudget,
): DataGoHttpClient {
  const fetchImpl = dependencies.fetchImpl ?? undiciFetch;
  const dispatcherFactory =
    dependencies.createDispatcher ?? createPinnedDataGoDispatcher;
  return async (request, signal) => {
    let target = new URL(request.url);
    const headers = new UndiciHeaders(request.headers);
    headers.set(
      "user-agent",
      "korea-public-data-census/0.1 (+data.go.kr API contract enumeration)",
    );
    // The request URL, not caller-controlled metadata, owns HTTP Host. This also
    // keeps Host aligned with the hostname used for TLS SNI/certificate checks.
    headers.delete("host");
    let method: "GET" | "POST" = request.method;
    let body = request.form
      ? new URLSearchParams(Object.entries(request.form)).toString()
      : undefined;
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      const validated = await assertPublicDataGoContractTarget(
        target,
        signal,
        dependencies.resolveHost,
      );
      const dispatcher = dispatcherFactory(validated);
      try {
        const response = await fetchImpl(target, {
          method,
          headers,
          body,
          signal,
          redirect: "manual",
          dispatcher,
        });
        if (response.status < 300 || response.status >= 400) {
          return {
            url: response.url,
            status: response.status,
            contentType:
              response.headers.get("content-type") ?? "application/octet-stream",
            body: await boundedResponseText(
              response,
              maxResponseBytes,
              runByteBudget,
            ),
            fetchedAt: utcNow(),
          };
        }
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location) {
          throw new Error(
            `contract redirect ${response.status} omitted Location: ${target}`,
          );
        }
        if (redirectCount === 5) {
          throw new Error(`contract redirect limit exceeded: ${request.url}`);
        }
        const nextTarget = new URL(location, target);
        if (target.protocol === "https:" && nextTarget.protocol === "http:") {
          throw new Error(
            `contract redirect attempted HTTPS downgrade: ${target} -> ${nextTarget}`,
          );
        }
        if (target.origin !== nextTarget.origin) {
          for (const header of SENSITIVE_REDIRECT_HEADERS) headers.delete(header);
        }
        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) && method === "POST")
        ) {
          method = "GET";
          body = undefined;
          headers.delete("content-type");
          headers.delete("content-length");
        }
        target = nextTarget;
      } finally {
        // One dispatcher per hop prevents a later request from reusing this vetted
        // address set for a different DNS observation or redirect target.
        await dispatcher.destroy();
      }
    }
    throw new Error(`unreachable contract redirect state: ${request.url}`);
  };
}

export interface DataGoRawEvidenceCloseFailure {
  evidence_kind: DataGoEvidenceKind | "ROUTER";
  error: string;
}

export interface DataGoRawEvidenceCloseResult {
  artifacts: DataGoRawArtifact[];
  failures: DataGoRawEvidenceCloseFailure[];
}

export interface DataGoRawEvidenceBundleLike {
  write(record: DataGoRawEvidenceRecord): Promise<void>;
  close(): Promise<DataGoRawArtifact>;
}

function closeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

export async function settleDataGoRawEvidenceBundles(
  bundles: Readonly<Record<DataGoEvidenceKind, DataGoRawEvidenceBundleLike>>,
): Promise<DataGoRawEvidenceCloseResult> {
  const entries = Object.entries(bundles) as Array<
    [DataGoEvidenceKind, DataGoRawEvidenceBundleLike]
  >;
  const settled = await Promise.allSettled(
    entries.map(([_evidenceKind, bundle]) => bundle.close()),
  );
  const artifacts: DataGoRawArtifact[] = [];
  const failures: DataGoRawEvidenceCloseFailure[] = [];
  for (const [index, result] of settled.entries()) {
    const evidenceKind = entries[index]?.[0];
    if (evidenceKind === undefined) {
      throw new Error(`raw evidence close result lost bundle identity at ${index}`);
    }
    if (result.status === "fulfilled") {
      artifacts.push(result.value);
    } else {
      failures.push({
        evidence_kind: evidenceKind,
        error: closeErrorMessage(result.reason),
      });
    }
  }
  return { artifacts, failures };
}

export class RawEvidenceBundle implements DataGoRawEvidenceBundleLike {
  private readonly gzip = createGzip({ level: 9 });
  private readonly output;
  private readonly pipelineOutcome: Promise<{ error: unknown | null }>;
  private queue: Promise<void> = Promise.resolve();
  private closePromise: Promise<DataGoRawArtifact> | null = null;
  private rowCount = 0;
  private closed = false;

  constructor(
    private readonly filePath: string,
    private readonly officialUrl: string,
    private readonly localPath: string,
    private readonly runByteBudget?: DataGoRunByteBudget,
    private readonly diskGuard?: DataGoFreeDiskGuard,
  ) {
    this.output = createWriteStream(filePath);
    this.pipelineOutcome = pipeline(this.gzip, this.output).then(
      () => ({ error: null }),
      (error: unknown) => ({ error }),
    );
  }

  write(record: DataGoRawEvidenceRecord): Promise<void> {
    if (this.closed) throw new Error(`raw evidence bundle is closed: ${this.filePath}`);
    const line = Buffer.from(
      `${JSON.stringify({
        evidence_kind: record.evidenceKind,
        api_id: record.apiId,
        api_type: record.apiType,
        operation_sequence: record.operationSequence,
        request: {
          url: record.request.url,
          method: record.request.method,
          headers: record.request.headers,
          form: record.request.form,
        },
        attempt: record.attempt,
        response:
          record.response === null
            ? null
            : {
                url: record.response.url,
                fetched_at: record.response.fetchedAt,
                http_status: record.response.status,
                content_type: record.response.contentType,
                body: record.response.body,
              },
        response_sha256: record.responseSha256,
        validation_error: record.validationError,
        transport_error: record.transportError,
      })}\n`,
      "utf8",
    );
    this.runByteBudget?.consume(line.byteLength);
    this.diskGuard?.reserveWrite(line.byteLength);
    this.queue = this.queue.then(
      () =>
        new Promise<void>((resolvePromise, rejectPromise) => {
          const onError = (error: Error) => {
            cleanup();
            rejectPromise(error);
          };
          const onDrain = () => {
            cleanup();
            this.rowCount += 1;
            resolvePromise();
          };
          const onClose = () => {
            cleanup();
            rejectPromise(new Error(`raw evidence stream closed: ${this.filePath}`));
          };
          const cleanup = () => {
            this.gzip.off("error", onError);
            this.gzip.off("drain", onDrain);
            this.gzip.off("close", onClose);
          };
          this.gzip.once("error", onError);
          this.gzip.once("close", onClose);
          try {
            if (this.gzip.write(line)) {
              cleanup();
              this.rowCount += 1;
              resolvePromise();
            } else {
              this.gzip.once("drain", onDrain);
            }
          } catch (error) {
            cleanup();
            rejectPromise(error);
          }
        }),
    );
    return this.queue;
  }

  close(): Promise<DataGoRawArtifact> {
    this.closePromise ??= this.closeOnce();
    return this.closePromise;
  }

  private async closeOnce(): Promise<DataGoRawArtifact> {
    this.closed = true;
    let queueError: unknown | null = null;
    try {
      await this.queue;
    } catch (error) {
      queueError = error;
    }
    if (!this.gzip.destroyed && !this.gzip.writableEnded) {
      if (queueError === null) {
        this.gzip.end();
      } else {
        this.gzip.destroy(
          queueError instanceof Error
            ? queueError
            : new Error(String(queueError)),
        );
      }
    }
    const pipelineResult = await this.pipelineOutcome;
    if (queueError !== null) throw queueError;
    if (pipelineResult.error !== null) throw pipelineResult.error;
    return {
      officialUrl: this.officialUrl,
      localPath: this.localPath,
      fetchedAt: utcNow(),
      mimeType: "application/gzip; profile=raw-http-jsonl",
      byteLength: statSync(this.filePath).size,
      sha256: await sha256File(this.filePath),
      rowCount: this.rowCount,
    };
  }
}

export class EvidenceRouter implements DataGoEvidenceSink {
  private readonly bundles: Record<
    DataGoEvidenceKind,
    DataGoRawEvidenceBundleLike
  >;
  private closePromise: Promise<DataGoRawEvidenceCloseResult> | null = null;

  constructor(
    runDirectory: string,
    bundles?: Record<DataGoEvidenceKind, DataGoRawEvidenceBundleLike>,
    runByteBudget?: DataGoRunByteBudget,
    diskGuard?: DataGoFreeDiskGuard,
  ) {
    if (bundles !== undefined) {
      this.bundles = bundles;
      return;
    }
    const pagePath = resolve(runDirectory, "openapi-pages.jsonl.gz");
    const legacyPath = resolve(runDirectory, "legacy-operation-fragments.jsonl.gz");
    const swaggerPath = resolve(runDirectory, "external-swagger.jsonl.gz");
    this.bundles = {
      OPENAPI_PAGE: new RawEvidenceBundle(
        pagePath,
        DATA_GO_API_PAGE_TEMPLATE,
        relative(repositoryRoot, pagePath).replaceAll("\\", "/"),
        runByteBudget,
        diskGuard,
      ),
      LEGACY_OPERATION_FRAGMENT: new RawEvidenceBundle(
        legacyPath,
        DATA_GO_LEGACY_OPERATION_URL,
        relative(repositoryRoot, legacyPath).replaceAll("\\", "/"),
        runByteBudget,
        diskGuard,
      ),
      EXTERNAL_SWAGGER: new RawEvidenceBundle(
        swaggerPath,
        "https://www.data.go.kr/",
        relative(repositoryRoot, swaggerPath).replaceAll("\\", "/"),
        runByteBudget,
        diskGuard,
      ),
    };
  }

  write(record: DataGoRawEvidenceRecord): Promise<void> {
    return this.bundles[record.evidenceKind].write(record);
  }

  close(): Promise<DataGoRawEvidenceCloseResult> {
    this.closePromise ??= settleDataGoRawEvidenceBundles(this.bundles);
    return this.closePromise;
  }
}

/**
 * Writes one JSON artifact atomically. The exact encoded byte length is
 * charged before the temporary file is opened, so a rejected budget cannot
 * leave either a partial target or a temporary file behind.
 */
function encodeDataGoJson(value: unknown): Buffer {
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) {
    throw new Error("JSON artifact value is not serializable");
  }
  return Buffer.from(`${json}\n`, "utf8");
}

function writeDataGoBudgetedJsonBytes(
  path: string,
  bytes: Buffer,
  outputByteBudget?: DataGoRunByteBudget,
  diskGuard?: DataGoFreeDiskGuard,
): number {
  diskGuard?.reserveWrite(bytes.byteLength);
  outputByteBudget?.consume(bytes.byteLength);
  const temporaryPath = resolve(
    dirname(path),
    `.${path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let descriptor: number | null = null;
  try {
    descriptor = openSync(temporaryPath, "wx", 0o600);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporaryPath, path);
    let directoryDescriptor: number | null = null;
    try {
      directoryDescriptor = openSync(dirname(path), "r");
      fsyncSync(directoryDescriptor);
    } catch (error) {
      const code =
        error !== null && typeof error === "object" && "code" in error
          ? (error as { code?: unknown }).code
          : null;
      if (
        process.platform !== "win32" ||
        typeof code !== "string" ||
        !["EACCES", "EBADF", "EINVAL", "EISDIR", "ENOTSUP", "EPERM"].includes(code)
      ) {
        throw error;
      }
    } finally {
      if (directoryDescriptor !== null) closeSync(directoryDescriptor);
    }
  } catch (error) {
    if (descriptor !== null) closeSync(descriptor);
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
  return bytes.byteLength;
}

export function writeDataGoBudgetedJson(
  path: string,
  value: unknown,
  outputByteBudget?: DataGoRunByteBudget,
  diskGuard?: DataGoFreeDiskGuard,
): number {
  return writeDataGoBudgetedJsonBytes(
    path,
    encodeDataGoJson(value),
    outputByteBudget,
    diskGuard,
  );
}

export type DataGoFailureFinalizationFaultPoint =
  | "BEFORE_FAILED_UPDATE"
  | "AFTER_FAILED_UPDATE_BEFORE_COMMIT"
  | "AFTER_FAILED_COMMIT_BEFORE_REPORT";

export interface DataGoFailedRunTransitionValues {
  runId: string;
  finishedAt: string;
  fetchedCount: number | null;
  uniqueCount: number | null;
  newCount: number | null;
  changedCount: number | null;
  missingCount: number | null;
  notesJson: string;
}

function nullableNonNegativeInteger(
  value: number | null,
  label: string,
): void {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error(`${label} must be null or a non-negative safe integer`);
  }
}

/** Atomically changes exactly one still-RUNNING crawl into FAILED. */
export function transitionDataGoApiContractRunToFailed(
  database: DatabaseSync,
  values: DataGoFailedRunTransitionValues,
  faultInjector?: (point: DataGoFailureFinalizationFaultPoint) => void,
  storageGuardOptions: DataGoApiContractStorageGuardOptions = {},
): void {
  if (!values.runId || !values.finishedAt || !values.notesJson) {
    throw new Error("FAILED run transition identity/timestamp/notes are required");
  }
  for (const [label, value] of [
    ["fetchedCount", values.fetchedCount],
    ["uniqueCount", values.uniqueCount],
    ["newCount", values.newCount],
    ["changedCount", values.changedCount],
    ["missingCount", values.missingCount],
  ] as const) {
    nullableNonNegativeInteger(value, label);
  }
  JSON.parse(values.notesJson) as unknown;
  if (Buffer.byteLength(values.notesJson, "utf8") > 1024 * 1024) {
    throw new Error("FAILED run transition notes exceed the 1 MiB emergency cap");
  }

  runDataGoApiContractStorageTransaction(
    database,
    { phase: "FAIL_RUN", runId: values.runId },
    () => {
      faultInjector?.("BEFORE_FAILED_UPDATE");
      const update = database
        .prepare(
        `UPDATE crawl_run
         SET finished_at = ?, status = 'FAILED', fatal_error_count = 1,
             fetched_count = ?, unique_count = ?, new_count = ?,
             changed_count = ?, missing_count = ?, notes = ?
         WHERE run_id = ? AND status = 'RUNNING'`,
      )
        .run(
        values.finishedAt,
        values.fetchedCount,
        values.uniqueCount,
        values.newCount,
        values.changedCount,
        values.missingCount,
        values.notesJson,
        values.runId,
      );
      if (update.changes !== 1) {
        throw new Error(
          `failed-run transition updated ${update.changes} RUNNING rows`,
        );
      }
      faultInjector?.("AFTER_FAILED_UPDATE_BEFORE_COMMIT");
    },
    storageGuardOptions,
  );
}

export interface DataGoFailedRunFinalizationResult {
  database_status: "FAILED";
  report_written: boolean;
  report_error: string | null;
}

/**
 * The FAILED COMMIT is the durable boundary. Report faults are deliberately
 * downgraded to a result only after the database can no longer remain RUNNING.
 */
export async function commitDataGoFailedRunBeforeBestEffortReport(values: {
  database: DatabaseSync;
  transition: DataGoFailedRunTransitionValues;
  writeFailureReport: () => void | Promise<void>;
  faultInjector?: (point: DataGoFailureFinalizationFaultPoint) => void;
  storageGuardOptions?: DataGoApiContractStorageGuardOptions;
}): Promise<DataGoFailedRunFinalizationResult> {
  try {
    transitionDataGoApiContractRunToFailed(
      values.database,
      values.transition,
      values.faultInjector,
      values.storageGuardOptions,
    );
  } catch (error) {
    const durable = values.database
      .prepare(`SELECT status FROM crawl_run WHERE run_id = ?`)
      .get(values.transition.runId) as { status?: unknown } | undefined;
    if (durable?.status !== "FAILED") throw error;
    // COMMIT can be durable even when a post-COMMIT checkpoint/guard reports
    // an error. Never turn that exact durable state back into RUNNING.
  }
  try {
    values.faultInjector?.("AFTER_FAILED_COMMIT_BEFORE_REPORT");
    await values.writeFailureReport();
    return {
      database_status: "FAILED",
      report_written: true,
      report_error: null,
    };
  } catch (error) {
    return {
      database_status: "FAILED",
      report_written: false,
      report_error: closeErrorMessage(error),
    };
  }
}

export interface DataGoEmergencyFailureReportResult {
  mode: "FULL" | "MINIMAL";
  byte_length: number;
  full_report_error: string | null;
}

export interface DataGoBoundedFailureDiagnostic {
  sha256: string;
  byte_length: number;
  excerpt: string;
  truncated: boolean;
}

function utf8Prefix(value: string, maxBytes: number): string {
  let lower = 0;
  let upper = value.length;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maxBytes) {
      lower = middle;
    } else {
      upper = middle - 1;
    }
  }
  return value.slice(0, lower);
}

export function boundedDataGoFailureDiagnostic(
  error: unknown,
  maxExcerptBytes = 16 * 1024,
): DataGoBoundedFailureDiagnostic {
  if (!Number.isSafeInteger(maxExcerptBytes) || maxExcerptBytes <= 0) {
    throw new Error("maxExcerptBytes must be a positive safe integer");
  }
  const message = closeErrorMessage(error);
  const byteLength = Buffer.byteLength(message, "utf8");
  return {
    sha256: sha256(message),
    byte_length: byteLength,
    excerpt:
      byteLength <= maxExcerptBytes
        ? message
        : utf8Prefix(message, maxExcerptBytes),
    truncated: byteLength > maxExcerptBytes,
  };
}

/**
 * Uses only the pre-carved failure-report allowance. A fixed tail remains
 * untouched while the full report is attempted, so an atomic minimal report
 * can still identify an oversized or failed full write.
 */
export function writeDataGoEmergencyFailureReport(values: {
  path: string;
  fullReport: unknown;
  minimalReport: (fullReportError: string) => unknown;
  outputByteBudget: DataGoRunByteBudget;
  diskGuard: DataGoFreeDiskGuard;
}): DataGoEmergencyFailureReportResult {
  if (
    values.outputByteBudget.limitBytes <
    DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES
  ) {
    throw new Error("emergency failure-report budget is below its minimum");
  }
  const availableForFull =
    values.outputByteBudget.snapshot().remaining_bytes -
    DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES;
  let fullReportError = "FULL_FAILURE_REPORT_UNAVAILABLE";
  let fullReportBytes: Buffer | null = null;
  try {
    fullReportBytes = encodeDataGoJson(values.fullReport);
  } catch (error) {
    fullReportError =
      `FULL_FAILURE_REPORT_SERIALIZATION_FAILED:${closeErrorMessage(error)}`;
  }
  if (
    fullReportBytes !== null &&
    fullReportBytes.byteLength <= availableForFull
  ) {
    try {
      values.diskGuard.assertCapacity(fullReportBytes.byteLength);
      const byteLength = writeDataGoBudgetedJsonBytes(
        values.path,
        fullReportBytes,
        values.outputByteBudget,
        values.diskGuard,
      );
      return {
        mode: "FULL",
        byte_length: byteLength,
        full_report_error: null,
      };
    } catch (error) {
      fullReportError = `FULL_FAILURE_REPORT_WRITE_FAILED:${closeErrorMessage(error)}`;
    }
  } else if (fullReportBytes !== null) {
    fullReportError =
      `FULL_FAILURE_REPORT_TOO_LARGE:` +
      `${fullReportBytes.byteLength}>${availableForFull}`;
  }

  const minimalReport = values.minimalReport(fullReportError);
  const minimalReportBytes = encodeDataGoJson(minimalReport);
  if (
    minimalReportBytes.byteLength > DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES
  ) {
    throw new Error(
      `minimal failure report exceeds reserved bytes: ` +
        `${minimalReportBytes.byteLength}>` +
        `${DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES}`,
    );
  }
  values.diskGuard.assertCapacity(minimalReportBytes.byteLength);
  const written = writeDataGoBudgetedJsonBytes(
    values.path,
    minimalReportBytes,
    values.outputByteBudget,
    values.diskGuard,
  );
  return {
    mode: "MINIMAL",
    byte_length: written,
    full_report_error: fullReportError,
  };
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return value as number;
}

function sha256Value(value: unknown, label: string): string {
  const digest = stringValue(value, label);
  if (!/^[a-f0-9]{64}$/u.test(digest)) {
    throw new Error(`${label} must be a lowercase SHA-256 digest`);
  }
  return digest;
}

function parseCompleteAudit(value: unknown): DataGoApiCollectorAudit {
  const audit = objectValue(value, "recovery report.audit");
  if (audit.status !== "COMPLETE") {
    throw new Error("recovery report audit is not COMPLETE");
  }
  const integerFields = [
    "expectedApiCount",
    "metadataApiCount",
    "selectedApiCount",
    "rawOpenapiPageResponseCount",
    "terminalApiCount",
    "discoveredOperationCount",
    "parsedOperationCount",
    "completeOperationCount",
    "requestFieldCount",
    "responseFieldCount",
  ] as const;
  for (const field of integerFields) {
    nonNegativeInteger(audit[field], `recovery report.audit.${field}`);
  }
  if (
    audit.metadataIdsUnique !== true ||
    audit.metadataIdsExact !== true ||
    audit.expectedApiCount !== DATA_GO_API_EXPECTED_TOTAL ||
    audit.metadataApiCount !== DATA_GO_API_EXPECTED_TOTAL ||
    audit.selectedApiCount !== DATA_GO_API_EXPECTED_TOTAL ||
    audit.rawOpenapiPageResponseCount !== DATA_GO_API_EXPECTED_TOTAL ||
    audit.terminalApiCount !== DATA_GO_API_EXPECTED_TOTAL ||
    audit.discoveredOperationCount !== audit.parsedOperationCount ||
    audit.parsedOperationCount !== audit.completeOperationCount
  ) {
    throw new Error("recovery COMPLETE audit does not reconcile exactly");
  }
  objectValue(audit.stateCounts, "recovery report.audit.stateCounts");
  objectValue(audit.protocolCounts, "recovery report.audit.protocolCounts");
  objectValue(
    audit.authenticationLocationCounts,
    "recovery report.audit.authenticationLocationCounts",
  );
  if (!Array.isArray(audit.blockers) || !Array.isArray(audit.partialReasons)) {
    throw new Error("recovery report audit arrays are malformed");
  }
  for (const [index, value] of audit.blockers.entries()) {
    const blocker = objectValue(value, `recovery report.audit.blockers[${index}]`);
    if (blocker.blockingForComplete !== false) {
      throw new Error("recovery COMPLETE audit contains a blocking blocker");
    }
  }
  if (audit.partialReasons.length !== 0) {
    throw new Error("recovery COMPLETE audit contains partial reasons");
  }
  return audit as unknown as DataGoApiCollectorAudit;
}

function parsePersistence(value: unknown): DataGoContractPersistCounts {
  const persistence = objectValue(value, "recovery report.persistence");
  const fields = [
    "observationCount",
    "newCount",
    "changedCount",
    "reactivatedCount",
    "missingCount",
    "deactivatedCount",
  ] as const;
  for (const field of fields) {
    nonNegativeInteger(
      persistence[field],
      `recovery report.persistence.${field}`,
    );
  }
  const hasSchema = persistence.schemaVersion !== undefined;
  const hasRetained = persistence.retainedActiveUnseen !== undefined;
  if (hasSchema !== hasRetained) {
    throw new Error(
      "recovery persistence v2 schema and retained evidence must appear together",
    );
  }
  if (hasSchema) {
    if (
      persistence.schemaVersion !==
        DATA_GO_API_CONTRACT_PERSISTENCE_SCHEMA_VERSION
    ) {
      throw new Error("recovery persistence schema is unsupported");
    }
    const retained = objectValue(
      persistence.retainedActiveUnseen,
      "recovery report.persistence.retainedActiveUnseen",
    );
    const retainedCount = nonNegativeInteger(
      retained.count,
      "recovery persistence retained count",
    );
    sha256Value(
      retained.payloadAggregateSha256,
      "recovery persistence retained payload aggregate",
    );
    sha256Value(
      retained.observationAggregateSha256,
      "recovery persistence retained observation aggregate",
    );
    if (
      nonNegativeInteger(
        persistence.missingCount,
        "recovery persistence missing count",
      ) !==
      nonNegativeInteger(
        persistence.deactivatedCount,
        "recovery persistence deactivated count",
      ) + retainedCount
    ) {
      throw new Error("recovery persistence retained partition is inconsistent");
    }
    if (retainedCount !== 0) {
      throw new Error("recovery COMPLETE persistence cannot retain active unseen rows");
    }
  }
  return persistence as unknown as DataGoContractPersistCounts;
}

function rawEvidenceArtifactId(localPath: string): string {
  if (localPath.endsWith("/openapi-pages.jsonl.gz")) {
    return "raw-evidence-openapi-pages";
  }
  if (localPath.endsWith("/legacy-operation-fragments.jsonl.gz")) {
    return "raw-evidence-legacy-operation-fragments";
  }
  if (localPath.endsWith("/external-swagger.jsonl.gz")) {
    return "raw-evidence-external-swagger";
  }
  throw new Error(`unexpected raw evidence path: ${localPath}`);
}

export function finalizationFromPublishJournal(
  journal: Readonly<DataGoContractPublishJournal>,
  root = repositoryRoot,
): DataGoApiContractRunFinalization {
  const reportArtifact = journal.artifacts.find(
    (artifact) => artifact.role === "REPORT",
  );
  const runRegistryArtifact = journal.artifacts.find(
    (artifact) => artifact.role === "RUN_REGISTRY",
  );
  const portableArtifact = journal.artifacts.find(
    (artifact) => artifact.artifact_id === "portable-contract-jsonl",
  );
  const normalizedSnapshotArtifact = journal.artifacts.find(
    (artifact) => artifact.artifact_id === "normalized-contract-snapshot",
  );
  const expectedArtifactIds = new Set([
    "report",
    "run-registry",
    "portable-contract-jsonl",
    "normalized-contract-snapshot",
    "raw-evidence-openapi-pages",
    "raw-evidence-legacy-operation-fragments",
    "raw-evidence-external-swagger",
  ]);
  if (
    reportArtifact === undefined ||
    runRegistryArtifact === undefined ||
    portableArtifact === undefined ||
    normalizedSnapshotArtifact === undefined ||
    journal.artifacts.length !== expectedArtifactIds.size ||
    journal.artifacts.some(
      (artifact) => !expectedArtifactIds.has(artifact.artifact_id),
    )
  ) {
    throw new Error("publish journal artifact roles are not exact");
  }
  const report = objectValue(
    JSON.parse(readFileSync(resolve(root, reportArtifact.path), "utf8")),
    "recovery report",
  );
  if (
    report.run_id !== journal.run_id ||
    report.epoch_id !== journal.epoch_id ||
    report.source_id !== journal.source_id ||
    report.status !== "COMPLETE"
  ) {
    throw new Error("recovery report identity does not match publish journal");
  }
  const options = objectValue(report.options, "recovery report.options");
  if (options.maxApis !== null) {
    throw new Error("capped run cannot be recovered as a COMPLETE publication");
  }
  const audit = parseCompleteAudit(report.audit);
  const persistence = parsePersistence(report.persistence);
  const rawEvidence = objectValue(
    report.raw_evidence,
    "recovery report.raw_evidence",
  );
  const rawArtifacts = rawEvidence.artifacts;
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length !== 3) {
    throw new Error("recovery report raw_evidence.artifacts must be an array");
  }
  if (
    !Array.isArray(rawEvidence.close_failures) ||
    rawEvidence.close_failures.length !== 0
  ) {
    throw new Error("recovery COMPLETE report contains raw evidence close failures");
  }
  const noteArtifacts = rawArtifacts.map((value, index) => {
    const artifact = objectValue(
      value,
      `recovery report.raw_evidence.artifacts[${index}]`,
    );
    const localPath = stringValue(
      artifact.localPath,
      `raw artifact ${index}.localPath`,
    );
    const journalArtifact = journal.artifacts.find(
      (candidate) => candidate.path === localPath,
    );
    const digest = sha256Value(artifact.sha256, `raw artifact ${index}.sha256`);
    const byteLength = nonNegativeInteger(
      artifact.byteLength,
      `raw artifact ${index}.byteLength`,
    );
    if (
      journalArtifact === undefined ||
      journalArtifact.artifact_id !== rawEvidenceArtifactId(localPath) ||
      journalArtifact.sha256 !== digest ||
      journalArtifact.byte_length !== byteLength
    ) {
      throw new Error(`raw artifact ${index} does not match publish journal`);
    }
    return {
      local_path: localPath,
      sha256: digest,
      row_count: nonNegativeInteger(
        artifact.rowCount,
        `raw artifact ${index}.rowCount`,
      ),
    };
  });
  const rawAggregate = sha256(
    noteArtifacts
      .map((artifact) => artifact.sha256)
      .sort()
      .join("\n"),
  );
  if (rawEvidence.aggregate_sha256 !== rawAggregate) {
    throw new Error("recovery report raw evidence aggregate does not reconcile");
  }
  const registry = objectValue(report.registry, "recovery report.registry");
  if (
    registry.run_path !== runRegistryArtifact.path ||
    registry.stable_path !== journal.stable_publish.target_path
  ) {
    throw new Error("recovery report registry paths do not match publish journal");
  }
  const portable = objectValue(
    report.portable_contract_export,
    "recovery report.portable_contract_export",
  );
  if (
    portable.path !== portableArtifact.path ||
    portable.sha256 !== portableArtifact.sha256 ||
    portable.byte_length !== portableArtifact.byte_length
  ) {
    throw new Error("recovery report portable path does not match publish journal");
  }
  const normalizedSnapshot = objectValue(
    report.normalized_contract_snapshot,
    "recovery report.normalized_contract_snapshot",
  );
  if (
    normalizedSnapshot.path !== normalizedSnapshotArtifact.path ||
    normalizedSnapshot.sha256 !== normalizedSnapshotArtifact.sha256 ||
    normalizedSnapshot.byte_length !== normalizedSnapshotArtifact.byte_length
  ) {
    throw new Error("recovery normalized snapshot does not match publish journal");
  }
  const runRegistry = objectValue(
    JSON.parse(
      readFileSync(resolve(root, runRegistryArtifact.path), "utf8"),
    ),
    "recovery run registry",
  );
  for (const field of [
    "metadata_parent",
    "normalized_contract_snapshot",
    "portable_contract_export",
    "audit",
  ] as const) {
    if (canonicalJson(runRegistry[field]) !== canonicalJson(report[field])) {
      throw new Error(`run registry ${field} does not match recovery report`);
    }
  }
  const finishedAt = stringValue(report.finished_at, "recovery report.finished_at");
  if (Number.isNaN(Date.parse(finishedAt))) {
    throw new Error("recovery report.finished_at is not an ISO timestamp");
  }
  const recoveredMetadataParent = objectValue(
    report.metadata_parent,
    "recovery report.metadata_parent",
  ) as unknown as DataGoMetadataParentProvenance;
  return {
    epochId: journal.epoch_id,
    runId: journal.run_id,
    audit,
    persistence,
    deactivationPolicy: "ALL_UNSEEN",
    metadataParent: recoveredMetadataParent,
    stagingSnapshot: {
      observationCount: nonNegativeInteger(
        normalizedSnapshot.observation_count,
        "recovery normalized snapshot observation_count",
      ),
      payloadAggregateSha256: sha256Value(
        normalizedSnapshot.payload_aggregate_sha256,
        "recovery normalized snapshot payload aggregate",
      ),
      observationAggregateSha256: sha256Value(
        normalizedSnapshot.observation_aggregate_sha256,
        "recovery normalized snapshot observation aggregate",
      ),
    },
    reportPath: reportArtifact.path,
    artifactAggregateSha256: sha256Value(
      rawEvidence.aggregate_sha256,
      "recovery report.raw_evidence.aggregate_sha256",
    ),
    updatedAt: finishedAt,
    notes: {
      audit,
      metadata_parent: recoveredMetadataParent,
      persistence,
      normalized_contract_snapshot: normalizedSnapshot,
      portable_contract_export: portable,
      report_path: reportArtifact.path,
      run_registry_path: runRegistryArtifact.path,
      stable_registry_path: journal.stable_publish.target_path,
      artifacts: noteArtifacts,
    },
  };
}

interface DataGoCrawlerWriterLock {
  release(): void;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function acquireDataGoCrawlerWriterLock(
  path: string,
): DataGoCrawlerWriterLock {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let descriptor: number;
    try {
      descriptor = openSync(path, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`unsafe data.go writer lock path: ${path}`);
      }
      let owner: unknown;
      try {
        owner = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        throw new Error(`malformed data.go writer lock requires review: ${path}`);
      }
      const ownerRecord = objectValue(owner, "data.go writer lock");
      const ownerPid = ownerRecord.pid;
      if (!Number.isSafeInteger(ownerPid) || (ownerPid as number) <= 0) {
        throw new Error(`malformed data.go writer lock PID: ${path}`);
      }
      if (processIsAlive(ownerPid as number)) {
        throw new Error(
          `data.go API contract crawler is already running as PID ${ownerPid}`,
        );
      }
      unlinkSync(path);
      continue;
    }
    const token = randomUUID();
    const payload = `${JSON.stringify({
      schema_version: "data-go-kr-api-contract-writer-lock-v1",
      pid: process.pid,
      token,
      acquired_at: utcNow(),
    })}\n`;
    try {
      writeFileSync(descriptor, payload, "utf8");
      fsyncSync(descriptor);
    } catch (error) {
      closeSync(descriptor);
      unlinkSync(path);
      throw error;
    }
    let released = false;
    return {
      release(): void {
        if (released) return;
        let ownershipError: Error | null = null;
        try {
          const current = objectValue(
            JSON.parse(readFileSync(path, "utf8")),
            "data.go writer lock",
          );
          if (current.pid !== process.pid || current.token !== token) {
            ownershipError = new Error(
              "data.go writer lock ownership changed while the crawler was running",
            );
          }
        } catch (error) {
          ownershipError =
            error instanceof Error ? error : new Error(String(error));
        } finally {
          closeSync(descriptor);
          released = true;
        }
        if (ownershipError !== null) throw ownershipError;
        unlinkSync(path);
      },
    };
  }
  throw new Error("failed to acquire data.go writer lock after stale-lock cleanup");
}

/**
 * Selects only the current epoch's reconciliation owner. Historical PARTIAL
 * rows are intentionally ignored: after a later run owns any exact metric,
 * reconstructing an older receipt from mutable database state is unsound.
 */
export function findDataGoPendingPartialReceiptRunId(
  database: DatabaseSync,
  epochId: string,
): string | null {
  const rows = database
    .prepare(
      `SELECT metric_name, last_run_id
       FROM count_reconciliation
       WHERE epoch_id = ? AND source_id = ?
         AND metric_name IN (?, ?, ?, ?)`,
    )
    .all(
      epochId,
      DATA_GO_API_CONTRACT_SOURCE_ID,
      ...DATA_GO_API_RECONCILIATION_METRIC_NAMES,
    ) as unknown as Array<{ metric_name: string; last_run_id: string }>;
  const expectedMetrics = new Set<string>(
    DATA_GO_API_RECONCILIATION_METRIC_NAMES,
  );
  if (
    rows.length !== DATA_GO_API_RECONCILIATION_METRIC_NAMES.length ||
    new Set(rows.map((row) => row.metric_name)).size !==
      DATA_GO_API_RECONCILIATION_METRIC_NAMES.length ||
    rows.some((row) => !expectedMetrics.has(row.metric_name))
  ) {
    return null;
  }
  const runIds = new Set(rows.map((row) => row.last_run_id));
  if (runIds.size !== 1) return null;
  const candidateRunId = rows[0]?.last_run_id;
  if (candidateRunId === undefined) return null;
  const run = database
    .prepare(
      `SELECT epoch_id, source_id, status
       FROM crawl_run WHERE run_id = ?`,
    )
    .get(candidateRunId) as
    | { epoch_id: string; source_id: string; status: string }
    | undefined;
  if (
    run?.epoch_id !== epochId ||
    run.source_id !== DATA_GO_API_CONTRACT_SOURCE_ID ||
    run.status !== "PARTIAL"
  ) {
    return null;
  }
  return candidateRunId;
}

export async function main(): Promise<void> {
  const config = loadConfig();
  const inventoryDatabasePath = resolve(
    config.databasePath ?? defaultDatabasePath,
  );
  const database = openInventoryDatabase(inventoryDatabasePath);
  const journalMode = database.prepare("PRAGMA journal_mode = WAL").get() as
    | { journal_mode: string }
    | undefined;
  if (journalMode?.journal_mode.toLowerCase() !== "wal") {
    database.close();
    throw new Error(
      `data.go publication requires SQLite WAL mode, observed ${String(
        journalMode?.journal_mode,
      )}`,
    );
  }
  database.exec("PRAGMA synchronous = FULL");
  const synchronous = database.prepare("PRAGMA synchronous").get() as
    | { synchronous: number }
    | undefined;
  if (synchronous?.synchronous !== 2) {
    database.close();
    throw new Error(
      `data.go publication requires SQLite synchronous=FULL, observed ${String(
        synchronous?.synchronous,
      )}`,
    );
  }
  database.exec("PRAGMA wal_autocheckpoint = 0");
  const walAutocheckpoint = database
    .prepare("PRAGMA wal_autocheckpoint")
    .get() as { wal_autocheckpoint: number } | undefined;
  if (walAutocheckpoint?.wal_autocheckpoint !== 0) {
    database.close();
    throw new Error(
      `data.go publication requires wal_autocheckpoint=0, observed ${String(
        walAutocheckpoint?.wal_autocheckpoint,
      )}`,
    );
  }
  const startedAt = utcNow();
  const runId = `${DATA_GO_API_CONTRACT_SOURCE_ID}-full-${compactTimestamp()}`;
  const runDirectory = resolve(
    repositoryRoot,
    "inventory/raw/data-go-kr-api-contracts",
    runId,
  );
  const reportDirectory = resolve(repositoryRoot, "inventory/reports");
  const exportDirectory = resolve(repositoryRoot, "inventory/exports");
  const reportPath = resolve(reportDirectory, `${runId}.json`);
  const runRegistryPath = resolve(runDirectory, "contract-registry.json");
  const normalizedSnapshotPath = resolve(
    runDirectory,
    "normalized-contract-snapshot.json",
  );
  const stableRegistryPath = resolve(
    exportDirectory,
    "data-go-kr-api-contracts.json",
  );
  const publishJournalPath = resolve(
    exportDirectory,
    "data-go-kr-api-contracts.publish-journal.json",
  );
  mkdirSync(runDirectory, { recursive: true });
  mkdirSync(reportDirectory, { recursive: true });
  mkdirSync(exportDirectory, { recursive: true });
  const filesystem = statfsSync(runDirectory, { bigint: true });
  const filesystemBlockBytes = Number(filesystem.bsize);
  if (!Number.isSafeInteger(filesystemBlockBytes) || filesystemBlockBytes <= 0) {
    database.close();
    throw new Error("filesystem block size is not a positive safe integer");
  }
  const sqlitePageSize = Number(
    (database.prepare("PRAGMA page_size").get() as { page_size?: unknown })
      ?.page_size,
  );
  if (!Number.isSafeInteger(sqlitePageSize) || sqlitePageSize <= 0) {
    database.close();
    throw new Error("SQLite page size is not a positive safe integer");
  }
  const initialDatabaseBytes = statSync(inventoryDatabasePath).size;
  const databaseCommitWorkingAllowanceBytes =
    dataGoSqliteMaximumWorkingAllowance({
      currentDatabaseBytes: initialDatabaseBytes,
      maxDatabaseGrowthBytes: config.maxDatabaseGrowthBytes,
      pageSizeBytes: sqlitePageSize,
      filesystemBlockBytes,
    });
  const readDiskBudget = (): DataGoDiskBudgetPlan => {
    const current = statfsSync(runDirectory, { bigint: true });
    return assertDataGoDiskBudget({
      availableBytes: current.bavail * current.bsize,
      maxRawEvidenceBytes: config.maxRawEvidenceBytes,
      maxDerivedArtifactBytes: config.maxDerivedArtifactBytes,
      maxDatabaseGrowthBytes: config.maxDatabaseGrowthBytes,
      databaseCommitWorkingAllowanceBytes,
      publicationControlAllowanceBytes:
        config.publicationControlAllowanceBytes,
      emergencyFailureAllowanceBytes: config.emergencyFailureAllowanceBytes,
      minimumFreeDiskBytes: config.minimumFreeDiskBytes,
    });
  };
  let diskBudget = readDiskBudget();
  const responseByteBudget = new DataGoRunByteBudget(
    config.maxTotalResponseBytes,
    "data.go HTTP responses",
  );
  const rawEvidenceByteBudget = new DataGoRunByteBudget(
    config.maxRawEvidenceBytes,
    "data.go raw evidence JSONL",
  );
  const derivedArtifactByteBudget = new DataGoRunByteBudget(
    config.maxDerivedArtifactBytes,
    "data.go derived artifacts",
  );
  const emergencyFailureReportByteBudget = new DataGoRunByteBudget(
    dataGoEmergencyFailureReportAllowanceBytes(
      config.emergencyFailureAllowanceBytes,
    ),
    "data.go emergency failure report",
  );
  const readRunFilesystemAvailableBytes = (): bigint => {
    const current = statfsSync(runDirectory, { bigint: true });
    return current.bavail * current.bsize;
  };
  const diskGuard = new DataGoFreeDiskGuard(
    config.minimumFreeDiskBytes + config.emergencyFailureAllowanceBytes,
    readRunFilesystemAvailableBytes,
  );
  const emergencyFailureDiskGuard = new DataGoFreeDiskGuard(
    config.minimumFreeDiskBytes,
    readRunFilesystemAvailableBytes,
  );
  const databaseStorageStart = readDataGoDatabaseStorageSnapshot(
    inventoryDatabasePath,
  );
  let databaseStorageEnd: DataGoDatabaseStorageSnapshot | null = null;
  const currentDatabaseGrowthEvidence = () =>
    dataGoDatabaseGrowthEvidence({
      start: databaseStorageStart,
      end:
        databaseStorageEnd ??
        readDataGoDatabaseStorageSnapshot(inventoryDatabasePath),
      maxDatabaseGrowthBytes: config.maxDatabaseGrowthBytes,
    });
  const assertDatabaseGrowth = (): void => {
    const end = readDataGoDatabaseStorageSnapshot(inventoryDatabasePath);
    assertDataGoDatabaseGrowthBudget({
      start: databaseStorageStart,
      end,
      maxDatabaseGrowthBytes: config.maxDatabaseGrowthBytes,
    });
  };
  let activeDatabaseCapacityHold: { release(): void } | null = null;
  let pendingCommit:
    | {
        allowance: DataGoSqliteCommitAllowance;
        databaseBytesBefore: bigint;
        walBytesBefore: bigint;
      }
    | null = null;
  let sqliteWorkingHighWaterBytes = 0n;
  const updateSqliteWorkingHighWater = (): void => {
    const snapshot = readDataGoDatabaseStorageSnapshot(inventoryDatabasePath);
    let shmBytes = 0n;
    try {
      shmBytes = statSync(`${inventoryDatabasePath}-shm`, { bigint: true }).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const physical = BigInt(snapshot.total_bytes) + shmBytes;
    if (physical > sqliteWorkingHighWaterBytes) {
      sqliteWorkingHighWaterBytes = physical;
    }
  };
  updateSqliteWorkingHighWater();
  const beforeTransactionStorageGuard = (): void => {
    if (activeDatabaseCapacityHold !== null || pendingCommit !== null) {
      throw new Error("nested data.go database storage reservation");
    }
    assertDatabaseGrowth();
    activeDatabaseCapacityHold = diskGuard.reserveCapacityHold(
      databaseCommitWorkingAllowanceBytes,
    );
  };
  const preCommitStorageGuard = (): void => {
    if (activeDatabaseCapacityHold === null) {
      throw new Error("SQLite transaction has no working-space reservation");
    }
    // No async boundary exists between this release, the exact transaction-
    // visible calculation, and COMMIT. Refreshing here accounts cache-spilled
    // WAL bytes while replacing the run-wide upper hold with the exact bound.
    activeDatabaseCapacityHold.release();
    activeDatabaseCapacityHold = null;
    const pageCount = Number(
      (database.prepare("PRAGMA page_count").get() as { page_count?: unknown })
        ?.page_count,
    );
    const pageSize = Number(
      (database.prepare("PRAGMA page_size").get() as { page_size?: unknown })
        ?.page_size,
    );
    const currentDatabaseBytes = statSync(inventoryDatabasePath).size;
    const allowance = dataGoSqliteCommitAllowance({
      pageCount,
      pageSizeBytes: pageSize,
      currentDatabaseBytes,
      filesystemBlockBytes,
    });
    const current = readDataGoDatabaseStorageSnapshot(inventoryDatabasePath);
    const mainGrowth =
      BigInt(current.database_bytes) > BigInt(databaseStorageStart.database_bytes)
        ? BigInt(current.database_bytes) -
          BigInt(databaseStorageStart.database_bytes)
        : 0n;
    if (
      mainGrowth +
        BigInt(allowance.checkpoint_database_extension_upper_bytes) >
      BigInt(config.maxDatabaseGrowthBytes)
    ) {
      throw new DataGoResourceBudgetExceededError(
        `SQLite checkpoint database growth upper exceeds allowance: ` +
          `${mainGrowth}+${allowance.checkpoint_database_extension_upper_bytes}>` +
          `${config.maxDatabaseGrowthBytes}`,
      );
    }
    const workingUpper =
      BigInt(current.wal_bytes) +
      BigInt(allowance.wal_append_upper_bytes) +
      BigInt(allowance.shm_growth_upper_bytes);
    if (workingUpper > BigInt(databaseCommitWorkingAllowanceBytes)) {
      throw new DataGoResourceBudgetExceededError(
        `SQLite COMMIT working upper exceeds allowance: ` +
          `${workingUpper}>${databaseCommitWorkingAllowanceBytes}`,
      );
    }
    diskGuard.assertCapacity(allowance.total_upper_bytes);
    pendingCommit = {
      allowance,
      databaseBytesBefore: BigInt(current.database_bytes),
      walBytesBefore: BigInt(current.wal_bytes),
    };
    updateSqliteWorkingHighWater();
  };
  const checkpointCommittedTransaction = (): void => {
    if (pendingCommit === null) {
      throw new Error("SQLite COMMIT completed without a calculated allowance");
    }
    const committedStorage = readDataGoDatabaseStorageSnapshot(
      inventoryDatabasePath,
    );
    const walAppend =
      BigInt(committedStorage.wal_bytes) > pendingCommit.walBytesBefore
        ? BigInt(committedStorage.wal_bytes) - pendingCommit.walBytesBefore
        : 0n;
    if (walAppend > BigInt(pendingCommit.allowance.wal_append_upper_bytes)) {
      throw new DataGoResourceBudgetExceededError(
        `SQLite COMMIT exceeded its calculated WAL upper: ` +
          `${walAppend}>${pendingCommit.allowance.wal_append_upper_bytes}`,
      );
    }
    updateSqliteWorkingHighWater();
    const checkpoint = database
      .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
      .get() as { busy?: unknown; log?: unknown; checkpointed?: unknown } | undefined;
    if (
      checkpoint === undefined ||
      Number(checkpoint.busy) !== 0 ||
      !Number.isSafeInteger(Number(checkpoint.log)) ||
      !Number.isSafeInteger(Number(checkpoint.checkpointed))
    ) {
      throw new Error(
        `SQLite WAL checkpoint did not complete exactly: ${JSON.stringify(
          checkpoint,
        )}`,
      );
    }
    const checkpointedStorage = readDataGoDatabaseStorageSnapshot(
      inventoryDatabasePath,
    );
    const databaseExtension =
      BigInt(checkpointedStorage.database_bytes) >
      pendingCommit.databaseBytesBefore
        ? BigInt(checkpointedStorage.database_bytes) -
          pendingCommit.databaseBytesBefore
        : 0n;
    if (
      databaseExtension >
      BigInt(
        pendingCommit.allowance.checkpoint_database_extension_upper_bytes,
      )
    ) {
      throw new DataGoResourceBudgetExceededError(
        `SQLite checkpoint exceeded its calculated database upper: ` +
          `${databaseExtension}>` +
          `${pendingCommit.allowance.checkpoint_database_extension_upper_bytes}`,
      );
    }
    pendingCommit = null;
    updateSqliteWorkingHighWater();
    assertDatabaseGrowth();
    diskGuard.assertCapacity();
  };
  const rollbackStorageGuard = (): void => {
    activeDatabaseCapacityHold?.release();
    activeDatabaseCapacityHold = null;
    pendingCommit = null;
    if (!database.isTransaction) {
      const checkpoint = database
        .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
        .get() as { busy?: unknown } | undefined;
      if (Number(checkpoint?.busy) !== 0) {
        throw new Error("SQLite WAL rollback checkpoint remained busy");
      }
      updateSqliteWorkingHighWater();
    }
  };
  const storageGuardOptions: DataGoApiContractStorageGuardOptions = {
    beforeTransactionStorageGuard,
    preCommitStorageGuard,
    postCommitStorageGuard: checkpointCommittedTransaction,
    rollbackStorageGuard,
  };
  const assertEmergencyFailureTransitionCapacity = (): void => {
    // assertCapacity always refreshes, so the carve is checked immediately
    // before both BEGIN and COMMIT rather than trusting startup free space.
    emergencyFailureDiskGuard.assertCapacity(
      DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES,
    );
  };
  const checkpointEmergencyFailureTransition = (): void => {
    const checkpoint = database
      .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
      .get() as { busy?: unknown } | undefined;
    if (Number(checkpoint?.busy) !== 0) {
      throw new Error("FAILED transition WAL checkpoint remained busy");
    }
    updateSqliteWorkingHighWater();
    assertDatabaseGrowth();
    emergencyFailureDiskGuard.assertCapacity();
  };
  const failureStorageGuardOptions: DataGoApiContractStorageGuardOptions = {
    beforeTransactionStorageGuard: assertEmergencyFailureTransitionCapacity,
    preCommitStorageGuard: assertEmergencyFailureTransitionCapacity,
    postCommitStorageGuard: checkpointEmergencyFailureTransition,
    rollbackStorageGuard: () => {
      if (!database.isTransaction) checkpointEmergencyFailureTransition();
    },
  };
  const captureDatabaseStorageEnd = (enforceBudget: boolean): void => {
    const end = readDataGoDatabaseStorageSnapshot(inventoryDatabasePath);
    if (enforceBudget) {
      assertDataGoDatabaseGrowthBudget({
        start: databaseStorageStart,
        end,
        maxDatabaseGrowthBytes: config.maxDatabaseGrowthBytes,
      });
    }
    databaseStorageEnd = end;
  };
  const publicationCapacity = new DataGoPublicationCapacityCoordinator(
    config.publicationControlAllowanceBytes,
    diskGuard,
    derivedArtifactByteBudget,
  );
  const reservePublicationPhase = (
    stableBytes: number,
  ): DataGoPublicationCapacityReservation =>
    publicationCapacity.reserve(stableBytes);
  const resourceBudgetEvidence = () => ({
    disk_preflight: diskBudget,
    max_response_bytes: config.maxResponseBytes,
    in_flight_memory_multiplier: config.inFlightMemoryMultiplier,
    admitted_in_flight_working_set_bytes:
      config.options.concurrency *
      config.maxResponseBytes *
      config.inFlightMemoryMultiplier,
    max_in_flight_response_bytes: config.maxInFlightResponseBytes,
    response_bytes: responseByteBudget.snapshot(),
    raw_evidence_uncompressed_bytes: rawEvidenceByteBudget.snapshot(),
    derived_artifact_bytes: derivedArtifactByteBudget.snapshot(),
    publication_control_fixed_allowance_bytes:
      config.publicationControlAllowanceBytes,
    publication_capacity: publicationCapacity.snapshot(),
    emergency_failure: {
      total_preflight_carve_bytes: config.emergencyFailureAllowanceBytes,
      database_transition_reserve_bytes:
        DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES,
      report_bytes: emergencyFailureReportByteBudget.snapshot(),
    },
    database_storage: currentDatabaseGrowthEvidence(),
    sqlite_commit: {
      wal_autocheckpoint: 0,
      working_allowance_bytes: databaseCommitWorkingAllowanceBytes,
      physical_high_water_bytes: sqliteWorkingHighWaterBytes.toString(),
    },
  });
  const writerLock = acquireDataGoCrawlerWriterLock(
    resolve(exportDirectory, ".data-go-kr-api-contracts.writer.lock"),
  );

  try {
    const recoverPendingPublication = async (
      suppliedReservation?: DataGoPublicationCapacityReservation,
    ) => {
      let ownedReservation: DataGoPublicationCapacityReservation | null = null;
      if (existsSync(publishJournalPath)) {
        const pending = objectValue(
          JSON.parse(readFileSync(publishJournalPath, "utf8")),
          "pending publish journal",
        );
        const stablePublish = objectValue(
          pending.stable_publish,
          "pending publish journal stable_publish",
        );
        const stableBytes = nonNegativeInteger(
          stablePublish.byte_length,
          "pending publish journal stable byte length",
        );
        if (
          suppliedReservation !== undefined &&
          suppliedReservation.stableBytes !== stableBytes
        ) {
          throw new Error("publish journal stable bytes changed after reservation");
        }
        ownedReservation =
          suppliedReservation === undefined
            ? reservePublicationPhase(stableBytes)
            : null;
      } else if (suppliedReservation !== undefined) {
        throw new Error("publication reservation supplied without a publish journal");
      }
      try {
        return await recoverDataGoContractPublishJournal({
          repositoryRoot,
          journalPath: publishJournalPath,
          expectedSourceId: DATA_GO_API_CONTRACT_SOURCE_ID,
          expectedStableTargetPath: stableRegistryPath,
          readDatabaseState: (journal) => {
            const expected = finalizationFromPublishJournal(journal);
            return readDataGoApiContractRunPublicationState(database, {
              epochId: journal.epoch_id,
              runId: journal.run_id,
              expected,
            });
          },
          finalizeDatabase: (journal) => {
            finalizeDataGoApiContractRun(
              database,
              finalizationFromPublishJournal(journal),
              storageGuardOptions,
            );
          },
          finalizeReceipt: (journal) => {
            const reportArtifact = journal.artifacts.find(
              (artifact) => artifact.role === "REPORT",
            );
            if (reportArtifact === undefined) {
              throw new Error("publish journal is missing its report artifact");
            }
            writeDataGoApiContractFinalizationReceipt({
              repositoryRoot,
              receiptPath: dataGoApiContractFinalizationReceiptPath(
                repositoryRoot,
                journal.run_id,
              ),
              reportPath: resolve(repositoryRoot, reportArtifact.path),
              database,
              journal,
            });
          },
        });
      } finally {
        ownedReservation?.release();
      }
    };
  const recovery = await recoverPendingPublication();
  if (recovery.status === "RECOVERED") {
    console.log(JSON.stringify({ publish_journal_recovery: recovery }));
    // Recovery permanently consumed filesystem space. Admit the new crawl
    // again from a fresh observation instead of reusing startup preflight.
    diskBudget = readDiskBudget();
    diskGuard.assertCapacity();
  }
  const recoverPendingPartialReceipt = (): string | null => {
    const candidateRunId = findDataGoPendingPartialReceiptRunId(
      database,
      config.epochId,
    );
    if (candidateRunId === null) return null;
    const receiptPath = dataGoApiContractFinalizationReceiptPath(
      repositoryRoot,
      candidateRunId,
    );
    const receiptWasMissing = !existsSync(receiptPath);
    const reservation = reservePublicationPhase(0);
    try {
      writeDataGoApiContractFinalizationReceipt({
        repositoryRoot,
        receiptPath,
        reportPath: resolve(reportDirectory, `${candidateRunId}.json`),
        database,
      });
    } finally {
      reservation.release();
    }
    return receiptWasMissing ? candidateRunId : null;
  };
  const recoveredPartialRunId = recoverPendingPartialReceipt();
  if (recoveredPartialRunId !== null) {
    console.log(
      JSON.stringify({ partial_receipt_recovery: recoveredPartialRunId }),
    );
    diskBudget = readDiskBudget();
    diskGuard.assertCapacity();
  }

  const metadataRows = loadDataGoApiMetadataRows(database);
  assertExpectedMetadataApiCount(metadataRows);
  const metadataParent = buildDataGoMetadataParentProvenance(
    database,
    metadataRows,
    config.epochId,
  );
  let store: DataGoApiContractRunStore | null = null;
  let evidence: EvidenceRouter | null = null;
  let closedEvidence: DataGoRawEvidenceCloseResult | null = null;
  let rawArtifactsPersisted = false;
  let finalizedPersistCounts: DataGoContractPersistCounts | null = null;
  let collectedAudit: DataGoApiCollectorAudit | null = null;
  let terminalStateCommitted = false;
  let persistedApiCount = 0;
  const closeArtifacts = async (): Promise<DataGoRawEvidenceCloseResult> => {
    if (closedEvidence !== null) return closedEvidence;
    if (evidence === null) {
      closedEvidence = {
        artifacts: [],
        failures: [
          {
            evidence_kind: "ROUTER",
            error: "RAW_EVIDENCE_ROUTER_NOT_INITIALIZED",
          },
        ],
      };
      return closedEvidence;
    }
    closedEvidence = await evidence.close();
    return closedEvidence;
  };

  try {
  upsertDataGoApiContractSource(database, startedAt, storageGuardOptions);
  // The immutable verifier intentionally never reads mutable SQLite. Publish
  // the attempt marker before the DB RUNNING row so an in-flight uncapped run
  // cannot leave two older successful receipts looking converged.
  writeDataGoBudgetedJson(
    reportPath,
    {
      run_id: runId,
      epoch_id: config.epochId,
      source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
      parent_source_id: "data-go-kr-metadata-list",
      metadata_parent: metadataParent,
      collector_version: COLLECTOR_VERSION,
      parser_version: PARSER_VERSION,
      started_at: startedAt,
      finished_at: null,
      status: "RUNNING",
      options: config.options,
      resource_budgets: resourceBudgetEvidence(),
    },
    derivedArtifactByteBudget,
    diskGuard,
  );
  runDataGoApiContractStorageTransaction(
    database,
    { phase: "INITIALIZE_RUN", runId },
    () => {
      const existingRunning = database
        .prepare(
          `SELECT run_id FROM crawl_run
           WHERE source_id = ? AND status = 'RUNNING'
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get(DATA_GO_API_CONTRACT_SOURCE_ID) as
        | { run_id: string }
        | undefined;
      if (existingRunning !== undefined) {
        throw new Error(
          `unresolved RUNNING data.go crawl requires recovery: ${existingRunning.run_id}`,
        );
      }
      database
        .prepare(
          `INSERT INTO crawl_run (
            run_id, epoch_id, source_id, mode, collector_version, parser_version,
            started_at, status, reported_total, notes
          ) VALUES (?, ?, ?, 'FULL', ?, ?, ?, 'RUNNING', ?, ?)`,
        )
        .run(
          runId,
          config.epochId,
          DATA_GO_API_CONTRACT_SOURCE_ID,
          COLLECTOR_VERSION,
          PARSER_VERSION,
          startedAt,
          DATA_GO_API_EXPECTED_TOTAL,
          JSON.stringify({
            parent_source_id: "data-go-kr-metadata-list",
            parent_record_type: "DATA_GO_KR_METADATA_API",
            metadata_parent: metadataParent,
            options: config.options,
            resource_budgets: resourceBudgetEvidence(),
            writer_pid: process.pid,
          }),
        );
    },
    storageGuardOptions,
  );

  store = new DataGoApiContractRunStore(
    database,
    runId,
    utcNow,
    storageGuardOptions,
  );
  const activeStore = store;
  evidence = new EvidenceRouter(
    runDirectory,
    undefined,
    rawEvidenceByteBudget,
    diskGuard,
  );
  const activeEvidence = evidence;
    const result = await collectDataGoApiContracts(
      metadataRows,
      config.options,
      {
        httpClient: createHttpClient(
          config.maxResponseBytes,
          {},
          responseByteBudget,
        ),
        evidenceSink: activeEvidence,
        retainRecords: false,
        onApiResult: (item) => {
          activeStore.persistApiResult(item);
          persistedApiCount += 1;
          // Stat-only telemetry is cheap relative to a network crawl and bounds
          // otherwise unguarded SQLite/WAL growth while workers are active.
          if (persistedApiCount % 128 === 0) {
            assertDatabaseGrowth();
            diskGuard.assertCapacity();
          }
        },
      },
    );
    collectedAudit = result.audit;
    const rawEvidenceClose = await closeArtifacts();
    const artifacts = rawEvidenceClose.artifacts;
    persistDataGoRawArtifacts(
      database,
      runId,
      artifacts,
      storageGuardOptions,
    );
    rawArtifactsPersisted = true;
    if (rawEvidenceClose.failures.length > 0) {
      throw new Error(
        `RAW_EVIDENCE_CLOSE_FAILED:${canonicalJson(rawEvidenceClose.failures)}`,
      );
    }
    const persistCounts = activeStore.finish(
      result.audit.status === "COMPLETE",
      config.options.maxApis === null,
    );
    finalizedPersistCounts = persistCounts;
    if (
      persistCounts.schemaVersion !==
        DATA_GO_API_CONTRACT_PERSISTENCE_SCHEMA_VERSION ||
      persistCounts.retainedActiveUnseen === undefined
    ) {
      throw new Error("current contract run did not produce persistence v2 evidence");
    }
    const itemByApiId = new Map(result.items.map((item) => [item.apiId, item]));
    function* verifiedRetainedActiveUnseenEntries() {
      for (const entry of activeStore.retainedActiveUnseenEntries()) {
        if (config.options.maxApis === null) {
          const apiId = /^api:(\d+):/u.exec(entry.external_id)?.[1] ?? null;
          const current = apiId === null ? undefined : itemByApiId.get(apiId);
          if (
            current === undefined ||
            current.state !== "UPSTREAM_MISSING" ||
            current.terminalComplete ||
            current.blocker === null ||
            !current.blocker.blockingForComplete
          ) {
            throw new Error(
              `retained active observation lacks a current nonterminal blocker: ${entry.external_id}`,
            );
          }
        }
        yield entry;
      }
    }
    diskGuard.assertCapacity(
      derivedArtifactByteBudget.snapshot().remaining_bytes,
    );
    const normalizedSnapshot = writeDataGoNormalizedContractSnapshot({
      path: normalizedSnapshotPath,
      repositoryRoot,
      metadataParentAggregateSha256: metadataParent.aggregate_sha256,
      entries: iterateDataGoApiContractStagedObservations(database, runId),
      retainedEntries: verifiedRetainedActiveUnseenEntries(),
      outputByteBudget: derivedArtifactByteBudget,
    });
    if (normalizedSnapshot.observation_count !== persistCounts.observationCount) {
      throw new Error(
        `normalized snapshot count mismatch: ${normalizedSnapshot.observation_count}/${persistCounts.observationCount}`,
      );
    }
    if (
      normalizedSnapshot.retained_observation_count !==
        persistCounts.retainedActiveUnseen.count ||
      normalizedSnapshot.retained_payload_aggregate_sha256 !==
        persistCounts.retainedActiveUnseen.payloadAggregateSha256 ||
      normalizedSnapshot.retained_observation_aggregate_sha256 !==
        persistCounts.retainedActiveUnseen.observationAggregateSha256
    ) {
      throw new Error(
        "normalized retained snapshot does not reconcile with persistence v2",
      );
    }
    diskGuard.assertCapacity(
      derivedArtifactByteBudget.snapshot().remaining_bytes,
    );
    const portableExport = exportDataGoApiContractsPortable(
      database,
      runId,
      exportDirectory,
      { outputByteBudget: derivedArtifactByteBudget },
    );
    const portableExportPath = relative(
      repositoryRoot,
      portableExport.absolute_path,
    ).replaceAll("\\", "/");
    if (
      portableExport.manifest.observation_count !==
        normalizedSnapshot.observation_count ||
      portableExport.manifest.payload_aggregate_sha256 !==
        normalizedSnapshot.payload_aggregate_sha256 ||
      portableExport.manifest.observation_aggregate_sha256 !==
        normalizedSnapshot.observation_aggregate_sha256
    ) {
      throw new Error(
        "portable contract export does not reconcile with normalized snapshot",
      );
    }
    captureDatabaseStorageEnd(true);
    diskGuard.assertCapacity(config.publicationControlAllowanceBytes);
    const artifactAggregateSha256 = sha256(
      artifacts
        .map((artifact) => artifact.sha256)
        .sort()
        .join("\n"),
    );
    const registry = {
      schema_version: "data-go-kr-api-contract-coverage-index-v1",
      generated_at: utcNow(),
      source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
      parent_source_id: "data-go-kr-metadata-list",
      parent_record_type: "DATA_GO_KR_METADATA_API",
      metadata_parent: metadataParent,
      run_id: runId,
      status: result.audit.status,
      expected_api_count: DATA_GO_API_EXPECTED_TOTAL,
      resource_budgets: resourceBudgetEvidence(),
      normalized_contract_snapshot: normalizedSnapshot,
      portable_contract_export: {
        path: portableExportPath,
        ...portableExport.manifest,
      },
      audit: result.audit,
      api_contracts: result.items.map((item) => ({
        api_id: item.apiId,
        api_type: item.apiType,
        state: item.state,
        discovered_mode: item.discoveredMode,
        terminal_complete: item.terminalComplete,
        public_data_detail_pk: item.publicDataDetailPk,
        page_sha256: item.pageSha256,
        external_swagger_sha256: item.externalSwaggerSha256,
        outbound_link_url: item.outboundLinkUrl,
        discovered_operation_count: item.discoveredOperationCount,
        parsed_operation_count: item.parsedOperationCount,
        complete_operation_count: item.completeOperationCount,
        request_field_count: item.requestFieldCount,
        response_field_count: item.responseFieldCount,
        protocols: item.protocols,
        authentication_variables: item.authenticationVariables,
        blocker: item.blocker,
      })),
    };
    writeDataGoBudgetedJson(
      runRegistryPath,
      registry,
      derivedArtifactByteBudget,
      diskGuard,
    );
    const currentPublicationReservation = reservePublicationPhase(
      result.audit.status === "COMPLETE"
        ? statSync(runRegistryPath).size
        : 0,
    );
    const reportRelativePath = relative(repositoryRoot, reportPath).replaceAll(
      "\\",
      "/",
    );
    try {
    const runRegistryRelativePath = relative(
      repositoryRoot,
      runRegistryPath,
    ).replaceAll("\\", "/");
    const stableRegistryRelativePath = relative(
      repositoryRoot,
      stableRegistryPath,
    ).replaceAll("\\", "/");
    const finishedAt = utcNow();
    const report = {
      run_id: runId,
      epoch_id: config.epochId,
      source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
      parent_source_id: "data-go-kr-metadata-list",
      metadata_parent: metadataParent,
      collector_version: COLLECTOR_VERSION,
      parser_version: PARSER_VERSION,
      started_at: startedAt,
      finished_at: finishedAt,
      status: result.audit.status,
      options: config.options,
      resource_budgets: resourceBudgetEvidence(),
      audit: result.audit,
      persistence: persistCounts,
      normalized_contract_snapshot: normalizedSnapshot,
      portable_contract_export: {
        path: portableExportPath,
        ...portableExport.manifest,
      },
      raw_evidence: {
        aggregate_sha256: artifactAggregateSha256,
        artifacts,
        close_failures: rawEvidenceClose.failures,
      },
      registry: {
        run_path: runRegistryRelativePath,
        stable_path:
          result.audit.status === "COMPLETE"
            ? stableRegistryRelativePath
            : null,
        stable_export_requires_complete: true,
      },
    };
    writeDataGoBudgetedJson(
      reportPath,
      report,
      derivedArtifactByteBudget,
      diskGuard,
    );
    if (result.audit.status === "COMPLETE") {
      prepareDataGoContractPublishJournal({
        repositoryRoot,
        journalPath: publishJournalPath,
        sourceId: DATA_GO_API_CONTRACT_SOURCE_ID,
        epochId: config.epochId,
        runId,
        reportPath,
        runRegistryPath,
        portableArtifacts: [
          {
            artifactId: "portable-contract-jsonl",
            path: portableExport.absolute_path,
          },
          {
            artifactId: "normalized-contract-snapshot",
            path: normalizedSnapshotPath,
          },
          ...artifacts.map((artifact) => ({
            artifactId: rawEvidenceArtifactId(artifact.localPath),
            path: resolve(repositoryRoot, artifact.localPath),
          })),
        ],
        stableTargetPath: stableRegistryPath,
      });
      const publication = await recoverPendingPublication(
        currentPublicationReservation,
      );
      if (publication.status !== "RECOVERED" || publication.run_id !== runId) {
        throw new Error("COMPLETE publish journal did not commit the current run");
      }
    } else {
      finalizeDataGoApiContractRun(
        database,
        {
          epochId: config.epochId,
          runId,
          audit: result.audit,
          persistence: persistCounts,
          deactivationPolicy:
            config.options.maxApis === null ? "TERMINAL_APIS_ONLY" : "NONE",
          metadataParent,
          stagingSnapshot: {
            observationCount: normalizedSnapshot.observation_count,
            payloadAggregateSha256:
              normalizedSnapshot.payload_aggregate_sha256,
            observationAggregateSha256:
              normalizedSnapshot.observation_aggregate_sha256,
          },
          reportPath: reportRelativePath,
          artifactAggregateSha256,
          updatedAt: finishedAt,
          notes: {
            audit: result.audit,
            metadata_parent: metadataParent,
            persistence: persistCounts,
            normalized_contract_snapshot: normalizedSnapshot,
            portable_contract_export: {
              path: portableExportPath,
              ...portableExport.manifest,
            },
            report_path: reportRelativePath,
            run_registry_path: runRegistryRelativePath,
            stable_registry_path: null,
            artifacts: artifacts.map((artifact) => ({
              local_path: artifact.localPath,
              sha256: artifact.sha256,
              row_count: artifact.rowCount,
            })),
          },
        },
        storageGuardOptions,
      );
      writeDataGoApiContractFinalizationReceipt({
        repositoryRoot,
        receiptPath: dataGoApiContractFinalizationReceiptPath(
          repositoryRoot,
          runId,
        ),
        reportPath,
        database,
      });
    }
    } finally {
      currentPublicationReservation.release();
    }
    captureDatabaseStorageEnd(false);
    terminalStateCommitted = true;
    console.log(
      JSON.stringify(
        {
          run_id: runId,
          status: result.audit.status,
          expected_api_count: DATA_GO_API_EXPECTED_TOTAL,
          metadata_api_count: result.audit.metadataApiCount,
          metadata_parent: metadataParent,
          persistence: persistCounts,
          normalized_contract_snapshot: normalizedSnapshot,
          portable_contract_export: {
            path: portableExportPath,
            ...portableExport.manifest,
          },
          selected_api_count: result.audit.selectedApiCount,
          terminal_api_count: result.audit.terminalApiCount,
          state_counts: result.audit.stateCounts,
          operations: {
            discovered: result.audit.discoveredOperationCount,
            parsed: result.audit.parsedOperationCount,
            complete: result.audit.completeOperationCount,
          },
          blockers: result.audit.blockers.length,
          partial_reasons: result.audit.partialReasons,
          resource_budgets: resourceBudgetEvidence(),
          report_path: reportRelativePath,
          stable_registry_written: result.audit.status === "COMPLETE",
        },
        null,
        2,
      ),
    );
  } catch (error) {
    const currentRun = database
      .prepare(`SELECT status FROM crawl_run WHERE run_id = ?`)
      .get(runId) as { status: string } | undefined;
    const message =
      error instanceof Error ? error.stack ?? error.message : String(error);
    const failureDiagnostic = boundedDataGoFailureDiagnostic(message);
    const failedAt = utcNow();
    if (
      terminalStateCommitted ||
      existsSync(publishJournalPath) ||
      (currentRun !== undefined && currentRun.status !== "RUNNING")
    ) {
      console.error(
        "run finalization crossed its durable publication boundary; preserving the terminal state or pending journal for exact recovery",
      );
      throw error;
    }
    if (currentRun === undefined) {
      try {
        writeDataGoEmergencyFailureReport({
          path: reportPath,
          fullReport: {
            run_id: runId,
            epoch_id: config.epochId,
            source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
            collector_version: COLLECTOR_VERSION,
            parser_version: PARSER_VERSION,
            started_at: startedAt,
            finished_at: failedAt,
            status: "FAILED",
            options: config.options,
            error_identity: failureDiagnostic,
            database_failure_transition: "NOT_CREATED",
            stable_registry_written: false,
          },
          minimalReport: (fullReportError) => ({
            run_id: runId,
            epoch_id: config.epochId,
            source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
            finished_at: failedAt,
            status: "FAILED",
            error_identity: failureDiagnostic,
            database_failure_transition: "NOT_CREATED",
            emergency_report: {
              mode: "MINIMAL",
              full_report_error:
                boundedDataGoFailureDiagnostic(fullReportError),
            },
            stable_registry_written: false,
          }),
          outputByteBudget: emergencyFailureReportByteBudget,
          diskGuard: emergencyFailureDiskGuard,
        });
      } catch (reportError) {
        console.error(
          `pre-RUNNING failure report could not be written: ${closeErrorMessage(
            reportError,
          )}`,
        );
      }
      throw error;
    }
    let failureEvidence = ((): DataGoRawEvidenceCloseResult | null =>
      closedEvidence)();
    let artifacts: DataGoRawArtifact[] = failureEvidence?.artifacts ?? [];
    let closeFailures: DataGoRawEvidenceCloseFailure[] =
      failureEvidence?.failures ?? [];
    let persistCounts = finalizedPersistCounts;
    let persistencePreparationError: DataGoBoundedFailureDiagnostic | null = null;
    const rawArtifactsPersistedExactly = (): boolean => {
      if (artifacts.length === 0) return false;
      const rows = database
        .prepare(
          `SELECT local_path, artifact_sha256, byte_length, row_count
           FROM raw_artifact_occurrence WHERE run_id = ?`,
        )
        .all(runId) as unknown as Array<{
        local_path: string;
        artifact_sha256: string;
        byte_length: number;
        row_count: number;
      }>;
      if (rows.length !== artifacts.length) return false;
      const byPath = new Map(rows.map((row) => [row.local_path, row]));
      return artifacts.every((artifact) => {
        const row = byPath.get(artifact.localPath);
        return (
          row?.artifact_sha256 === artifact.sha256 &&
          row.byte_length === artifact.byteLength &&
          row.row_count === artifact.rowCount
        );
      });
    };
    const safeFailureResourceEvidence = (): unknown => {
      try {
        captureDatabaseStorageEnd(false);
        return resourceBudgetEvidence();
      } catch (resourceEvidenceError) {
        return {
          capture_error: boundedDataGoFailureDiagnostic(resourceEvidenceError),
          emergency_failure: {
            total_preflight_carve_bytes:
              config.emergencyFailureAllowanceBytes,
            database_transition_reserve_bytes:
              DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES,
            report_bytes: emergencyFailureReportByteBudget.snapshot(),
          },
        };
      }
    };
    const failureReportRelativePath = relative(
      repositoryRoot,
      reportPath,
    ).replaceAll("\\", "/");
    let transitionNotes = JSON.stringify({
      error: failureDiagnostic,
      metadata_parent: metadataParent,
      persistence: persistCounts,
      resource_budgets: safeFailureResourceEvidence(),
      raw_evidence_state_at_transition:
        failureEvidence === null ? "PENDING_CLOSE" : "CLOSED",
      persistence_state_at_transition:
        persistCounts === null ? "PENDING_CALCULATION" : "CALCULATED",
      failure_report: {
        policy: "BEST_EFFORT_AFTER_FAILED_COMMIT",
        state_at_transition: "PENDING",
        path: failureReportRelativePath,
      },
      stable_registry_written: false,
    });
    if (Buffer.byteLength(transitionNotes, "utf8") > 1024 * 1024) {
      transitionNotes = JSON.stringify({
        error: failureDiagnostic,
        oversized_transition_notes_omitted: true,
        failure_report: {
          policy: "BEST_EFFORT_AFTER_FAILED_COMMIT",
          state_at_transition: "PENDING",
          path: failureReportRelativePath,
        },
        stable_registry_written: false,
      });
    }
    let failureFinalization: DataGoFailedRunFinalizationResult;
    try {
      failureFinalization = await commitDataGoFailedRunBeforeBestEffortReport({
        database,
        storageGuardOptions: failureStorageGuardOptions,
        transition: {
          runId,
          finishedAt: failedAt,
          fetchedCount:
            artifacts.find((artifact) =>
              artifact.localPath.endsWith("openapi-pages.jsonl.gz"),
            )?.rowCount ?? null,
          uniqueCount: persistCounts?.observationCount ?? null,
          newCount: persistCounts?.newCount ?? null,
          changedCount: persistCounts?.changedCount ?? null,
          missingCount: persistCounts?.missingCount ?? null,
          notesJson: transitionNotes,
        },
        writeFailureReport: async () => {
          if (failureEvidence === null) {
            try {
              const rawEvidenceClose = await closeArtifacts();
              failureEvidence = rawEvidenceClose;
              artifacts = rawEvidenceClose.artifacts;
              closeFailures = rawEvidenceClose.failures;
            } catch (artifactError) {
              console.error(`raw artifact close failed: ${String(artifactError)}`);
              closeFailures = [
                {
                  evidence_kind: "ROUTER",
                  error:
                    `RAW_EVIDENCE_FINALIZATION_FAILED:` +
                    closeErrorMessage(artifactError),
                },
              ];
            }
          }
          if (persistCounts === null) {
            if (store === null) {
              persistencePreparationError = boundedDataGoFailureDiagnostic(
                new Error("DATA_GO_CONTRACT_STORE_NOT_INITIALIZED"),
              );
            } else {
              try {
                persistCounts = store.finish(false, false);
              } catch (persistenceError) {
                persistencePreparationError = boundedDataGoFailureDiagnostic(
                  persistenceError,
                );
              }
            }
          }
          const resourceEvidence = safeFailureResourceEvidence();
          const rawArtifactDatabasePersistence =
            rawArtifactsPersisted || rawArtifactsPersistedExactly();
          const boundedCloseFailures = closeFailures.map((failure) => ({
            evidence_kind: failure.evidence_kind,
            error: boundedDataGoFailureDiagnostic(failure.error),
          }));
          writeDataGoEmergencyFailureReport({
            path: reportPath,
            fullReport: {
              run_id: runId,
              epoch_id: config.epochId,
              source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
              metadata_parent: metadataParent,
              collector_version: COLLECTOR_VERSION,
              parser_version: PARSER_VERSION,
              started_at: startedAt,
              finished_at: failedAt,
              status: "FAILED",
              options: config.options,
              error: message,
              error_identity: failureDiagnostic,
              resource_budgets: resourceEvidence,
              persistence: persistCounts,
              persistence_preparation_error: persistencePreparationError,
              raw_evidence: {
                artifacts,
                database_persistence:
                  rawArtifactDatabasePersistence
                    ? "PERSISTED_BEFORE_FAILURE"
                    : "SKIPPED_TO_PRESERVE_EMERGENCY_ALLOWANCE",
                close_failures: boundedCloseFailures,
              },
              database_failure_transition: "COMMITTED_BEFORE_REPORT",
              stable_registry_written: false,
            },
            minimalReport: (fullReportError) => ({
              run_id: runId,
              epoch_id: config.epochId,
              source_id: DATA_GO_API_CONTRACT_SOURCE_ID,
              collector_version: COLLECTOR_VERSION,
              parser_version: PARSER_VERSION,
              started_at: startedAt,
              finished_at: failedAt,
              status: "FAILED",
              options: config.options,
              error_identity: failureDiagnostic,
              database_failure_transition: "COMMITTED_BEFORE_REPORT",
              emergency_report: {
                mode: "MINIMAL",
                full_report_error:
                  boundedDataGoFailureDiagnostic(fullReportError),
                full_report_fields_omitted: true,
              },
              stable_registry_written: false,
            }),
            outputByteBudget: emergencyFailureReportByteBudget,
            diskGuard: emergencyFailureDiskGuard,
          });
        },
      });
    } catch (transitionError) {
      throw new Error(
        `FAILED database transition could not be committed: ` +
          `${closeErrorMessage(transitionError)}`,
        { cause: error },
      );
    }
    terminalStateCommitted = true;
    if (!failureFinalization.report_written) {
      console.error(
        `FAILED run committed without a replacement failure report: ` +
          `${failureFinalization.report_error ?? "unknown report error"}`,
      );
    }
    if (collectedAudit !== null && failureFinalization.report_written) {
      try {
        upsertDataGoApiCountReconciliations(
          database,
          {
            epochId: config.epochId,
            runId,
            audit: {
              ...collectedAudit,
              status: "PARTIAL",
              partialReasons: [
                ...collectedAudit.partialReasons,
                "RUN_FINALIZATION_FAILED",
              ],
            },
            reportPath: relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
            updatedAt: failedAt,
          },
          storageGuardOptions,
        );
      } catch (reconciliationError) {
        console.error(
          `failed-run reconciliation downgrade failed: ${String(reconciliationError)}`,
        );
      }
    }
    throw error;
  }
  } finally {
    try {
      database.close();
    } finally {
      writerLock.release();
    }
  }
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
