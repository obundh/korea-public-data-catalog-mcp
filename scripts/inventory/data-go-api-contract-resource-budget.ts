import { statSync } from "node:fs";

export const MEBIBYTE = 1024 * 1024;
export const GIBIBYTE = 1024 * MEBIBYTE;

/**
 * A response can temporarily exist as stream chunks, one assembled byte body,
 * a worst-case UTF-16 string, and parser/object working memory. Four is the
 * minimum admissible multiplier; callers may choose a larger value.
 */
export const DATA_GO_MIN_IN_FLIGHT_MEMORY_MULTIPLIER = 4;
/** Space kept out of the failure-report budget for SQLite's FAILED COMMIT. */
export const DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES = 8 * MEBIBYTE;
export const DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES = 64 * 1024;
export const DATA_GO_SQLITE_WAL_HEADER_BYTES = 32;
export const DATA_GO_SQLITE_WAL_FRAME_HEADER_BYTES = 24;
export const DATA_GO_SQLITE_MAX_SECTOR_BYTES = 64 * 1024;
export const DATA_GO_SQLITE_SHM_REGION_BYTES = 32 * 1024;

export const DATA_GO_RESOURCE_BUDGET_DEFAULTS = Object.freeze({
  maxTotalResponseBytes: 48 * GIBIBYTE,
  maxRawEvidenceBytes: 64 * GIBIBYTE,
  maxDerivedArtifactBytes: 32 * GIBIBYTE,
  maxDatabaseGrowthBytes: 32 * GIBIBYTE,
  publicationControlAllowanceBytes: 16 * MEBIBYTE,
  emergencyFailureAllowanceBytes: 32 * MEBIBYTE,
  minimumFreeDiskBytes: 24 * GIBIBYTE,
  inFlightMemoryMultiplier: DATA_GO_MIN_IN_FLIGHT_MEMORY_MULTIPLIER,
  // 8 workers * 32 MiB response * the mandatory 4x working-set multiplier.
  maxInFlightResponseBytes: 1 * GIBIBYTE,
});

export interface DataGoByteBudgetSnapshot {
  label: string;
  limit_bytes: number;
  consumed_bytes: number;
  remaining_bytes: number;
}

export class DataGoResourceBudgetExceededError extends Error {
  readonly code = "DATA_GO_RESOURCE_BUDGET_EXCEEDED";

  constructor(message: string) {
    super(message);
    this.name = "DataGoResourceBudgetExceededError";
  }
}

export function isDataGoResourceBudgetExceededError(
  error: unknown,
): error is DataGoResourceBudgetExceededError {
  return (
    error instanceof DataGoResourceBudgetExceededError ||
    (error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "DATA_GO_RESOURCE_BUDGET_EXCEEDED")
  );
}

function exactNonNegativeSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function exactPositiveSafeInteger(value: number, label: string): number {
  exactNonNegativeSafeInteger(value, label);
  if (value === 0) throw new Error(`${label} must be positive`);
  return value;
}

/**
 * A synchronous fail-closed counter shared by all collector tasks. JavaScript
 * runs each consume operation atomically, so concurrent async readers cannot
 * overbook the remaining run allowance between awaits.
 */
export class DataGoRunByteBudget {
  private consumedBytes = 0;

  constructor(
    readonly limitBytes: number,
    readonly label: string,
  ) {
    exactPositiveSafeInteger(limitBytes, `${label}.limitBytes`);
    if (label.trim().length === 0) throw new Error("byte budget label is empty");
  }

  consume(byteLength: number): void {
    exactNonNegativeSafeInteger(byteLength, `${this.label}.byteLength`);
    if (byteLength > this.limitBytes - this.consumedBytes) {
      throw new DataGoResourceBudgetExceededError(
        `${this.label} byte budget exceeded: ` +
          `${this.consumedBytes}+${byteLength}>${this.limitBytes}`,
      );
    }
    this.consumedBytes += byteLength;
  }

  snapshot(): DataGoByteBudgetSnapshot {
    return {
      label: this.label,
      limit_bytes: this.limitBytes,
      consumed_bytes: this.consumedBytes,
      remaining_bytes: this.limitBytes - this.consumedBytes,
    };
  }
}

/**
 * Tracks conservative pending writes between filesystem refreshes. The caller
 * shares one guard across all output streams, so concurrent bundles cannot
 * each spend the same free-space observation.
 */
