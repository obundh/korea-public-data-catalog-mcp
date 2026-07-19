import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { DatabaseSync } from "node:sqlite";

export const CANONICAL_SNAPSHOT_VERSION = "canonical-metadata-snapshot-v1";
export const SNAPSHOT_POINTER_VERSION = "canonical-snapshot-pointer-v1";
export const SNAPSHOT_RELEASE_VERSION = "canonical-snapshot-release-v1";

const SHA256 = /^[a-f0-9]{64}$/u;
const SAFE_ID = /^[A-Za-z0-9._-]+$/u;

export interface CanonicalSnapshotManifest {
  snapshot_version: typeof CANONICAL_SNAPSHOT_VERSION;
  epoch_id: string;
  cutoff_at: string;
  raw_observation_count: number;
  emitted_record_count: number;
  record_kind_counts: Record<string, number>;
  source_counts: Record<string, number>;
  source_record_type_counts: Record<string, number>;
  data_access_unit_count_before_dedup: number;
  data_access_unit_count_after_dedup: number;
  logical_dataset_count_before_dedup: number;
  logical_dataset_count_after_dedup: number;
  alias_collapsed_count: number;
  blocker_count: number;
  metadata_gap_record_count: number;
  unsupported_record_types: string[];
  jsonl_byte_length: number;
  content_sha256: string;
  summary_sha256: string;
}

export interface SnapshotInspection {
  byte_length: number;
  record_count: number;
  content_sha256: string;
  first_canonical_record_id: string | null;
  last_canonical_record_id: string | null;
}

export interface SnapshotDiff {
  base_snapshot_id: string | null;
  candidate_snapshot_id: string;
  added_count: number;
  changed_count: number;
  deleted_count: number;
  unchanged_count: number;
  previous_record_count: number;
  candidate_record_count: number;
  deletion_ratio: number;
  total_change_ratio: number;
  added_sample_ids: string[];
  changed_sample_ids: string[];
  deleted_sample_ids: string[];
}

export type PublicationStatus =
  | "PUBLISHED"
  | "ALREADY_PUBLISHED"
  | "HELD_FOR_REVIEW";

export interface SnapshotRelease {
  release_version: typeof SNAPSHOT_RELEASE_VERSION;
  snapshot_id: string;
  snapshot_version: typeof CANONICAL_SNAPSHOT_VERSION;
  epoch_id: string;
  cutoff_at: string;
  published_at: string;
  publication_status: "PUBLISHED" | "HELD_FOR_REVIEW";
  previous_snapshot_id: string | null;
  snapshot_file: string;
  candidate_manifest_file: string;
  search_index_file: string | null;
  search_index_manifest_file: string | null;
  search_index_sha256: string | null;
  search_index_byte_length: number | null;
  source_registry_sha256: string | null;
  emitted_record_count: number;
  jsonl_byte_length: number;
  content_sha256: string;
  summary_sha256: string;
  blocker_count: number;
  metadata_gap_record_count: number;
  unsupported_record_types: string[];
  diff: SnapshotDiff;
}

export interface SnapshotPointer {
  pointer_version: typeof SNAPSHOT_POINTER_VERSION;
  snapshot_id: string;
  release_manifest: string;
  published_at: string;
  previous_snapshot_id: string | null;
  content_sha256: string;
  search_index_sha256: string | null;
  emitted_record_count: number;
}

export interface PublishSnapshotOptions {
  candidateDataPath: string;
  candidateManifestPath: string;
  candidateSearchIndexPath?: string;
  candidateSearchIndexManifestPath?: string;
  releaseRoot: string;
  publishedAt?: string;
  maximumDeletionRatio?: number;
  maximumTotalChangeRatio?: number;
  approveDrift?: boolean;
  diffSampleLimit?: number;
}

export interface PublishSnapshotResult {
  status: PublicationStatus;
  snapshot_id: string;
  current_pointer_path: string;
  release_manifest_path: string;
  review_queue_path: string | null;
  previous_snapshot_id: string | null;
  diff: SnapshotDiff;
  last_known_good_preserved: boolean;
}

interface JsonlRow {
  canonical_record_id: string;
  line: string;
}

interface SearchIndexInspection {
  byte_length: number;
  sha256: string;
  record_count: number;
  source_registry_sha256: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${field} must be a non-negative safe integer`);
  }
  return value as number;
}

function countMap(value: unknown, field: string): Record<string, number> {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => compareCodePoints(left, right))
      .map(([key, count]) => [key, nonNegativeInteger(count, `${field}.${key}`)]),
  );
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${field} must be a string array`);
  }
  const result = value as string[];
  if (new Set(result).size !== result.length) {
    throw new Error(`${field} contains duplicates`);
  }
  return [...result];
}

