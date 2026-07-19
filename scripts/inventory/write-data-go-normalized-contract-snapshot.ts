import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import { DATA_GO_API_CONTRACT_SOURCE_ID } from "./data-go-api-contracts-collector-lib.js";
import { canonicalJson } from "./data-go-api-contracts-lib.js";
import type { DataGoContractSnapshotEntry } from "./data-go-api-contracts-store.js";

export const DATA_GO_NORMALIZED_CONTRACT_SNAPSHOT_SCHEMA_VERSION =
  "data-go-kr-normalized-contract-snapshot-v2" as const;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface WriteDataGoNormalizedContractSnapshotOptions {
  path: string;
  repositoryRoot: string;
  metadataParentAggregateSha256: string;
  /** Must already use the collector's record-type/numeric-external-ID order. */
  entries: Iterable<DataGoContractSnapshotEntry>;
  /**
   * Active observations retained from an earlier canonical snapshot. Must use
   * the same strict order and must be identity-disjoint from `entries`.
   */
  retainedEntries: Iterable<DataGoContractSnapshotEntry>;
  /** Shared run-scoped derived-artifact budget; charged before each write. */
  outputByteBudget?: { consume(byteLength: number): void };
}

export interface DataGoNormalizedContractSnapshotResult {
  path: string;
  sha256: string;
  byte_length: number;
  observation_count: number;
  payload_aggregate_sha256: string;
  observation_aggregate_sha256: string;
  retained_observation_count: number;
  retained_payload_aggregate_sha256: string;
  retained_observation_aggregate_sha256: string;
}

function compareEntries(
  left: DataGoContractSnapshotEntry,
  right: DataGoContractSnapshotEntry,
): number {
  return (
    left.record_type.localeCompare(right.record_type) ||
    left.external_id.localeCompare(right.external_id, "en", { numeric: true })
  );
}

function exactEntry(
  value: DataGoContractSnapshotEntry,
): DataGoContractSnapshotEntry {
  if (
    typeof value.external_id !== "string" ||
    value.external_id.length === 0 ||
    typeof value.record_type !== "string" ||
    value.record_type.length === 0
  ) {
    throw new Error(
      "normalized contract snapshot entry has an invalid identity",
    );
  }
  if (!SHA256_PATTERN.test(value.payload_sha256)) {
    throw new Error(
      `normalized contract snapshot payload SHA-256 is invalid: ${value.external_id}`,
    );
  }
  if (!SHA256_PATTERN.test(value.observation_sha256)) {
    throw new Error(
      `normalized contract snapshot observation SHA-256 is invalid: ${value.external_id}`,
    );
  }
  return {
    record_type: value.record_type,
    external_id: value.external_id,
    payload_sha256: value.payload_sha256,
    observation_sha256: value.observation_sha256,
  };
}

function entryIdentity(value: DataGoContractSnapshotEntry): string {
  return JSON.stringify([value.record_type, value.external_id]);
}

interface EntryAggregateState {
  count: number;
  payloadHash: ReturnType<typeof createHash>;
  observationHash: ReturnType<typeof createHash>;
  previous: DataGoContractSnapshotEntry | null;
}

function entryAggregateState(): EntryAggregateState {
  return {
    count: 0,
    payloadHash: createHash("sha256").update("["),
    observationHash: createHash("sha256").update("["),
    previous: null,
  };
}

function addAggregateEntry(
  state: EntryAggregateState,
  entry: DataGoContractSnapshotEntry,
  arrayLabel: "observations" | "retained observations",
): string {
  if (state.previous !== null) {
    if (
      state.previous.record_type === entry.record_type &&
      state.previous.external_id === entry.external_id
    ) {
      throw new Error(
        `duplicate normalized contract snapshot ${arrayLabel} entry: ` +
          `${entry.record_type}\0${entry.external_id}`,
      );
    }
    if (compareEntries(state.previous, entry) >= 0) {
      throw new Error(
        `normalized contract snapshot ${arrayLabel} are not strictly ` +
          "deterministically ordered",
      );
    }
  }
  const separator = state.count === 0 ? "" : ",";
  state.payloadHash.update(separator).update(
    canonicalJson({
      record_type: entry.record_type,
      external_id: entry.external_id,
      payload_sha256: entry.payload_sha256,
    }),
  );
  state.observationHash.update(separator).update(canonicalJson(entry));
  state.count += 1;
  state.previous = entry;
  return separator;
}

