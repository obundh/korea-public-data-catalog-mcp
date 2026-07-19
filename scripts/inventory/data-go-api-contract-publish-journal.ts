import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { constants as fsConstants } from "node:fs";
import {
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";

export const DATA_GO_CONTRACT_PUBLISH_JOURNAL_SCHEMA =
  "data-go-kr-api-contract-publish-journal-v1";
export const DATA_GO_CONTRACT_PUBLISH_IO_CHUNK_BYTES = 64 * 1024;

export type DataGoContractPublishPhase =
  | "PREPARED"
  | "STABLE_PUBLISHED"
  | "DATABASE_FINALIZED";

export type DataGoContractPublishArtifactRole =
  | "REPORT"
  | "RUN_REGISTRY"
  | "PORTABLE";

export type DataGoContractPublishRunStatus =
  | "RUNNING"
  | "COMPLETE"
  | "PARTIAL"
  | "FAILED"
  | "MISSING";

export interface DataGoContractPublishArtifactInput {
  artifactId: string;
  path: string;
}

export interface DataGoContractPublishArtifactDescriptor {
  artifact_id: string;
  role: DataGoContractPublishArtifactRole;
  path: string;
  byte_length: number;
  sha256: string;
}

export interface DataGoContractPublishPreviousTarget {
  byte_length: number;
  sha256: string;
}

export interface DataGoContractPublishJournalBody {
  schema_version: typeof DATA_GO_CONTRACT_PUBLISH_JOURNAL_SCHEMA;
  journal_id: string;
  source_id: string;
  epoch_id: string;
  run_id: string;
  expected_database_status: "COMPLETE";
  phase: DataGoContractPublishPhase;
  created_at: string;
  updated_at: string;
  artifacts: DataGoContractPublishArtifactDescriptor[];
  stable_publish: {
    source_artifact_id: string;
    target_path: string;
    byte_length: number;
    sha256: string;
    previous_target: DataGoContractPublishPreviousTarget | null;
  };
}

export interface DataGoContractPublishJournal
  extends DataGoContractPublishJournalBody {
  integrity: {
    algorithm: "SHA-256";
    canonical_body_sha256: string;
  };
}

export interface PrepareDataGoContractPublishJournalOptions {
  repositoryRoot: string;
  journalPath: string;
  sourceId: string;
  epochId: string;
  runId: string;
  reportPath: string;
  runRegistryPath: string;
  portableArtifacts: readonly DataGoContractPublishArtifactInput[];
  stableTargetPath: string;
  now?: () => string;
}

export interface DataGoContractPublishJournalLocation {
  repositoryRoot: string;
  journalPath: string;
  expectedSourceId: string;
  expectedStableTargetPath: string;
  now?: () => string;
}

export interface DataGoContractPublishDatabaseState {
  runStatus: DataGoContractPublishRunStatus;
  reconciliationFinalized: boolean;
}

export interface DataGoContractPublishRecoveryOptions
  extends DataGoContractPublishJournalLocation {
  readDatabaseState: (
    journal: Readonly<DataGoContractPublishJournal>,
  ) => DataGoContractPublishDatabaseState | Promise<DataGoContractPublishDatabaseState>;
  finalizeDatabase: (
    journal: Readonly<DataGoContractPublishJournal>,
  ) => void | Promise<void>;
  /**
   * Persists an immutable post-COMMIT receipt while the fully verified
   * DATABASE_FINALIZED journal still exists. It must be idempotent because
   * recovery can resume on either side of the receipt write.
   */
  finalizeReceipt?: (
    journal: Readonly<DataGoContractPublishJournal>,
  ) => void | Promise<void>;
  faultInjector?: (
    point: DataGoContractPublishFaultPoint,
    journal: Readonly<DataGoContractPublishJournal>,
  ) => void;
}

export type DataGoContractPublishFaultPoint =
  | "BEFORE_STABLE_RENAME"
  | "AFTER_STABLE_RENAME"
  | "AFTER_DATABASE_FINALIZE"
  | "AFTER_DATABASE_PHASE_UPDATE";

export type DataGoContractPublishRecoveryResult =
  | {
      status: "NO_PENDING_JOURNAL";
      run_id: null;
      stable_published: false;
      database_finalized: false;
    }
  | {
      status: "RECOVERED";
      run_id: string;
      stable_published: boolean;
      database_finalized: boolean;
    };

export type DataGoContractPublishJournalErrorCode =
  | "ARTIFACT_HASH_MISMATCH"
  | "ARTIFACT_MISSING"
  | "ARTIFACT_NOT_REGULAR"
  | "ARTIFACT_SIZE_MISMATCH"
  | "DATABASE_FINALIZATION_INCOMPLETE"
  | "INVALID_ARTIFACT_CONTENT"
  | "INVALID_ARGUMENT"
  | "INVALID_JOURNAL_PHASE"
  | "JOURNAL_ALREADY_EXISTS"
  | "JOURNAL_INTEGRITY_MISMATCH"
  | "MALFORMED_JOURNAL"
  | "RUN_NOT_PUBLISHABLE"
  | "STABLE_TARGET_CONFLICT"
  | "UNSAFE_PATH";

export class DataGoContractPublishJournalError extends Error {
  readonly code: DataGoContractPublishJournalErrorCode;

  constructor(code: DataGoContractPublishJournalErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "DataGoContractPublishJournalError";
    this.code = code;
  }
}

interface TrustedLocation {
  repositoryRoot: string;
  realRepositoryRoot: string;
  journalPath: string;
  stableTargetPath: string;
}

function fail(
  code: DataGoContractPublishJournalErrorCode,
  message: string,
): never {
  throw new DataGoContractPublishJournalError(code, message);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, i) => key !== wanted[i])) {
    fail(
      "MALFORMED_JOURNAL",
      `${label} keys must be exactly ${wanted.join(", ")}`,
    );
  }
}

function exactNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    fail("MALFORMED_JOURNAL", `${label} must be a non-empty bounded string`);
  }
  return value;
}

function exactSha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    fail("MALFORMED_JOURNAL", `${label} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function exactByteLength(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    fail("MALFORMED_JOURNAL", `${label} must be a non-negative safe integer`);
  }
  return value as number;
}

function exactTimestamp(value: unknown, label: string): string {
  const timestamp = exactNonEmptyString(value, label);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(timestamp) ||
    !Number.isFinite(Date.parse(timestamp))
  ) {
    fail("MALFORMED_JOURNAL", `${label} must be an ISO-8601 UTC timestamp`);
  }
  return timestamp;
}

function exactRelativePath(value: unknown, label: string): string {
  const path = exactNonEmptyString(value, label);
  if (
    isAbsolute(path) ||
    path.includes("\\") ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    fail("UNSAFE_PATH", `${label} is not a normalized repository-relative path`);
  }
  return path;
}

function exactArtifactId(value: unknown, label: string): string {
  const artifactId = exactNonEmptyString(value, label);
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(artifactId)) {
    fail(
      "MALFORMED_JOURNAL",
      `${label} must match ^[a-z0-9][a-z0-9._-]{0,127}$`,
    );
  }
  return artifactId;
}

function assertIdentifier(value: string, label: string): void {
  if (value.length === 0 || value.length > 512 || /[\u0000-\u001f]/.test(value)) {
    fail("INVALID_ARGUMENT", `${label} must be a non-empty bounded identifier`);
  }
}

function pathWithin(root: string, candidate: string): boolean {
  const comparisonRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const comparisonCandidate =
    process.platform === "win32" ? candidate.toLowerCase() : candidate;
  return (
    comparisonCandidate === comparisonRoot ||
    comparisonCandidate.startsWith(`${comparisonRoot}${sep}`)
  );
}

function checkedAbsolutePath(
  repositoryRoot: string,
  candidate: string,
  label: string,
  allowRoot = false,
): string {
  const absolute = resolve(repositoryRoot, candidate);
  if (!pathWithin(repositoryRoot, absolute) || (!allowRoot && absolute === repositoryRoot)) {
    fail("UNSAFE_PATH", `${label} must stay inside the repository root`);
  }
  return absolute;
}

function relativePath(repositoryRoot: string, absolutePath: string, label: string): string {
  const value = relative(repositoryRoot, absolutePath).replaceAll("\\", "/");
  return exactRelativePath(value, label);
}

function assertExistingFileInsideRoot(
  realRepositoryRoot: string,
  path: string,
  label: string,
): void {
  if (!existsSync(path)) fail("ARTIFACT_MISSING", `${label} does not exist: ${path}`);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail("ARTIFACT_NOT_REGULAR", `${label} must be a regular non-symlink file`);
  }
  const realPath = realpathSync.native(path);
  if (!pathWithin(realRepositoryRoot, realPath)) {
    fail("UNSAFE_PATH", `${label} resolves outside the repository root`);
  }
}

function assertParentInsideRoot(
  realRepositoryRoot: string,
  path: string,
  label: string,
): void {
  const parent = dirname(path);
  const realParent = realpathSync.native(parent);
  if (!pathWithin(realRepositoryRoot, realParent)) {
    fail("UNSAFE_PATH", `${label} parent resolves outside the repository root`);
  }
}

function fsyncFile(path: string): void {
  // Windows does not permit FlushFileBuffers on the read-only handle returned
  // by O_RDONLY. O_RDWR performs no mutation here; it only gives fsync a
  // flush-capable handle. POSIX accepts the same form for regular files.
  const descriptor = openSync(path, fsConstants.O_RDWR);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function fsyncDirectoryWhereSupported(path: string): void {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, fsConstants.O_RDONLY);
    fsyncSync(descriptor);
  } catch (error) {
    const code = isObject(error) && typeof error.code === "string" ? error.code : "";
    if (
      process.platform !== "win32" ||
      !["EACCES", "EBADF", "EINVAL", "EISDIR", "ENOTSUP", "EPERM"].includes(code)
    ) {
      throw error;
    }
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function fsyncDirectoryChain(repositoryRoot: string, startPath: string): void {
  let current = resolve(startPath);
  while (pathWithin(repositoryRoot, current)) {
    fsyncDirectoryWhereSupported(current);
    if (current === repositoryRoot) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function writeAll(descriptor: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
    if (written <= 0) {
      fail("INVALID_ARGUMENT", "file write made no progress");
    }
    offset += written;
  }
}

interface StreamedFileIdentity {
  byteLength: number;
  sha256: string;
}

function sameOpenFileState(
  left: ReturnType<typeof fstatSync>,
  right: ReturnType<typeof fstatSync>,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

/** Hashes with one fixed buffer and fails closed if the open file mutates. */
function streamedFileIdentity(path: string, label: string): StreamedFileIdentity {
  const descriptor = openSync(path, fsConstants.O_RDONLY);
  const buffer = Buffer.allocUnsafe(DATA_GO_CONTRACT_PUBLISH_IO_CHUNK_BYTES);
  const hash = createHash("sha256");
  let byteLength = 0;
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile()) {
      fail("ARTIFACT_NOT_REGULAR", `${label} must remain a regular file`);
    }
    while (true) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
      byteLength += count;
    }
    const after = fstatSync(descriptor);
    if (!sameOpenFileState(before, after) || byteLength !== before.size) {
      fail("ARTIFACT_HASH_MISMATCH", `${label} changed while it was being hashed`);
    }
  } finally {
    closeSync(descriptor);
  }
  return { byteLength, sha256: hash.digest("hex") };
}

function atomicReplace(path: string, bytes: Buffer, mode = 0o600): void {
  const parent = dirname(path);
  const temporaryPath = resolve(
    parent,
    `.${path.slice(path.lastIndexOf(sep) + 1)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      temporaryPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      mode,
    );
    writeAll(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporaryPath, path);
    fsyncDirectoryWhereSupported(parent);
  } catch (error) {
    if (descriptor !== null) closeSync(descriptor);
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
}