export function compareCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left, (value) => value.codePointAt(0)!);
  const rightPoints = Array.from(right, (value) => value.codePointAt(0)!);
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    const difference = leftPoints[index]! - rightPoints[index]!;
    if (difference !== 0) return difference;
  }
  return leftPoints.length - rightPoints.length;
}

export function parseCanonicalSnapshotManifest(
  value: unknown,
): CanonicalSnapshotManifest {
  if (!isRecord(value)) throw new Error("snapshot manifest must be an object");
  if (value.snapshot_version !== CANONICAL_SNAPSHOT_VERSION) {
    throw new Error(`unsupported snapshot_version: ${String(value.snapshot_version)}`);
  }
  if (typeof value.epoch_id !== "string" || value.epoch_id.length === 0) {
    throw new Error("epoch_id must be a non-empty string");
  }
  if (typeof value.cutoff_at !== "string" || !Number.isFinite(Date.parse(value.cutoff_at))) {
    throw new Error("cutoff_at must be an ISO-compatible timestamp");
  }
  for (const field of ["content_sha256", "summary_sha256"] as const) {
    if (typeof value[field] !== "string" || !SHA256.test(value[field])) {
      throw new Error(`${field} must be a lowercase SHA-256 digest`);
    }
  }

  const manifest: CanonicalSnapshotManifest = {
    snapshot_version: CANONICAL_SNAPSHOT_VERSION,
    epoch_id: value.epoch_id,
    cutoff_at: value.cutoff_at,
    raw_observation_count: nonNegativeInteger(
      value.raw_observation_count,
      "raw_observation_count",
    ),
    emitted_record_count: nonNegativeInteger(
      value.emitted_record_count,
      "emitted_record_count",
    ),
    record_kind_counts: countMap(value.record_kind_counts, "record_kind_counts"),
    source_counts: countMap(value.source_counts, "source_counts"),
    source_record_type_counts: countMap(
      value.source_record_type_counts,
      "source_record_type_counts",
    ),
    data_access_unit_count_before_dedup: nonNegativeInteger(
      value.data_access_unit_count_before_dedup,
      "data_access_unit_count_before_dedup",
    ),
    data_access_unit_count_after_dedup: nonNegativeInteger(
      value.data_access_unit_count_after_dedup,
      "data_access_unit_count_after_dedup",
    ),
    logical_dataset_count_before_dedup: nonNegativeInteger(
      value.logical_dataset_count_before_dedup,
      "logical_dataset_count_before_dedup",
    ),
    logical_dataset_count_after_dedup: nonNegativeInteger(
      value.logical_dataset_count_after_dedup,
      "logical_dataset_count_after_dedup",
    ),
    alias_collapsed_count: nonNegativeInteger(
      value.alias_collapsed_count,
      "alias_collapsed_count",
    ),
    blocker_count: nonNegativeInteger(value.blocker_count, "blocker_count"),
    metadata_gap_record_count: nonNegativeInteger(
      value.metadata_gap_record_count,
      "metadata_gap_record_count",
    ),
    unsupported_record_types: stringArray(
      value.unsupported_record_types,
      "unsupported_record_types",
    ),
    jsonl_byte_length: nonNegativeInteger(
      value.jsonl_byte_length,
      "jsonl_byte_length",
    ),
    content_sha256: value.content_sha256 as string,
    summary_sha256: value.summary_sha256 as string,
  };

  const kindTotal = Object.values(manifest.record_kind_counts).reduce(
    (sum, count) => sum + count,
    0,
  );
  const sourceTotal = Object.values(manifest.source_counts).reduce(
    (sum, count) => sum + count,
    0,
  );
  if (kindTotal !== manifest.emitted_record_count) {
    throw new Error(
      `record_kind_counts total ${kindTotal} does not equal emitted_record_count ${manifest.emitted_record_count}`,
    );
  }
  if (sourceTotal !== manifest.emitted_record_count) {
    throw new Error(
      `source_counts total ${sourceTotal} does not equal emitted_record_count ${manifest.emitted_record_count}`,
    );
  }
  if (
    manifest.data_access_unit_count_after_dedup >
      manifest.data_access_unit_count_before_dedup ||
    manifest.logical_dataset_count_after_dedup >
      manifest.logical_dataset_count_before_dedup
  ) {
    throw new Error("post-dedup counts cannot exceed pre-dedup counts");
  }
  return manifest;
}