export class DataGoFreeDiskGuard {
  private availableAtRefresh = 0n;
  private reservedSinceRefresh = 0n;
  private heldCapacityBytes = 0n;
  private reservationsSinceRefresh = 0;

  constructor(
    readonly minimumFreeBytes: number,
    private readonly readAvailableBytes: () => bigint,
    private readonly refreshEveryReservations = 8,
  ) {
    exactPositiveSafeInteger(minimumFreeBytes, "minimumFreeBytes");
    exactPositiveSafeInteger(
      refreshEveryReservations,
      "refreshEveryReservations",
    );
    this.refresh();
  }

  private refresh(): void {
    const available = this.readAvailableBytes();
    if (available < 0n) throw new Error("filesystem returned negative free space");
    this.availableAtRefresh = available;
    this.reservedSinceRefresh = 0n;
    this.reservationsSinceRefresh = 0;
  }

  assertCapacity(additionalBytes = 0): void {
    exactNonNegativeSafeInteger(additionalBytes, "additionalBytes");
    this.refresh();
    const required =
      BigInt(this.minimumFreeBytes) +
      this.heldCapacityBytes +
      BigInt(additionalBytes);
    if (this.availableAtRefresh < required) {
      throw new DataGoResourceBudgetExceededError(
        `free disk reserve would be crossed: ${this.availableAtRefresh}<${required}`,
      );
    }
  }

  reserveWrite(byteLength: number): void {
    exactNonNegativeSafeInteger(byteLength, "disk write byteLength");
    if (this.reservationsSinceRefresh >= this.refreshEveryReservations) {
      this.refresh();
    }
    const projected =
      this.availableAtRefresh -
      this.heldCapacityBytes -
      this.reservedSinceRefresh -
      BigInt(byteLength);
    if (projected < BigInt(this.minimumFreeBytes)) {
      // Refresh once before failing in case the filesystem reclaimed space.
      this.refresh();
      const refreshedProjected =
        this.availableAtRefresh -
        this.heldCapacityBytes -
        BigInt(byteLength);
      if (refreshedProjected < BigInt(this.minimumFreeBytes)) {
        throw new DataGoResourceBudgetExceededError(
          `free disk reserve would be crossed: ` +
            `${this.availableAtRefresh}-${byteLength}<${this.minimumFreeBytes}`,
        );
      }
    }
    this.reservedSinceRefresh += BigInt(byteLength);
    this.reservationsSinceRefresh += 1;
  }

  reserveCapacityHold(byteLength: number): { release(): void } {
    exactNonNegativeSafeInteger(byteLength, "disk capacity hold byteLength");
    this.refresh();
    const held = BigInt(byteLength);
    const projected =
      this.availableAtRefresh - this.heldCapacityBytes - held;
    if (projected < BigInt(this.minimumFreeBytes)) {
      throw new DataGoResourceBudgetExceededError(
        `free disk capacity hold would cross reserve: ` +
          `${this.availableAtRefresh}-${this.heldCapacityBytes}-${held}<` +
          `${this.minimumFreeBytes}`,
      );
    }
    this.heldCapacityBytes += held;
    let released = false;
    return {
      release: (): void => {
        if (released) return;
        this.heldCapacityBytes -= held;
        released = true;
        this.refresh();
      },
    };
  }
}

export interface DataGoPublicationCapacitySnapshot {
  control_allowance_bytes: number;
  active_reservations: number;
  reservation_count: number;
  stable_copy_charged_bytes: number;
}

export interface DataGoPublicationCapacityReservation {
  readonly stableBytes: number;
  release(): void;
}

/**
 * Keeps unhooked journal/receipt/stable-copy capacity across disk refreshes.
 * Every acquire is a distinct publication attempt, so startup recovery can
 * never satisfy or suppress the charge for a later current-run publication.
 */
export class DataGoPublicationCapacityCoordinator {
  private activeReservations = 0;
  private reservationCount = 0;
  private stableCopyChargedBytes = 0;

  constructor(
    readonly controlAllowanceBytes: number,
    private readonly diskGuard: DataGoFreeDiskGuard,
    private readonly derivedArtifactBudget: DataGoRunByteBudget,
  ) {
    exactPositiveSafeInteger(
      controlAllowanceBytes,
      "publication control allowance",
    );
  }