/** Copies and verifies the stable source with one fixed-size buffer. */
function atomicReplaceFromFile(
  path: string,
  sourcePath: string,
  expected: StreamedFileIdentity,
  mode = 0o600,
): void {
  const parent = dirname(path);
  const temporaryPath = resolve(
    parent,
    `.${path.slice(path.lastIndexOf(sep) + 1)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let sourceDescriptor: number | null = null;
  let targetDescriptor: number | null = null;
  try {
    sourceDescriptor = openSync(sourcePath, fsConstants.O_RDONLY);
    const before = fstatSync(sourceDescriptor);
    if (!before.isFile()) {
      fail("ARTIFACT_NOT_REGULAR", "stable source must remain a regular file");
    }
    targetDescriptor = openSync(
      temporaryPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      mode,
    );
    const buffer = Buffer.allocUnsafe(DATA_GO_CONTRACT_PUBLISH_IO_CHUNK_BYTES);
    const hash = createHash("sha256");
    let byteLength = 0;
    while (true) {
      const count = readSync(
        sourceDescriptor,
        buffer,
        0,
        buffer.length,
        null,
      );
      if (count === 0) break;
      const chunk = buffer.subarray(0, count);
      hash.update(chunk);
      writeAll(targetDescriptor, chunk);
      byteLength += count;
    }
    const after = fstatSync(sourceDescriptor);
    const digest = hash.digest("hex");
    if (!sameOpenFileState(before, after)) {
      fail("ARTIFACT_HASH_MISMATCH", "stable source changed while it was copied");
    }
    if (byteLength !== expected.byteLength) {
      fail(
        "ARTIFACT_SIZE_MISMATCH",
        `stable source expected ${expected.byteLength} bytes, observed ${byteLength}`,
      );
    }
    if (digest !== expected.sha256) {
      fail(
        "ARTIFACT_HASH_MISMATCH",
        `stable source expected ${expected.sha256}, observed ${digest}`,
      );
    }
    fsyncSync(targetDescriptor);
    closeSync(targetDescriptor);
    targetDescriptor = null;
    closeSync(sourceDescriptor);
    sourceDescriptor = null;
    renameSync(temporaryPath, path);
    fsyncDirectoryWhereSupported(parent);
  } catch (error) {
    if (targetDescriptor !== null) closeSync(targetDescriptor);
    if (sourceDescriptor !== null) closeSync(sourceDescriptor);
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
}

function artifactDescriptor(
  repositoryRoot: string,
  realRepositoryRoot: string,
  artifactId: string,
  role: DataGoContractPublishArtifactRole,
  inputPath: string,
): DataGoContractPublishArtifactDescriptor {
  exactArtifactId(artifactId, "artifactId");
  const path = checkedAbsolutePath(repositoryRoot, inputPath, `artifact ${artifactId}`);
  assertExistingFileInsideRoot(realRepositoryRoot, path, `artifact ${artifactId}`);
  const identity = streamedFileIdentity(path, `artifact ${artifactId}`);
  fsyncFile(path);
  fsyncDirectoryChain(repositoryRoot, dirname(path));
  return {
    artifact_id: artifactId,
    role,
    path: relativePath(repositoryRoot, path, `artifact ${artifactId} path`),
    byte_length: identity.byteLength,
    sha256: identity.sha256,
  };
}

function envelope(body: DataGoContractPublishJournalBody): DataGoContractPublishJournal {
  return {
    ...body,
    integrity: {
      algorithm: "SHA-256",
      canonical_body_sha256: sha256(canonicalJson(body)),
    },
  };
}

function parseArtifactDescriptor(
  value: unknown,
  index: number,
): DataGoContractPublishArtifactDescriptor {
  if (!isObject(value)) {
    fail("MALFORMED_JOURNAL", `artifacts[${index}] must be an object`);
  }
  exactKeys(
    value,
    ["artifact_id", "role", "path", "byte_length", "sha256"],
    `artifacts[${index}]`,
  );
  const role = value.role;
  if (role !== "REPORT" && role !== "RUN_REGISTRY" && role !== "PORTABLE") {
    fail("MALFORMED_JOURNAL", `artifacts[${index}].role is unsupported`);
  }
  return {
    artifact_id: exactArtifactId(value.artifact_id, `artifacts[${index}].artifact_id`),
    role,
    path: exactRelativePath(value.path, `artifacts[${index}].path`),
    byte_length: exactByteLength(value.byte_length, `artifacts[${index}].byte_length`),
    sha256: exactSha256(value.sha256, `artifacts[${index}].sha256`),
  };
}

function parsePreviousTarget(value: unknown): DataGoContractPublishPreviousTarget | null {
  if (value === null) return null;
  if (!isObject(value)) {
    fail("MALFORMED_JOURNAL", "stable_publish.previous_target must be null or an object");
  }
  exactKeys(value, ["byte_length", "sha256"], "stable_publish.previous_target");
  return {
    byte_length: exactByteLength(
      value.byte_length,
      "stable_publish.previous_target.byte_length",
    ),
    sha256: exactSha256(value.sha256, "stable_publish.previous_target.sha256"),
  };
}

function parseJournal(raw: string): DataGoContractPublishJournal {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(
      "MALFORMED_JOURNAL",
      `journal is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isObject(parsed)) fail("MALFORMED_JOURNAL", "journal must be an object");
  exactKeys(
    parsed,
    [
      "schema_version",
      "journal_id",
      "source_id",
      "epoch_id",
      "run_id",
      "expected_database_status",
      "phase",
      "created_at",
      "updated_at",
      "artifacts",
      "stable_publish",
      "integrity",
    ],
    "journal",
  );
  if (parsed.schema_version !== DATA_GO_CONTRACT_PUBLISH_JOURNAL_SCHEMA) {
    fail("MALFORMED_JOURNAL", "unsupported journal schema_version");
  }
  if (parsed.expected_database_status !== "COMPLETE") {
    fail("MALFORMED_JOURNAL", "expected_database_status must be COMPLETE");
  }
  const phase = parsed.phase;
  if (
    phase !== "PREPARED" &&
    phase !== "STABLE_PUBLISHED" &&
    phase !== "DATABASE_FINALIZED"
  ) {
    fail("MALFORMED_JOURNAL", "journal phase is unsupported");
  }
  if (!Array.isArray(parsed.artifacts) || parsed.artifacts.length < 3) {
    fail(
      "MALFORMED_JOURNAL",
      "journal must contain report, run-registry, and at least one portable artifact",
    );
  }
  const artifacts = parsed.artifacts.map(parseArtifactDescriptor);
  const artifactIds = new Set(artifacts.map((artifact) => artifact.artifact_id));
  const artifactPaths = new Set(artifacts.map((artifact) => artifact.path));
  if (artifactIds.size !== artifacts.length || artifactPaths.size !== artifacts.length) {
    fail("MALFORMED_JOURNAL", "artifact IDs and paths must be unique");
  }
  if (artifacts.filter((artifact) => artifact.role === "REPORT").length !== 1) {
    fail("MALFORMED_JOURNAL", "journal must contain exactly one REPORT artifact");
  }
  if (artifacts.filter((artifact) => artifact.role === "RUN_REGISTRY").length !== 1) {
    fail("MALFORMED_JOURNAL", "journal must contain exactly one RUN_REGISTRY artifact");
  }
  if (!artifacts.some((artifact) => artifact.role === "PORTABLE")) {
    fail("MALFORMED_JOURNAL", "journal must contain at least one PORTABLE artifact");
  }
  if (!isObject(parsed.stable_publish)) {
    fail("MALFORMED_JOURNAL", "stable_publish must be an object");
  }
  exactKeys(
    parsed.stable_publish,
    [
      "source_artifact_id",
      "target_path",
      "byte_length",
      "sha256",
      "previous_target",
    ],
    "stable_publish",
  );
  if (!isObject(parsed.integrity)) {
    fail("MALFORMED_JOURNAL", "integrity must be an object");
  }
  exactKeys(
    parsed.integrity,
    ["algorithm", "canonical_body_sha256"],
    "integrity",
  );
  if (parsed.integrity.algorithm !== "SHA-256") {
    fail("MALFORMED_JOURNAL", "integrity.algorithm must be SHA-256");
  }
  const journal: DataGoContractPublishJournal = {
    schema_version: DATA_GO_CONTRACT_PUBLISH_JOURNAL_SCHEMA,
    journal_id: exactSha256(parsed.journal_id, "journal_id"),
    source_id: exactNonEmptyString(parsed.source_id, "source_id"),
    epoch_id: exactNonEmptyString(parsed.epoch_id, "epoch_id"),
    run_id: exactNonEmptyString(parsed.run_id, "run_id"),
    expected_database_status: "COMPLETE",
    phase,
    created_at: exactTimestamp(parsed.created_at, "created_at"),
    updated_at: exactTimestamp(parsed.updated_at, "updated_at"),
    artifacts,
    stable_publish: {
      source_artifact_id: exactArtifactId(
        parsed.stable_publish.source_artifact_id,
        "stable_publish.source_artifact_id",
      ),
      target_path: exactRelativePath(
        parsed.stable_publish.target_path,
        "stable_publish.target_path",
      ),
      byte_length: exactByteLength(
        parsed.stable_publish.byte_length,
        "stable_publish.byte_length",
      ),
      sha256: exactSha256(parsed.stable_publish.sha256, "stable_publish.sha256"),
      previous_target: parsePreviousTarget(parsed.stable_publish.previous_target),
    },
    integrity: {
      algorithm: "SHA-256",
      canonical_body_sha256: exactSha256(
        parsed.integrity.canonical_body_sha256,
        "integrity.canonical_body_sha256",
      ),
    },
  };
  const { integrity: _integrity, ...body } = journal;
  const actualIntegrity = sha256(canonicalJson(body));
  if (actualIntegrity !== journal.integrity.canonical_body_sha256) {
    fail("JOURNAL_INTEGRITY_MISMATCH", "journal body checksum does not match");
  }
  const stableSource = artifacts.find(
    (artifact) => artifact.artifact_id === journal.stable_publish.source_artifact_id,
  );
  if (stableSource === undefined || stableSource.role !== "RUN_REGISTRY") {
    fail(
      "MALFORMED_JOURNAL",
      "stable source must identify the RUN_REGISTRY artifact",
    );
  }
  if (
    stableSource.sha256 !== journal.stable_publish.sha256 ||
    stableSource.byte_length !== journal.stable_publish.byte_length
  ) {
    fail("MALFORMED_JOURNAL", "stable publish digest must match its source artifact");
  }
  const expectedJournalId = sha256(
    canonicalJson({
      schema_version: journal.schema_version,
      source_id: journal.source_id,
      epoch_id: journal.epoch_id,
      run_id: journal.run_id,
      stable_target_path: journal.stable_publish.target_path,
      stable_sha256: journal.stable_publish.sha256,
    }),
  );
  if (journal.journal_id !== expectedJournalId) {
    fail("MALFORMED_JOURNAL", "journal_id does not match the immutable publish identity");
  }
  if (artifactPaths.has(journal.stable_publish.target_path)) {
    fail("MALFORMED_JOURNAL", "stable target must not alias a run artifact");
  }
  return journal;
}