export function readCanonicalSnapshotManifest(
  manifestPath: string,
): CanonicalSnapshotManifest {
  return parseCanonicalSnapshotManifest(
    JSON.parse(readFileSync(manifestPath, "utf8")) as unknown,
  );
}

function parseJsonlLine(line: string, lineNumber: number): string {
  if (line.length === 0) throw new Error(`empty JSONL line at ${lineNumber}`);
  if (line.endsWith("\r")) {
    throw new Error(`canonical JSONL must use LF, not CRLF (line ${lineNumber})`);
  }
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch (error) {
    throw new Error(`invalid JSON on line ${lineNumber}: ${(error as Error).message}`);
  }
  if (!isRecord(value) || typeof value.canonical_record_id !== "string") {
    throw new Error(`line ${lineNumber} lacks canonical_record_id`);
  }
  if (value.canonical_record_id.length === 0) {
    throw new Error(`line ${lineNumber} has an empty canonical_record_id`);
  }
  return value.canonical_record_id;
}

export async function inspectCanonicalJsonl(
  dataPath: string,
): Promise<SnapshotInspection> {
  const hash = createHash("sha256");
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  let byteLength = 0;
  let recordCount = 0;
  let previousId: string | null = null;
  let firstId: string | null = null;
  let lastByte: number | null = null;

  const inspectLine = (line: string): void => {
    const id = parseJsonlLine(line, recordCount + 1);
    if (previousId !== null && compareCodePoints(previousId, id) >= 0) {
      throw new Error(
        `canonical_record_id order/uniqueness violation at line ${recordCount + 1}: ${previousId} >= ${id}`,
      );
    }
    firstId ??= id;
    previousId = id;
    recordCount += 1;
  };

  for await (const rawChunk of createReadStream(dataPath)) {
    const chunk = rawChunk as Buffer;
    hash.update(chunk);
    byteLength += chunk.length;
    if (chunk.length > 0) lastByte = chunk[chunk.length - 1]!;
    buffered += decoder.write(chunk);
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      inspectLine(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  }
  buffered += decoder.end();
  if (buffered.length > 0 || (byteLength > 0 && lastByte !== 0x0a)) {
    throw new Error("canonical JSONL must end with exactly one LF-terminated record");
  }

  return {
    byte_length: byteLength,
    record_count: recordCount,
    content_sha256: hash.digest("hex"),
    first_canonical_record_id: firstId,
    last_canonical_record_id: previousId,
  };
}

export async function verifyCanonicalSnapshot(
  dataPath: string,
  manifestPath: string,
): Promise<{ manifest: CanonicalSnapshotManifest; inspection: SnapshotInspection }> {
  const manifest = readCanonicalSnapshotManifest(manifestPath);
  const inspection = await inspectCanonicalJsonl(dataPath);
  if (inspection.record_count !== manifest.emitted_record_count) {
    throw new Error(
      `record count mismatch: observed=${inspection.record_count}, manifest=${manifest.emitted_record_count}`,
    );
  }
  if (inspection.byte_length !== manifest.jsonl_byte_length) {
    throw new Error(
      `byte length mismatch: observed=${inspection.byte_length}, manifest=${manifest.jsonl_byte_length}`,
    );
  }
  if (inspection.content_sha256 !== manifest.content_sha256) {
    throw new Error(
      `content hash mismatch: observed=${inspection.content_sha256}, manifest=${manifest.content_sha256}`,
    );
  }
  return { manifest, inspection };
}

async function inspectBinaryFile(path: string): Promise<{
  byte_length: number;
  sha256: string;
}> {
  const hash = createHash("sha256");
  let byteLength = 0;
  for await (const rawChunk of createReadStream(path)) {
    const chunk = rawChunk as Buffer;
    hash.update(chunk);
    byteLength += chunk.length;
  }
  return { byte_length: byteLength, sha256: hash.digest("hex") };
}

async function verifySearchIndex(
  indexPath: string,
  indexManifestPath: string,
  canonicalContentSha256: string,
): Promise<SearchIndexInspection> {
  const raw = JSON.parse(readFileSync(indexManifestPath, "utf8")) as unknown;
  if (!isRecord(raw) || raw.index_version !== "canonical-search-index-v1") {
    throw new Error("unsupported canonical search index manifest");
  }
  if (raw.canonical_content_sha256 !== canonicalContentSha256) {
    throw new Error("search index targets a different canonical snapshot");
  }
  if (typeof raw.sqlite_sha256 !== "string" || !SHA256.test(raw.sqlite_sha256)) {
    throw new Error("search index manifest has invalid sqlite_sha256");
  }
  if (
    typeof raw.source_registry_sha256 !== "string" ||
    !SHA256.test(raw.source_registry_sha256)
  ) {
    throw new Error("search index manifest has invalid source_registry_sha256");
  }
  const expectedBytes = nonNegativeInteger(
    raw.sqlite_byte_length,
    "search_index.sqlite_byte_length",
  );
  const expectedRecords = nonNegativeInteger(
    raw.record_count,
    "search_index.record_count",
  );
  const file = await inspectBinaryFile(indexPath);
  if (file.byte_length !== expectedBytes || file.sha256 !== raw.sqlite_sha256) {
    throw new Error("search index file does not match its manifest");
  }
  const database = new DatabaseSync(indexPath, { readOnly: true });
  try {
    const quick = database.prepare("PRAGMA quick_check").get() as {
      quick_check: string;
    };
    if (quick.quick_check !== "ok") {
      throw new Error(`search index quick_check=${quick.quick_check}`);
    }
    const count = database.prepare("SELECT COUNT(*) AS count FROM records").get() as {
      count: number;
    };
    if (count.count !== expectedRecords) {
      throw new Error("search index row count does not match its manifest");
    }
    const metadata = database
      .prepare("SELECT value_json FROM metadata WHERE key = 'canonical_content_sha256'")
      .get() as { value_json: string } | undefined;
    if (
      metadata === undefined ||
      JSON.parse(metadata.value_json) !== canonicalContentSha256
    ) {
      throw new Error("search index embedded snapshot hash is inconsistent");
    }
  } finally {
    database.close();
  }
  return {
    byte_length: file.byte_length,
    sha256: file.sha256,
    record_count: expectedRecords,
    source_registry_sha256: raw.source_registry_sha256,
  };
}

async function* readRows(dataPath: string): AsyncGenerator<JsonlRow> {
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  let lineNumber = 0;
  for await (const rawChunk of createReadStream(dataPath)) {
    buffered += decoder.write(rawChunk as Buffer);
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      lineNumber += 1;
      yield { canonical_record_id: parseJsonlLine(line, lineNumber), line };
      newline = buffered.indexOf("\n");
    }
  }
  buffered += decoder.end();
  if (buffered.length !== 0) {
    throw new Error("canonical JSONL diff input is not LF terminated");
  }
}