  reserve(stableBytes: number): DataGoPublicationCapacityReservation {
    exactNonNegativeSafeInteger(stableBytes, "stable publication bytes");
    const totalHold = this.controlAllowanceBytes + stableBytes;
    if (!Number.isSafeInteger(totalHold)) {
      throw new Error("publication capacity hold exceeds safe integer range");
    }
    const hold = this.diskGuard.reserveCapacityHold(totalHold);
    try {
      this.derivedArtifactBudget.consume(stableBytes);
    } catch (error) {
      hold.release();
      throw error;
    }
    this.activeReservations += 1;
    this.reservationCount += 1;
    this.stableCopyChargedBytes += stableBytes;
    let released = false;
    return {
      stableBytes,
      release: (): void => {
        if (released) return;
        released = true;
        this.activeReservations -= 1;
        hold.release();
      },
    };
  }

  snapshot(): DataGoPublicationCapacitySnapshot {
    return {
      control_allowance_bytes: this.controlAllowanceBytes,
      active_reservations: this.activeReservations,
      reservation_count: this.reservationCount,
      stable_copy_charged_bytes: this.stableCopyChargedBytes,
    };
  }
}

export function assertDataGoInFlightResponseBudget(values: {
  concurrency: number;
  maxResponseBytes: number;
  memoryMultiplier: number;
  maxInFlightResponseBytes: number;
}): number {
  const concurrency = exactPositiveSafeInteger(values.concurrency, "concurrency");
  const maxResponseBytes = exactPositiveSafeInteger(
    values.maxResponseBytes,
    "maxResponseBytes",
  );
  const memoryMultiplier = exactPositiveSafeInteger(
    values.memoryMultiplier,
    "memoryMultiplier",
  );
  if (memoryMultiplier < DATA_GO_MIN_IN_FLIGHT_MEMORY_MULTIPLIER) {
    throw new Error(
      `memoryMultiplier must be at least ${DATA_GO_MIN_IN_FLIGHT_MEMORY_MULTIPLIER}`,
    );
  }
  const maxInFlightResponseBytes = exactPositiveSafeInteger(
    values.maxInFlightResponseBytes,
    "maxInFlightResponseBytes",
  );
  const required = concurrency * maxResponseBytes * memoryMultiplier;
  if (!Number.isSafeInteger(required)) {
    throw new Error(
      "concurrency * maxResponseBytes * memoryMultiplier exceeds safe integer range",
    );
  }
  if (required > maxInFlightResponseBytes) {
    throw new Error(
      `in-flight response budget exceeded: ${required}>${maxInFlightResponseBytes}`,
    );
  }
  return required;
}

export interface DataGoDiskBudgetPlan {
  available_bytes: string;
  raw_evidence_allowance_bytes: string;
  derived_artifact_allowance_bytes: string;
  database_growth_allowance_bytes: string;
  database_commit_working_allowance_bytes: string;
  publication_control_allowance_bytes: string;
  emergency_failure_allowance_bytes: string;
  minimum_free_disk_bytes: string;
  required_bytes: string;
  projected_free_bytes: string;
}

/**
 * Raw evidence is gzip output of a bounded uncompressed JSONL stream. One
 * percent plus 1 MiB is a deliberately conservative DEFLATE/container
 * expansion allowance. Derived artifacts and the post-run free reserve are
 * separately budgeted instead of being silently borrowed from that margin.
 * Database/WAL growth is intentionally not part of the derived-artifact
 * allowance. Journal and receipt rewrites use a small explicit fixed allowance
 * because their APIs do not expose a pre-write byte charging hook. The failure
 * allowance is carved out again: ordinary writers stop before spending it, so
 * a FAILED database transition and bounded emergency report remain possible.
 */