function writeAll(descriptor: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
    if (written <= 0) {
      throw new Error("normalized contract snapshot write made no progress");
    }
    offset += written;
  }
}

/**
 * Writes one sealed compact JSON object containing both newly observed and
 * retained observations. Each iterable is consumed exactly once; file and
 * semantic aggregate hashes are calculated during those same passes.
 */
export function writeDataGoNormalizedContractSnapshot(
  options: WriteDataGoNormalizedContractSnapshotOptions,
): DataGoNormalizedContractSnapshotResult {
  if (!SHA256_PATTERN.test(options.metadataParentAggregateSha256)) {
    throw new Error("metadata parent aggregate SHA-256 is invalid");
  }
  const repositoryRoot = resolve(options.repositoryRoot);
  const path = resolve(options.path);
  const relativePath = relative(repositoryRoot, path).replaceAll("\\", "/");
  if (
    relativePath === "" ||
    isAbsolute(relativePath) ||
    relativePath === ".." ||
    relativePath.startsWith("../") ||
    relativePath.startsWith("/")
  ) {
    throw new Error(
      "normalized contract snapshot path must stay inside repositoryRoot",
    );
  }
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor: number | null = null;
  try {
    descriptor = openSync(temporaryPath, "wx", 0o600);
    const fileHash = createHash("sha256");
    const observations = entryAggregateState();
    const retainedObservations = entryAggregateState();
    const observationIdentities = new Set<string>();
    let byteLength = 0;
    const write = (value: string): void => {
      const bytes = Buffer.from(value, "utf8");
      options.outputByteBudget?.consume(bytes.length);
      writeAll(descriptor!, bytes);
      fileHash.update(bytes);
      byteLength += bytes.length;
    };

    write(
      `{"schema_version":${JSON.stringify(
        DATA_GO_NORMALIZED_CONTRACT_SNAPSHOT_SCHEMA_VERSION,
      )},"source_id":${JSON.stringify(
        DATA_GO_API_CONTRACT_SOURCE_ID,
      )},"metadata_parent_aggregate_sha256":${JSON.stringify(
        options.metadataParentAggregateSha256,
      )},"observations":[`,
    );
    for (const rawEntry of options.entries) {
      const entry = exactEntry(rawEntry);
      const separator = addAggregateEntry(observations, entry, "observations");
      write(`${separator}${JSON.stringify(entry)}`);
      observationIdentities.add(entryIdentity(entry));
    }
    write('],"retained_observations":[');
    for (const rawEntry of options.retainedEntries) {
      const entry = exactEntry(rawEntry);
      const separator = addAggregateEntry(
        retainedObservations,
        entry,
        "retained observations",
      );
      if (observationIdentities.has(entryIdentity(entry))) {
        throw new Error(
          `normalized contract snapshot identity occurs in observations and ` +
            `retained_observations: ${entry.record_type}\0${entry.external_id}`,
        );
      }
      write(`${separator}${JSON.stringify(entry)}`);
    }
    write("]}\n");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporaryPath, path);
    return {
      path: relativePath,
      sha256: fileHash.digest("hex"),
      byte_length: byteLength,
      observation_count: observations.count,
      payload_aggregate_sha256: observations.payloadHash
        .update("]")
        .digest("hex"),
      observation_aggregate_sha256: observations.observationHash
        .update("]")
        .digest("hex"),
      retained_observation_count: retainedObservations.count,
      retained_payload_aggregate_sha256: retainedObservations.payloadHash
        .update("]")
        .digest("hex"),
      retained_observation_aggregate_sha256:
        retainedObservations.observationHash.update("]").digest("hex"),
    };
  } catch (error) {
    if (descriptor !== null) closeSync(descriptor);
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
}