async function nextRow(
  iterator: AsyncIterator<JsonlRow>,
): Promise<JsonlRow | null> {
  const next = await iterator.next();
  return next.done ? null : next.value;
}

export async function diffCanonicalSnapshots(options: {
  baseDataPath: string | null;
  baseSnapshotId: string | null;
  candidateDataPath: string;
  candidateSnapshotId: string;
  previousRecordCount: number;
  candidateRecordCount: number;
  sampleLimit?: number;
}): Promise<SnapshotDiff> {
  const sampleLimit = options.sampleLimit ?? 25;
  if (!Number.isSafeInteger(sampleLimit) || sampleLimit < 0 || sampleLimit > 1_000) {
    throw new Error("sampleLimit must be an integer between 0 and 1000");
  }
  let added = 0;
  let changed = 0;
  let deleted = 0;
  let unchanged = 0;
  const addedSamples: string[] = [];
  const changedSamples: string[] = [];
  const deletedSamples: string[] = [];

  if (options.baseDataPath === null) {
    for await (const row of readRows(options.candidateDataPath)) {
      added += 1;
      if (addedSamples.length < sampleLimit) addedSamples.push(row.canonical_record_id);
    }
  } else {
    const base = readRows(options.baseDataPath)[Symbol.asyncIterator]();
    const candidate = readRows(options.candidateDataPath)[Symbol.asyncIterator]();
    let left = await nextRow(base);
    let right = await nextRow(candidate);
    while (left !== null || right !== null) {
      if (left === null) {
        added += 1;
        if (addedSamples.length < sampleLimit) {
          addedSamples.push(right!.canonical_record_id);
        }
        right = await nextRow(candidate);
        continue;
      }
      if (right === null) {
        deleted += 1;
        if (deletedSamples.length < sampleLimit) {
          deletedSamples.push(left.canonical_record_id);
        }
        left = await nextRow(base);
        continue;
      }
      const comparison = compareCodePoints(
        left.canonical_record_id,
        right.canonical_record_id,
      );
      if (comparison < 0) {
        deleted += 1;
        if (deletedSamples.length < sampleLimit) {
          deletedSamples.push(left.canonical_record_id);
        }
        left = await nextRow(base);
      } else if (comparison > 0) {
        added += 1;
        if (addedSamples.length < sampleLimit) {
          addedSamples.push(right.canonical_record_id);
        }
        right = await nextRow(candidate);
      } else {
        if (left.line === right.line) {
          unchanged += 1;
        } else {
          changed += 1;
          if (changedSamples.length < sampleLimit) {
            changedSamples.push(right.canonical_record_id);
          }
        }
        left = await nextRow(base);
        right = await nextRow(candidate);
      }
    }
  }

  if (added + changed + unchanged !== options.candidateRecordCount) {
    throw new Error("candidate diff cardinality does not match candidate manifest");
  }
  if (deleted + changed + unchanged !== options.previousRecordCount) {
    throw new Error("base diff cardinality does not match current release");
  }
  const denominator = Math.max(1, options.previousRecordCount);
  return {
    base_snapshot_id: options.baseSnapshotId,
    candidate_snapshot_id: options.candidateSnapshotId,
    added_count: added,
    changed_count: changed,
    deleted_count: deleted,
    unchanged_count: unchanged,
    previous_record_count: options.previousRecordCount,
    candidate_record_count: options.candidateRecordCount,
    deletion_ratio: deleted / denominator,
    total_change_ratio: (added + changed + deleted) / denominator,
    added_sample_ids: addedSamples,
    changed_sample_ids: changedSamples,
    deleted_sample_ids: deletedSamples,
  };
}