export function assertDataGoDiskBudget(values: {
  availableBytes: bigint;
  maxRawEvidenceBytes: number;
  maxDerivedArtifactBytes: number;
  maxDatabaseGrowthBytes: number;
  databaseCommitWorkingAllowanceBytes: number;
  publicationControlAllowanceBytes: number;
  emergencyFailureAllowanceBytes: number;
  minimumFreeDiskBytes: number;
}): DataGoDiskBudgetPlan {
  if (values.availableBytes < 0n) {
    throw new Error("availableBytes must be non-negative");
  }
  const maxRawEvidenceBytes = exactPositiveSafeInteger(
    values.maxRawEvidenceBytes,
    "maxRawEvidenceBytes",
  );
  const maxDerivedArtifactBytes = exactPositiveSafeInteger(
    values.maxDerivedArtifactBytes,
    "maxDerivedArtifactBytes",
  );
  const maxDatabaseGrowthBytes = exactPositiveSafeInteger(
    values.maxDatabaseGrowthBytes,
    "maxDatabaseGrowthBytes",
  );
  const databaseCommitWorkingAllowanceBytes = exactPositiveSafeInteger(
    values.databaseCommitWorkingAllowanceBytes,
    "databaseCommitWorkingAllowanceBytes",
  );
  const publicationControlAllowanceBytes = exactPositiveSafeInteger(
    values.publicationControlAllowanceBytes,
    "publicationControlAllowanceBytes",
  );
  const emergencyFailureAllowanceBytes = exactPositiveSafeInteger(
    values.emergencyFailureAllowanceBytes,
    "emergencyFailureAllowanceBytes",
  );
  dataGoEmergencyFailureReportAllowanceBytes(emergencyFailureAllowanceBytes);
  const minimumFreeDiskBytes = exactPositiveSafeInteger(
    values.minimumFreeDiskBytes,
    "minimumFreeDiskBytes",
  );
  const rawEvidenceAllowance =
    BigInt(maxRawEvidenceBytes) + BigInt(Math.ceil(maxRawEvidenceBytes / 100)) +
    BigInt(MEBIBYTE);
  const derivedArtifactAllowance = BigInt(maxDerivedArtifactBytes);
  const databaseGrowthAllowance = BigInt(maxDatabaseGrowthBytes);
  const databaseCommitWorkingAllowance = BigInt(
    databaseCommitWorkingAllowanceBytes,
  );
  const publicationControlAllowance = BigInt(
    publicationControlAllowanceBytes,
  );
  const emergencyFailureAllowance = BigInt(emergencyFailureAllowanceBytes);
  const minimumFree = BigInt(minimumFreeDiskBytes);
  const required =
    rawEvidenceAllowance +
    derivedArtifactAllowance +
    databaseGrowthAllowance +
    databaseCommitWorkingAllowance +
    publicationControlAllowance +
    emergencyFailureAllowance +
    minimumFree;
  if (values.availableBytes < required) {
    throw new Error(
      `insufficient free disk for bounded data.go run: ` +
        `${values.availableBytes}<${required}`,
    );
  }
  return {
    available_bytes: values.availableBytes.toString(),
    raw_evidence_allowance_bytes: rawEvidenceAllowance.toString(),
    derived_artifact_allowance_bytes: derivedArtifactAllowance.toString(),
    database_growth_allowance_bytes: databaseGrowthAllowance.toString(),
    database_commit_working_allowance_bytes:
      databaseCommitWorkingAllowance.toString(),
    publication_control_allowance_bytes:
      publicationControlAllowance.toString(),
    emergency_failure_allowance_bytes: emergencyFailureAllowance.toString(),
    minimum_free_disk_bytes: minimumFree.toString(),
    required_bytes: required.toString(),
    projected_free_bytes: (
      values.availableBytes -
      rawEvidenceAllowance -
      derivedArtifactAllowance -
      databaseGrowthAllowance -
      databaseCommitWorkingAllowance -
      publicationControlAllowance -
      emergencyFailureAllowance
    ).toString(),
  };
}

function ceilDivide(value: bigint, divisor: bigint): bigint {
  return (value + divisor - 1n) / divisor;
}

function roundUpToBlock(value: bigint, blockBytes: bigint): bigint {
  return ceilDivide(value, blockBytes) * blockBytes;
}