function validateJsonArtifactIdentity(
  path: string,
  descriptor: DataGoContractPublishArtifactDescriptor,
  journal: DataGoContractPublishJournal,
): void {
  if (descriptor.role !== "REPORT" && descriptor.role !== "RUN_REGISTRY") return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(
      "INVALID_ARTIFACT_CONTENT",
      `${descriptor.artifact_id} is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!isObject(parsed)) {
    fail("INVALID_ARTIFACT_CONTENT", `${descriptor.artifact_id} must be a JSON object`);
  }
  if (
    parsed.run_id !== journal.run_id ||
    parsed.source_id !== journal.source_id ||
    parsed.status !== "COMPLETE"
  ) {
    fail(
      "INVALID_ARTIFACT_CONTENT",
      `${descriptor.artifact_id} identity/status does not match the COMPLETE journal run`,
    );
  }
  if (descriptor.role === "REPORT" && parsed.epoch_id !== journal.epoch_id) {
    fail(
      "INVALID_ARTIFACT_CONTENT",
      `${descriptor.artifact_id} epoch_id does not match the journal`,
    );
  }
}

function trustedLocation(options: DataGoContractPublishJournalLocation): TrustedLocation {
  const repositoryRoot = resolve(options.repositoryRoot);
  if (!existsSync(repositoryRoot) || !lstatSync(repositoryRoot).isDirectory()) {
    fail("INVALID_ARGUMENT", "repositoryRoot must be an existing directory");
  }
  const realRepositoryRoot = realpathSync.native(repositoryRoot);
  const journalPath = checkedAbsolutePath(
    repositoryRoot,
    options.journalPath,
    "journalPath",
  );
  const stableTargetPath = checkedAbsolutePath(
    repositoryRoot,
    options.expectedStableTargetPath,
    "expectedStableTargetPath",
  );
  return { repositoryRoot, realRepositoryRoot, journalPath, stableTargetPath };
}

function validateArtifactFiles(
  location: TrustedLocation,
  journal: DataGoContractPublishJournal,
): void {
  for (const artifact of journal.artifacts) {
    const path = checkedAbsolutePath(
      location.repositoryRoot,
      artifact.path,
      `artifact ${artifact.artifact_id}`,
    );
    assertExistingFileInsideRoot(
      location.realRepositoryRoot,
      path,
      `artifact ${artifact.artifact_id}`,
    );
    const identity = streamedFileIdentity(path, `artifact ${artifact.artifact_id}`);
    if (identity.byteLength !== artifact.byte_length) {
      fail(
        "ARTIFACT_SIZE_MISMATCH",
        `${artifact.artifact_id} expected ${artifact.byte_length} bytes, observed ${identity.byteLength}`,
      );
    }
    if (identity.sha256 !== artifact.sha256) {
      fail(
        "ARTIFACT_HASH_MISMATCH",
        `${artifact.artifact_id} expected ${artifact.sha256}, observed ${identity.sha256}`,
      );
    }
    validateJsonArtifactIdentity(path, artifact, journal);
  }
}

function loadVerifiedJournal(
  options: DataGoContractPublishJournalLocation,
): { location: TrustedLocation; journal: DataGoContractPublishJournal } {
  const location = trustedLocation(options);
  assertExistingFileInsideRoot(location.realRepositoryRoot, location.journalPath, "journal");
  const journal = parseJournal(readFileSync(location.journalPath, "utf8"));
  if (journal.source_id !== options.expectedSourceId) {
    fail("MALFORMED_JOURNAL", "journal source_id does not match the trusted source");
  }
  const expectedTargetRelative = relativePath(
    location.repositoryRoot,
    location.stableTargetPath,
    "expected stable target",
  );
  if (journal.stable_publish.target_path !== expectedTargetRelative) {
    fail(
      "MALFORMED_JOURNAL",
      "journal stable target does not match the trusted stable target",
    );
  }
  validateArtifactFiles(location, journal);
  return { location, journal };
}

function writeJournal(
  location: TrustedLocation,
  body: DataGoContractPublishJournalBody,
): DataGoContractPublishJournal {
  const journal = envelope(body);
  atomicReplace(
    location.journalPath,
    Buffer.from(`${JSON.stringify(journal, null, 2)}\n`, "utf8"),
  );
  return journal;
}

function advancePhase(
  location: TrustedLocation,
  journal: DataGoContractPublishJournal,
  phase: DataGoContractPublishPhase,
  now: () => string,
): DataGoContractPublishJournal {
  const { integrity: _integrity, ...body } = journal;
  return writeJournal(location, {
    ...body,
    phase,
    updated_at: now(),
  });
}

type StableTargetState = "EXPECTED" | "PREVIOUS" | "ABSENT_PREVIOUS";

function stableTargetState(
  location: TrustedLocation,
  journal: DataGoContractPublishJournal,
): StableTargetState {
  const target = location.stableTargetPath;
  if (!existsSync(target)) {
    if (journal.stable_publish.previous_target === null) return "ABSENT_PREVIOUS";
    fail("STABLE_TARGET_CONFLICT", "previous stable target is unexpectedly missing");
  }
  assertExistingFileInsideRoot(location.realRepositoryRoot, target, "stable target");
  const identity = streamedFileIdentity(target, "stable target");
  if (
    identity.sha256 === journal.stable_publish.sha256 &&
    identity.byteLength === journal.stable_publish.byte_length
  ) {
    return "EXPECTED";
  }
  const previous = journal.stable_publish.previous_target;
  if (
    previous !== null &&
    identity.sha256 === previous.sha256 &&
    identity.byteLength === previous.byte_length
  ) {
    return "PREVIOUS";
  }
  fail(
    "STABLE_TARGET_CONFLICT",
    `stable target has an unrecognized digest ${identity.sha256}`,
  );
}

function requireExpectedStableTarget(
  location: TrustedLocation,
  journal: DataGoContractPublishJournal,
): void {
  if (stableTargetState(location, journal) !== "EXPECTED") {
    fail("STABLE_TARGET_CONFLICT", "stable target does not contain the prepared run");
  }
}

function assertDatabaseFinalized(state: DataGoContractPublishDatabaseState): void {
  if (state.runStatus !== "COMPLETE" || !state.reconciliationFinalized) {
    fail(
      "DATABASE_FINALIZATION_INCOMPLETE",
      `expected COMPLETE/reconciled database state, observed ${state.runStatus}/${state.reconciliationFinalized}`,
    );
  }
}

function assertPublishableRunState(state: DataGoContractPublishDatabaseState): void {
  if (
    state.runStatus === "FAILED" ||
    state.runStatus === "PARTIAL" ||
    state.runStatus === "MISSING"
  ) {
    fail(
      "RUN_NOT_PUBLISHABLE",
      `pending journal run is ${state.runStatus}; recovery will not publish or resurrect it`,
    );
  }
}

/**
 * Durably records an eligible COMPLETE artifact set while its crawl_run is
 * still RUNNING. Every artifact is flushed, hashed, and identity-checked
 * before the journal's atomic rename makes the publish intent visible.
 */
export function prepareDataGoContractPublishJournal(
  options: PrepareDataGoContractPublishJournalOptions,
): DataGoContractPublishJournal {
  assertIdentifier(options.sourceId, "sourceId");
  assertIdentifier(options.epochId, "epochId");
  assertIdentifier(options.runId, "runId");
  if (options.portableArtifacts.length === 0) {
    fail("INVALID_ARGUMENT", "at least one portable artifact is required");
  }
  const repositoryRoot = resolve(options.repositoryRoot);
  if (!existsSync(repositoryRoot) || !lstatSync(repositoryRoot).isDirectory()) {
    fail("INVALID_ARGUMENT", "repositoryRoot must be an existing directory");
  }
  const realRepositoryRoot = realpathSync.native(repositoryRoot);
  const journalPath = checkedAbsolutePath(repositoryRoot, options.journalPath, "journalPath");
  const stableTargetPath = checkedAbsolutePath(
    repositoryRoot,
    options.stableTargetPath,
    "stableTargetPath",
  );
  mkdirSync(dirname(journalPath), { recursive: true });
  mkdirSync(dirname(stableTargetPath), { recursive: true });
  assertParentInsideRoot(realRepositoryRoot, journalPath, "journalPath");
  assertParentInsideRoot(realRepositoryRoot, stableTargetPath, "stableTargetPath");
  fsyncDirectoryChain(repositoryRoot, dirname(journalPath));
  fsyncDirectoryChain(repositoryRoot, dirname(stableTargetPath));
  if (existsSync(journalPath)) {
    fail("JOURNAL_ALREADY_EXISTS", "recover or explicitly clear the pending journal first");
  }
  const artifacts = [
    artifactDescriptor(
      repositoryRoot,
      realRepositoryRoot,
      "report",
      "REPORT",
      options.reportPath,
    ),
    artifactDescriptor(
      repositoryRoot,
      realRepositoryRoot,
      "run-registry",
      "RUN_REGISTRY",
      options.runRegistryPath,
    ),
    ...options.portableArtifacts.map((artifact) =>
      artifactDescriptor(
        repositoryRoot,
        realRepositoryRoot,
        artifact.artifactId,
        "PORTABLE",
        artifact.path,
      ),
    ),
  ];
  if (new Set(artifacts.map((artifact) => artifact.artifact_id)).size !== artifacts.length) {
    fail("INVALID_ARGUMENT", "artifact IDs must be unique");
  }
  if (new Set(artifacts.map((artifact) => artifact.path)).size !== artifacts.length) {
    fail("INVALID_ARGUMENT", "artifact paths must be unique");
  }
  const targetRelative = relativePath(repositoryRoot, stableTargetPath, "stable target");
  if (artifacts.some((artifact) => artifact.path === targetRelative)) {
    fail("INVALID_ARGUMENT", "stable target must not alias a run artifact");
  }
  const journalRelative = relativePath(repositoryRoot, journalPath, "journal path");
  if (artifacts.some((artifact) => artifact.path === journalRelative)) {
    fail("INVALID_ARGUMENT", "journal must not alias a run artifact");
  }
  if (journalRelative === targetRelative) {
    fail("INVALID_ARGUMENT", "journal and stable target paths must be distinct");
  }
  const previousTarget = existsSync(stableTargetPath)
    ? (() => {
        assertExistingFileInsideRoot(
          realRepositoryRoot,
          stableTargetPath,
          "previous stable target",
        );
        const identity = streamedFileIdentity(
          stableTargetPath,
          "previous stable target",
        );
        fsyncFile(stableTargetPath);
        fsyncDirectoryChain(repositoryRoot, dirname(stableTargetPath));
        return {
          byte_length: identity.byteLength,
          sha256: identity.sha256,
        };
      })()
    : null;
  const runRegistry = artifacts.find((artifact) => artifact.role === "RUN_REGISTRY")!;
  const now = options.now ?? (() => new Date().toISOString());
  const timestamp = now();
  const identity = {
    schema_version: DATA_GO_CONTRACT_PUBLISH_JOURNAL_SCHEMA,
    source_id: options.sourceId,
    epoch_id: options.epochId,
    run_id: options.runId,
    stable_target_path: targetRelative,
    stable_sha256: runRegistry.sha256,
  };
  const body: DataGoContractPublishJournalBody = {
    schema_version: DATA_GO_CONTRACT_PUBLISH_JOURNAL_SCHEMA,
    journal_id: sha256(canonicalJson(identity)),
    source_id: options.sourceId,
    epoch_id: options.epochId,
    run_id: options.runId,
    expected_database_status: "COMPLETE",
    phase: "PREPARED",
    created_at: timestamp,
    updated_at: timestamp,
    artifacts,
    stable_publish: {
      source_artifact_id: runRegistry.artifact_id,
      target_path: targetRelative,
      byte_length: runRegistry.byte_length,
      sha256: runRegistry.sha256,
      previous_target: previousTarget,
    },
  };
  const location: TrustedLocation = {
    repositoryRoot,
    realRepositoryRoot,
    journalPath,
    stableTargetPath,
  };
  const prepared = envelope(body);
  validateArtifactFiles(location, prepared);
  return writeJournal(location, body);
}

/** Reads and fully verifies a pending journal without changing any state. */
export function readDataGoContractPublishJournal(
  options: DataGoContractPublishJournalLocation,
): DataGoContractPublishJournal | null {
  const location = trustedLocation(options);
  if (!existsSync(location.journalPath)) return null;
  return loadVerifiedJournal(options).journal;
}

/**
 * Atomically publishes the prepared run registry. It is safe to call again
 * after a crash on either side of the stable-file rename.
 */
export function publishDataGoContractStablePointer(
  options: DataGoContractPublishJournalLocation & {
    faultInjector?: DataGoContractPublishRecoveryOptions["faultInjector"];
  },
): DataGoContractPublishJournal {
  const { location, journal } = loadVerifiedJournal(options);
  if (journal.phase === "DATABASE_FINALIZED") {
    requireExpectedStableTarget(location, journal);
    return journal;
  }
  if (journal.phase === "STABLE_PUBLISHED") {
    requireExpectedStableTarget(location, journal);
    return journal;
  }
  if (journal.phase !== "PREPARED") {
    fail("INVALID_JOURNAL_PHASE", `cannot publish from ${String(journal.phase)}`);
  }
  const targetState = stableTargetState(location, journal);
  if (targetState !== "EXPECTED") {
    const source = journal.artifacts.find(
      (artifact) => artifact.artifact_id === journal.stable_publish.source_artifact_id,
    )!;
    const sourcePath = checkedAbsolutePath(
      location.repositoryRoot,
      source.path,
      "stable source",
    );
    const sourceIdentity = streamedFileIdentity(sourcePath, "stable source");
    if (
      sourceIdentity.byteLength !== source.byte_length ||
      sourceIdentity.sha256 !== source.sha256
    ) {
      fail("ARTIFACT_HASH_MISMATCH", "stable source changed after journal verification");
    }
    options.faultInjector?.("BEFORE_STABLE_RENAME", journal);
    atomicReplaceFromFile(
      location.stableTargetPath,
      sourcePath,
      { byteLength: source.byte_length, sha256: source.sha256 },
      lstatSync(sourcePath).mode & 0o777,
    );
    options.faultInjector?.("AFTER_STABLE_RENAME", journal);
  }
  requireExpectedStableTarget(location, journal);
  return advancePhase(
    location,
    journal,
    "STABLE_PUBLISHED",
    options.now ?? (() => new Date().toISOString()),
  );
}

/**
 * Records that the caller's DB transaction committed both crawl_run COMPLETE
 * and its reconciliation. This function never performs that DB transaction.
 */
export async function markDataGoContractPublishDatabaseFinalized(
  options: DataGoContractPublishJournalLocation & {
    readDatabaseState: DataGoContractPublishRecoveryOptions["readDatabaseState"];
  },
): Promise<DataGoContractPublishJournal> {
  const { location, journal } = loadVerifiedJournal(options);
  if (journal.phase === "PREPARED") {
    fail(
      "INVALID_JOURNAL_PHASE",
      "stable pointer must be published before database finalization is recorded",
    );
  }
  requireExpectedStableTarget(location, journal);
  const databaseState = await options.readDatabaseState(journal);
  assertDatabaseFinalized(databaseState);
  if (journal.phase === "DATABASE_FINALIZED") return journal;
  return advancePhase(
    location,
    journal,
    "DATABASE_FINALIZED",
    options.now ?? (() => new Date().toISOString()),
  );
}

/** Removes only a DATABASE_FINALIZED journal whose stable target still verifies. */
export function clearDataGoContractPublishJournal(
  options: DataGoContractPublishJournalLocation,
): void {
  const { location, journal } = loadVerifiedJournal(options);
  if (journal.phase !== "DATABASE_FINALIZED") {
    fail(
      "INVALID_JOURNAL_PHASE",
      `journal cannot be cleared from ${journal.phase}`,
    );
  }
  requireExpectedStableTarget(location, journal);
  unlinkSync(location.journalPath);
  fsyncDirectoryWhereSupported(dirname(location.journalPath));
}

/**
 * Replays a pending publish at startup. finalizeDatabase must be one atomic,
 * idempotent DB/reconciliation transaction. It is never invoked for FAILED,
 * PARTIAL, or missing runs; a post-COMMIT retry first observes COMPLETE and
 * therefore does not execute the transaction twice.
 */
export async function recoverDataGoContractPublishJournal(
  options: DataGoContractPublishRecoveryOptions,
): Promise<DataGoContractPublishRecoveryResult> {
  const location = trustedLocation(options);
  if (!existsSync(location.journalPath)) {
    return {
      status: "NO_PENDING_JOURNAL",
      run_id: null,
      stable_published: false,
      database_finalized: false,
    };
  }
  let { journal } = loadVerifiedJournal(options);
  let databaseState = await options.readDatabaseState(journal);
  assertPublishableRunState(databaseState);
  const startedWithExpectedStable =
    stableTargetState(location, journal) === "EXPECTED";
  if (journal.phase === "DATABASE_FINALIZED") {
    assertDatabaseFinalized(databaseState);
    requireExpectedStableTarget(location, journal);
    await options.finalizeReceipt?.(journal);
    clearDataGoContractPublishJournal(options);
    return {
      status: "RECOVERED",
      run_id: journal.run_id,
      stable_published: false,
      database_finalized: false,
    };
  }
  journal = publishDataGoContractStablePointer(options);
  databaseState = await options.readDatabaseState(journal);
  assertPublishableRunState(databaseState);
  let finalizedDatabase = false;
  if (
    databaseState.runStatus !== "COMPLETE" ||
    !databaseState.reconciliationFinalized
  ) {
    await options.finalizeDatabase(journal);
    finalizedDatabase = true;
    options.faultInjector?.("AFTER_DATABASE_FINALIZE", journal);
    databaseState = await options.readDatabaseState(journal);
  }
  assertDatabaseFinalized(databaseState);
  journal = await markDataGoContractPublishDatabaseFinalized({
    ...options,
    readDatabaseState: options.readDatabaseState,
  });
  options.faultInjector?.("AFTER_DATABASE_PHASE_UPDATE", journal);
  await options.finalizeReceipt?.(journal);
  clearDataGoContractPublishJournal(options);
  return {
    status: "RECOVERED",
    run_id: journal.run_id,
    stable_published: !startedWithExpectedStable,
    database_finalized: finalizedDatabase,
  };
}