function assertRatio(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${field} must be between 0 and 1`);
  }
  return value;
}

function safeChild(root: string, child: string): string {
  const absoluteRoot = resolve(root);
  const absoluteChild = resolve(absoluteRoot, child);
  if (
    absoluteChild !== absoluteRoot &&
    !absoluteChild.startsWith(`${absoluteRoot}${sep}`)
  ) {
    throw new Error(`path escapes release root: ${child}`);
  }
  return absoluteChild;
}

function readPointer(releaseRoot: string): SnapshotPointer | null {
  const path = resolve(releaseRoot, "current.json");
  if (!existsSync(path)) return null;
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!isRecord(value) || value.pointer_version !== SNAPSHOT_POINTER_VERSION) {
    throw new Error("invalid current snapshot pointer");
  }
  for (const field of ["snapshot_id", "release_manifest", "published_at", "content_sha256"] as const) {
    if (typeof value[field] !== "string" || value[field].length === 0) {
      throw new Error(`invalid current snapshot pointer field ${field}`);
    }
  }
  if (
    value.previous_snapshot_id !== null &&
    typeof value.previous_snapshot_id !== "string"
  ) {
    throw new Error("invalid previous_snapshot_id in current pointer");
  }
  if (
    value.search_index_sha256 !== null &&
    (typeof value.search_index_sha256 !== "string" ||
      !SHA256.test(value.search_index_sha256))
  ) {
    throw new Error("invalid search_index_sha256 in current pointer");
  }
  return {
    pointer_version: SNAPSHOT_POINTER_VERSION,
    snapshot_id: value.snapshot_id as string,
    release_manifest: value.release_manifest as string,
    published_at: value.published_at as string,
    previous_snapshot_id: value.previous_snapshot_id as string | null,
    content_sha256: value.content_sha256 as string,
    search_index_sha256: value.search_index_sha256 as string | null,
    emitted_record_count: nonNegativeInteger(
      value.emitted_record_count,
      "current.emitted_record_count",
    ),
  };
}

function readRelease(path: string): SnapshotRelease {
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!isRecord(value) || value.release_version !== SNAPSHOT_RELEASE_VERSION) {
    throw new Error(`invalid release manifest: ${path}`);
  }
  return value as unknown as SnapshotRelease;
}

function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function atomicWrite(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp-${process.pid}`;
  rmSync(temporaryPath, { force: true });
  writeFileSync(temporaryPath, contents, { encoding: "utf8", flag: "wx" });
  renameSync(temporaryPath, path);
}

function snapshotId(
  manifest: CanonicalSnapshotManifest,
  searchIndexSha256: string | null,
): string {
  const epoch = manifest.epoch_id.replace(/[^A-Za-z0-9._-]+/gu, "-");
  const indexSuffix = searchIndexSha256 ? `-${searchIndexSha256.slice(0, 12)}` : "";
  const id = `${epoch}-${manifest.content_sha256.slice(0, 16)}${indexSuffix}`;
  if (!SAFE_ID.test(id)) throw new Error(`unsafe snapshot id: ${id}`);
  return id;
}