function safeByteNumber(value: bigint, label: string): number {
  if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${label} must fit a positive safe integer`);
  }
  return Number(value);
}

export interface DataGoSqliteCommitAllowance {
  page_count: number;
  page_size_bytes: number;
  logical_database_bytes: number;
  wal_append_upper_bytes: number;
  checkpoint_database_extension_upper_bytes: number;
  shm_growth_upper_bytes: number;
  total_upper_bytes: number;
}

/**
 * Conservative pure-DatabaseSync upper bound. With wal_autocheckpoint=0,
 * already-spilled frames are reflected in current free space. The remaining
 * COMMIT can still append every logical page once plus FULL-sync sector
 * padding; the later explicit checkpoint can extend the main file to the
 * transaction-visible page count.
 */
export function dataGoSqliteCommitAllowance(values: {
  pageCount: number;
  pageSizeBytes: number;
  currentDatabaseBytes: number;
  filesystemBlockBytes: number;
}): DataGoSqliteCommitAllowance {
  const pageCount = exactPositiveSafeInteger(values.pageCount, "pageCount");
  const pageSizeBytes = exactPositiveSafeInteger(
    values.pageSizeBytes,
    "pageSizeBytes",
  );
  const currentDatabaseBytes = exactNonNegativeSafeInteger(
    values.currentDatabaseBytes,
    "currentDatabaseBytes",
  );
  const filesystemBlockBytes = exactPositiveSafeInteger(
    values.filesystemBlockBytes,
    "filesystemBlockBytes",
  );
  const pageSize = BigInt(pageSizeBytes);
  const frameBytes = pageSize + BigInt(DATA_GO_SQLITE_WAL_FRAME_HEADER_BYTES);
  const paddingFrames = ceilDivide(
    BigInt(DATA_GO_SQLITE_MAX_SECTOR_BYTES - 1),
    frameBytes,
  );
  const commitFrames = BigInt(pageCount) + paddingFrames;
  const walAppend =
    BigInt(DATA_GO_SQLITE_WAL_HEADER_BYTES) + commitFrames * frameBytes;
  const firstRegionFrames = 4_062n;
  const laterRegionFrames = 4_096n;
  const shmRegions =
    commitFrames <= firstRegionFrames
      ? 1n
      : 1n + ceilDivide(commitFrames - firstRegionFrames, laterRegionFrames);
  const shmGrowth =
    shmRegions * BigInt(DATA_GO_SQLITE_SHM_REGION_BYTES);
  const logicalDatabase = BigInt(pageCount) * pageSize;
  const checkpointExtension =
    logicalDatabase > BigInt(currentDatabaseBytes)
      ? logicalDatabase - BigInt(currentDatabaseBytes)
      : 0n;
  const block = BigInt(filesystemBlockBytes);
  const roundedWal = roundUpToBlock(walAppend, block);
  const roundedCheckpoint = roundUpToBlock(checkpointExtension, block);
  const roundedShm = roundUpToBlock(shmGrowth, block);
  return {
    page_count: pageCount,
    page_size_bytes: pageSizeBytes,
    logical_database_bytes: safeByteNumber(
      logicalDatabase,
      "logical database bytes",
    ),
    wal_append_upper_bytes: safeByteNumber(roundedWal, "WAL append upper"),
    checkpoint_database_extension_upper_bytes:
      checkpointExtension === 0n
        ? 0
        : safeByteNumber(roundedCheckpoint, "checkpoint extension upper"),
    shm_growth_upper_bytes: safeByteNumber(roundedShm, "SHM growth upper"),
    total_upper_bytes: safeByteNumber(
      roundedWal + roundedCheckpoint + roundedShm,
      "SQLite commit upper",
    ),
  };
}

export function dataGoSqliteMaximumWorkingAllowance(values: {
  currentDatabaseBytes: number;
  maxDatabaseGrowthBytes: number;
  pageSizeBytes: number;
  filesystemBlockBytes: number;
}): number {
  const currentDatabaseBytes = exactNonNegativeSafeInteger(
    values.currentDatabaseBytes,
    "currentDatabaseBytes",
  );
  const maxDatabaseGrowthBytes = exactPositiveSafeInteger(
    values.maxDatabaseGrowthBytes,
    "maxDatabaseGrowthBytes",
  );
  const pageSizeBytes = exactPositiveSafeInteger(
    values.pageSizeBytes,
    "pageSizeBytes",
  );
  const maximumLogicalBytes = currentDatabaseBytes + maxDatabaseGrowthBytes;
  if (!Number.isSafeInteger(maximumLogicalBytes)) {
    throw new Error("maximum logical database bytes exceed safe integer range");
  }
  const maximumPageCount = Math.ceil(maximumLogicalBytes / pageSizeBytes);
  const allowance = dataGoSqliteCommitAllowance({
    pageCount: maximumPageCount,
    pageSizeBytes,
    currentDatabaseBytes: maximumLogicalBytes,
    filesystemBlockBytes: values.filesystemBlockBytes,
  });
  return allowance.wal_append_upper_bytes + allowance.shm_growth_upper_bytes;
}

/**
 * Returns the maximum emergency report bytes after reserving room for the
 * single-row SQLite FAILED transaction. This is intentionally separate from
 * the normal derived-artifact budget.
 */
export function dataGoEmergencyFailureReportAllowanceBytes(
  emergencyFailureAllowanceBytes: number,
): number {
  const allowance = exactPositiveSafeInteger(
    emergencyFailureAllowanceBytes,
    "emergencyFailureAllowanceBytes",
  );
  if (
    allowance <
    DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES +
      DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES
  ) {
    throw new Error(
      `emergencyFailureAllowanceBytes must reserve at least ` +
        `${DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES} database bytes and ` +
        `${DATA_GO_MIN_EMERGENCY_FAILURE_REPORT_BYTES} report bytes`,
    );
  }
  return allowance - DATA_GO_FAILURE_DB_TRANSITION_RESERVE_BYTES;
}

export interface DataGoDatabaseStorageSnapshot {
  database_bytes: string;
  wal_bytes: string;
  total_bytes: string;
}

export interface DataGoDatabaseGrowthEvidence {
  allowance_bytes: string;
  start: DataGoDatabaseStorageSnapshot;
  end: DataGoDatabaseStorageSnapshot;
  database_growth_bytes: string;
  wal_growth_bytes: string;
  total_growth_bytes: string;
  chargeable_growth_bytes: string;
  remaining_allowance_bytes: string;
  within_allowance: boolean;
}

function regularFileBytes(path: string): bigint {
  try {
    const value = statSync(path, { bigint: true });
    if (!value.isFile()) {
      throw new Error(`database storage path is not a file: ${path}`);
    }
    return value.size;
  } catch (error) {
    const code =
      error !== null && typeof error === "object" && "code" in error
        ? (error as { code?: unknown }).code
        : null;
    if (code === "ENOENT") return 0n;
    throw error;
  }
}

/** Reads the main SQLite file and its WAL without checkpointing or mutation. */
export function readDataGoDatabaseStorageSnapshot(
  databasePath: string,
): DataGoDatabaseStorageSnapshot {
  if (databasePath.trim().length === 0) throw new Error("databasePath is empty");
  const databaseBytes = regularFileBytes(databasePath);
  const walBytes = regularFileBytes(`${databasePath}-wal`);
  return {
    database_bytes: databaseBytes.toString(),
    wal_bytes: walBytes.toString(),
    total_bytes: (databaseBytes + walBytes).toString(),
  };
}

function snapshotBytes(
  snapshot: DataGoDatabaseStorageSnapshot,
  field: keyof DataGoDatabaseStorageSnapshot,
): bigint {
  const raw = snapshot[field];
  if (!/^(?:0|[1-9]\d*)$/u.test(raw)) {
    throw new Error(`${field} must be a non-negative decimal integer`);
  }
  return BigInt(raw);
}

export function dataGoDatabaseGrowthEvidence(values: {
  start: DataGoDatabaseStorageSnapshot;
  end: DataGoDatabaseStorageSnapshot;
  maxDatabaseGrowthBytes: number;
}): DataGoDatabaseGrowthEvidence {
  const allowance = BigInt(
    exactPositiveSafeInteger(
      values.maxDatabaseGrowthBytes,
      "maxDatabaseGrowthBytes",
    ),
  );
  const databaseGrowth =
    snapshotBytes(values.end, "database_bytes") -
    snapshotBytes(values.start, "database_bytes");
  const walGrowth =
    snapshotBytes(values.end, "wal_bytes") -
    snapshotBytes(values.start, "wal_bytes");
  const totalGrowth =
    snapshotBytes(values.end, "total_bytes") -
    snapshotBytes(values.start, "total_bytes");
  const chargeableGrowth = totalGrowth > 0n ? totalGrowth : 0n;
  return {
    allowance_bytes: allowance.toString(),
    start: values.start,
    end: values.end,
    database_growth_bytes: databaseGrowth.toString(),
    wal_growth_bytes: walGrowth.toString(),
    total_growth_bytes: totalGrowth.toString(),
    chargeable_growth_bytes: chargeableGrowth.toString(),
    remaining_allowance_bytes: (allowance - chargeableGrowth).toString(),
    within_allowance: chargeableGrowth <= allowance,
  };
}

export function assertDataGoDatabaseGrowthBudget(values: {
  start: DataGoDatabaseStorageSnapshot;
  end: DataGoDatabaseStorageSnapshot;
  maxDatabaseGrowthBytes: number;
}): DataGoDatabaseGrowthEvidence {
  const evidence = dataGoDatabaseGrowthEvidence(values);
  if (!evidence.within_allowance) {
    throw new DataGoResourceBudgetExceededError(
      `database/WAL growth budget exceeded: ` +
        `${evidence.chargeable_growth_bytes}>${evidence.allowance_bytes}`,
    );
  }
  return evidence;
}