function releaseDataPath(releaseRoot: string, release: SnapshotRelease): string {
  return safeChild(releaseRoot, release.snapshot_file);
}

export async function verifyCurrentSnapshot(releaseRoot: string): Promise<{
  pointer: SnapshotPointer;
  release: SnapshotRelease;
  inspection: SnapshotInspection;
}> {
  const pointer = readPointer(releaseRoot);
  if (pointer === null) throw new Error("no current snapshot has been published");
  const releasePath = safeChild(releaseRoot, pointer.release_manifest);
  const release = readRelease(releasePath);
  if (
    release.snapshot_id !== pointer.snapshot_id ||
    release.content_sha256 !== pointer.content_sha256 ||
    release.search_index_sha256 !== pointer.search_index_sha256 ||
    release.emitted_record_count !== pointer.emitted_record_count ||
    release.publication_status !== "PUBLISHED"
  ) {
    throw new Error("current pointer and release manifest disagree");
  }
  const inspection = await inspectCanonicalJsonl(releaseDataPath(releaseRoot, release));
  if (
    inspection.content_sha256 !== release.content_sha256 ||
    inspection.byte_length !== release.jsonl_byte_length ||
    inspection.record_count !== release.emitted_record_count
  ) {
    throw new Error("published snapshot no longer matches its release manifest");
  }
  if (
    release.search_index_file !== null ||
    release.search_index_manifest_file !== null ||
    release.search_index_sha256 !== null
  ) {
    if (
      release.search_index_file === null ||
      release.search_index_manifest_file === null ||
      release.search_index_sha256 === null ||
      release.search_index_byte_length === null
    ) {
      throw new Error("published release has a partial search index reference");
    }
    const index = await verifySearchIndex(
      safeChild(releaseRoot, release.search_index_file),
      safeChild(releaseRoot, release.search_index_manifest_file),
      release.content_sha256,
    );
    if (
      index.sha256 !== release.search_index_sha256 ||
      index.byte_length !== release.search_index_byte_length ||
      index.source_registry_sha256 !== release.source_registry_sha256
    ) {
      throw new Error("published search index no longer matches release metadata");
    }
  }
  return { pointer, release, inspection };
}

export async function publishCanonicalSnapshot(
  options: PublishSnapshotOptions,
): Promise<PublishSnapshotResult> {
  const maximumDeletionRatio = assertRatio(
    options.maximumDeletionRatio ?? 0.2,
    "maximumDeletionRatio",
  );
  const maximumTotalChangeRatio = assertRatio(
    options.maximumTotalChangeRatio ?? 0.5,
    "maximumTotalChangeRatio",
  );
  const publishedAt = options.publishedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(publishedAt))) {
    throw new Error("publishedAt must be an ISO-compatible timestamp");
  }
  const releaseRoot = resolve(options.releaseRoot);
  const versionsRoot = resolve(releaseRoot, "versions");
  const reviewRoot = resolve(releaseRoot, "review-queue");
  mkdirSync(versionsRoot, { recursive: true });
  mkdirSync(reviewRoot, { recursive: true });

  const verified = await verifyCanonicalSnapshot(
    options.candidateDataPath,
    options.candidateManifestPath,
  );
  const hasIndexPath = options.candidateSearchIndexPath !== undefined;
  const hasIndexManifestPath =
    options.candidateSearchIndexManifestPath !== undefined;
  if (hasIndexPath !== hasIndexManifestPath) {
    throw new Error("search index file and manifest must be supplied together");
  }
  const candidateIndex = hasIndexPath
    ? await verifySearchIndex(
        options.candidateSearchIndexPath!,
        options.candidateSearchIndexManifestPath!,
        verified.manifest.content_sha256,
      )
    : null;
  const id = snapshotId(verified.manifest, candidateIndex?.sha256 ?? null);
  const current = readPointer(releaseRoot);
  const currentPointerPath = resolve(releaseRoot, "current.json");
  if (current?.snapshot_id === id) {
    const currentVerified = await verifyCurrentSnapshot(releaseRoot);
    return {
      status: "ALREADY_PUBLISHED",
      snapshot_id: id,
      current_pointer_path: currentPointerPath,
      release_manifest_path: safeChild(releaseRoot, current.release_manifest),
      review_queue_path: null,
      previous_snapshot_id: currentVerified.release.previous_snapshot_id,
      diff: currentVerified.release.diff,
      last_known_good_preserved: true,
    };
  }

  let priorRelease: SnapshotRelease | null = null;
  let priorDataPath: string | null = null;
  if (current !== null) {
    const currentVerified = await verifyCurrentSnapshot(releaseRoot);
    priorRelease = currentVerified.release;
    priorDataPath = releaseDataPath(releaseRoot, priorRelease);
  }
  const diff = await diffCanonicalSnapshots({
    baseDataPath: priorDataPath,
    baseSnapshotId: current?.snapshot_id ?? null,
    candidateDataPath: options.candidateDataPath,
    candidateSnapshotId: id,
    previousRecordCount: priorRelease?.emitted_record_count ?? 0,
    candidateRecordCount: verified.manifest.emitted_record_count,
    sampleLimit: options.diffSampleLimit,
  });
  const driftReasons = current === null
    ? []
    : [
        ...(diff.deletion_ratio > maximumDeletionRatio
          ? [`deletion_ratio ${diff.deletion_ratio} > ${maximumDeletionRatio}`]
          : []),
        ...(diff.total_change_ratio > maximumTotalChangeRatio
          ? [`total_change_ratio ${diff.total_change_ratio} > ${maximumTotalChangeRatio}`]
          : []),
      ];
  const held = driftReasons.length > 0 && options.approveDrift !== true;

  const finalDirectory = resolve(versionsRoot, id);
  const finalDataPath = resolve(finalDirectory, "canonical-metadata.jsonl");
  const finalCandidateManifestPath = resolve(finalDirectory, "candidate-manifest.json");
  const finalSearchIndexPath = resolve(finalDirectory, "canonical-search.sqlite3");
  const finalSearchIndexManifestPath = resolve(
    finalDirectory,
    "canonical-search.manifest.json",
  );
  const finalReleasePath = resolve(finalDirectory, "release.json");
  if (!existsSync(finalDirectory)) {
    const stagingDirectory = mkdtempSync(join(versionsRoot, ".staging-"));
    try {
      const stagedData = resolve(stagingDirectory, "canonical-metadata.jsonl");
      const stagedManifest = resolve(stagingDirectory, "candidate-manifest.json");
      copyFileSync(options.candidateDataPath, stagedData);
      copyFileSync(options.candidateManifestPath, stagedManifest);
      await verifyCanonicalSnapshot(stagedData, stagedManifest);
      if (candidateIndex !== null) {
        const stagedIndex = resolve(stagingDirectory, "canonical-search.sqlite3");
        const stagedIndexManifest = resolve(
          stagingDirectory,
          "canonical-search.manifest.json",
        );
        copyFileSync(options.candidateSearchIndexPath!, stagedIndex);
        copyFileSync(options.candidateSearchIndexManifestPath!, stagedIndexManifest);
        await verifySearchIndex(
          stagedIndex,
          stagedIndexManifest,
          verified.manifest.content_sha256,
        );
      }
      renameSync(stagingDirectory, finalDirectory);
    } catch (error) {
      rmSync(stagingDirectory, { recursive: true, force: true });
      throw error;
    }
  } else {
    const existing = await verifyCanonicalSnapshot(
      finalDataPath,
      finalCandidateManifestPath,
    );
    if (existing.manifest.content_sha256 !== verified.manifest.content_sha256) {
      throw new Error(`snapshot id collision at ${finalDirectory}`);
    }
    if (candidateIndex !== null) {
      const existingIndex = await verifySearchIndex(
        finalSearchIndexPath,
        finalSearchIndexManifestPath,
        verified.manifest.content_sha256,
      );
      if (existingIndex.sha256 !== candidateIndex.sha256) {
        throw new Error(`search index snapshot id collision at ${finalDirectory}`);
      }
    }
  }

  const releaseRelativeDirectory = relative(releaseRoot, finalDirectory).replaceAll("\\", "/");
  const release: SnapshotRelease = {
    release_version: SNAPSHOT_RELEASE_VERSION,
    snapshot_id: id,
    snapshot_version: CANONICAL_SNAPSHOT_VERSION,
    epoch_id: verified.manifest.epoch_id,
    cutoff_at: verified.manifest.cutoff_at,
    published_at: publishedAt,
    publication_status: held ? "HELD_FOR_REVIEW" : "PUBLISHED",
    previous_snapshot_id: current?.snapshot_id ?? null,
    snapshot_file: `${releaseRelativeDirectory}/canonical-metadata.jsonl`,
    candidate_manifest_file: `${releaseRelativeDirectory}/candidate-manifest.json`,
    search_index_file:
      candidateIndex === null
        ? null
        : `${releaseRelativeDirectory}/canonical-search.sqlite3`,
    search_index_manifest_file:
      candidateIndex === null
        ? null
        : `${releaseRelativeDirectory}/canonical-search.manifest.json`,
    search_index_sha256: candidateIndex?.sha256 ?? null,
    search_index_byte_length: candidateIndex?.byte_length ?? null,
    source_registry_sha256: candidateIndex?.source_registry_sha256 ?? null,
    emitted_record_count: verified.manifest.emitted_record_count,
    jsonl_byte_length: verified.manifest.jsonl_byte_length,
    content_sha256: verified.manifest.content_sha256,
    summary_sha256: verified.manifest.summary_sha256,
    blocker_count: verified.manifest.blocker_count,
    metadata_gap_record_count: verified.manifest.metadata_gap_record_count,
    unsupported_record_types: verified.manifest.unsupported_record_types,
    diff,
  };
  atomicWrite(finalReleasePath, stableJson(release));

  if (held) {
    const reviewPath = resolve(reviewRoot, `${id}.json`);
    atomicWrite(
      reviewPath,
      stableJson({
        review_version: "canonical-snapshot-drift-review-v1",
        snapshot_id: id,
        created_at: publishedAt,
        status: "AWAITING_MANUAL_APPROVAL",
        reasons: driftReasons,
        thresholds: {
          maximum_deletion_ratio: maximumDeletionRatio,
          maximum_total_change_ratio: maximumTotalChangeRatio,
        },
        diff,
        candidate_release_manifest: relative(releaseRoot, finalReleasePath).replaceAll(
          "\\",
          "/",
        ),
        retained_current_snapshot_id: current?.snapshot_id ?? null,
      }),
    );
    return {
      status: "HELD_FOR_REVIEW",
      snapshot_id: id,
      current_pointer_path: currentPointerPath,
      release_manifest_path: finalReleasePath,
      review_queue_path: reviewPath,
      previous_snapshot_id: current?.snapshot_id ?? null,
      diff,
      last_known_good_preserved: current !== null,
    };
  }

  const pointer: SnapshotPointer = {
    pointer_version: SNAPSHOT_POINTER_VERSION,
    snapshot_id: id,
    release_manifest: relative(releaseRoot, finalReleasePath).replaceAll("\\", "/"),
    published_at: publishedAt,
    previous_snapshot_id: current?.snapshot_id ?? null,
    content_sha256: verified.manifest.content_sha256,
    search_index_sha256: candidateIndex?.sha256 ?? null,
    emitted_record_count: verified.manifest.emitted_record_count,
  };
  atomicWrite(currentPointerPath, stableJson(pointer));
  const reviewPath = resolve(reviewRoot, `${id}.json`);
  if (existsSync(reviewPath)) {
    atomicWrite(
      reviewPath,
      stableJson({
        review_version: "canonical-snapshot-drift-review-v1",
        snapshot_id: id,
        status: "MANUALLY_APPROVED",
        approved_at: publishedAt,
        diff,
      }),
    );
  }
  await verifyCurrentSnapshot(releaseRoot);
  return {
    status: "PUBLISHED",
    snapshot_id: id,
    current_pointer_path: currentPointerPath,
    release_manifest_path: finalReleasePath,
    review_queue_path: null,
    previous_snapshot_id: current?.snapshot_id ?? null,
    diff,
    last_known_good_preserved: current !== null,
  };
}

export function defaultPublicationPaths(repositoryRoot: string): {
  candidateDataPath: string;
  candidateManifestPath: string;
  candidateSearchIndexPath: string;
  candidateSearchIndexManifestPath: string;
  releaseRoot: string;
} {
  return {
    candidateDataPath: resolve(
      repositoryRoot,
      "inventory/exports/canonical-metadata-snapshot-v1.jsonl",
    ),
    candidateManifestPath: resolve(
      repositoryRoot,
      "inventory/exports/canonical-metadata-snapshot-v1.manifest.json",
    ),
    candidateSearchIndexPath: resolve(
      repositoryRoot,
      "inventory/exports/canonical-metadata-search-v1.sqlite3",
    ),
    candidateSearchIndexManifestPath: resolve(
      repositoryRoot,
      "inventory/exports/canonical-metadata-search-v1.manifest.json",
    ),
    releaseRoot: resolve(repositoryRoot, "inventory/snapshots"),
  };
}

export function displayPublicationPath(path: string): string {
  return basename(path) || path;
}
