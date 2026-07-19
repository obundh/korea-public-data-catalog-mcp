import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  dataGoApiContractFinalizationReceiptPath,
  readDataGoApiContractFinalizationReceipt,
  writeDataGoApiContractFinalizationReceipt,
} from "../scripts/inventory/data-go-api-contract-finalization-receipt.js";
import {
  DATA_GO_CONTRACT_PUBLISH_JOURNAL_SCHEMA,
  type DataGoContractPublishJournal,
} from "../scripts/inventory/data-go-api-contract-publish-journal.js";

import {
  type DataGoConvergenceVerdict,
  type NormalizedContractSnapshotEntry,
  verifyDataGoApiContractConvergence,
} from "../scripts/inventory/verify-data-go-api-contract-convergence.js";
import { decideSourceConvergence } from "../scripts/inventory/source-convergence-policy.js";

const SOURCE_ID = "data-go-kr-api-contracts";
const EXPECTED_API_COUNT = 12_061;
const GENERATED_AT = "2026-07-19T09:00:00.000Z";

type RunStatus = "COMPLETE" | "PARTIAL";

interface FixturePersistence {
  observationCount: number;
  newCount: number;
  changedCount: number;
  reactivatedCount: number;
  missingCount: number;
  deactivatedCount: number;
  schemaVersion?: "data-go-api-contract-persistence-v2";
  retainedActiveUnseen?: {
    count: number;
    payloadAggregateSha256: string;
    observationAggregateSha256: string;
  };
}

interface AuditFixture {
  terminalApiCount?: number;
  rawOpenapiPageResponseCount?: number;
  discoveredOperationCount?: number;
  parsedOperationCount?: number;
  completeOperationCount?: number;
  stateCounts?: Record<string, number>;
  blockers?: Array<{
    apiId: string;
    kind: "WITHDRAWN" | "UPSTREAM_MISSING";
    reason: string;
    blockingForComplete: boolean;
    discoveredMode: string | null;
  }>;
  partialReasons?: string[];
}

interface WriteRunOptions {
  status?: RunStatus;
  maxApis?: number | null;
  entries?: NormalizedContractSnapshotEntry[];
  retainedEntries?: NormalizedContractSnapshotEntry[];
  persistenceV2?: boolean;
  metadataParentAggregateSha256?: string;
  persistence?: Partial<FixturePersistence>;
  audit?: AuditFixture;
  collectorVersion?: string;
  parserVersion?: string;
  epochId?: string;
}

interface WrittenRun {
  runId: string;
  reportPath: string;
  snapshotPath: string;
  receiptPath: string;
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

function defaultEntries(suffix = "stable"): NormalizedContractSnapshotEntry[] {
  return [
    {
      record_type: "DATA_GO_KR_API_CONTRACT",
      external_id: "api:1:contract",
      payload_sha256: sha256(`payload-contract-${suffix}`),
      observation_sha256: sha256(`observation-contract-${suffix}`),
    },
    {
      record_type: "DATA_GO_KR_API_OPERATION",
      external_id: "api:1:operation:1",
      payload_sha256: sha256(`payload-operation-${suffix}`),
      observation_sha256: sha256(`observation-operation-${suffix}`),
    },
  ];
}

function defaultRetainedEntries(
  suffix = "stable",
): NormalizedContractSnapshotEntry[] {
  return [
    {
      record_type: "DATA_GO_KR_API_CONTRACT",
      external_id: "api:999:contract",
      payload_sha256: sha256(`retained-payload-${suffix}`),
      observation_sha256: sha256(`retained-observation-${suffix}`),
    },
  ];
}

function timestampToIso(timestamp: string): string {
  const year = timestamp.slice(0, 4);
  const month = timestamp.slice(4, 6);
  const day = timestamp.slice(6, 8);
  const hour = timestamp.slice(8, 10);
  const minute = timestamp.slice(10, 12);
  const second = timestamp.slice(12, 14);
  const milliseconds = timestamp.slice(14, 17);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}.${milliseconds}Z`;
}

function makeRoot(t: test.TestContext): string {
  const root = mkdtempSync(resolve(tmpdir(), "data-go-convergence-"));
  mkdirSync(resolve(root, "inventory/reports"), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeRun(
  root: string,
  timestamp: string,
  options: WriteRunOptions = {},
): WrittenRun {
  const runId = `${SOURCE_ID}-full-${timestamp}`;
  const status = options.status ?? "COMPLETE";
  const entries = options.entries ?? defaultEntries();
  const retainedEntries = options.retainedEntries ?? [];
  const persistenceV2 = options.persistenceV2 ?? false;
  const parentAggregate =
    options.metadataParentAggregateSha256 ?? sha256("metadata-parent");
  const snapshotRelativePath =
    `inventory/raw/data-go-kr-api-contracts/${runId}/normalized-contract-snapshot.json`;
  const snapshotPath = resolve(root, snapshotRelativePath);
  mkdirSync(dirname(snapshotPath), { recursive: true });
  const snapshotValue = {
    schema_version: persistenceV2
      ? "data-go-kr-normalized-contract-snapshot-v2"
      : "data-go-kr-normalized-contract-snapshot-v1",
    source_id: SOURCE_ID,
    metadata_parent_aggregate_sha256: parentAggregate,
    observations: entries,
    ...(persistenceV2 ? { retained_observations: retainedEntries } : {}),
  };
  const snapshotBytes = Buffer.from(`${JSON.stringify(snapshotValue)}\n`, "utf8");
  writeFileSync(snapshotPath, snapshotBytes);

  const payloadAggregate = sha256(
    canonicalJson(
      entries.map((entry) => ({
        record_type: entry.record_type,
        external_id: entry.external_id,
        payload_sha256: entry.payload_sha256,
      })),
    ),
  );
  const observationAggregate = sha256(canonicalJson(entries));
  const retainedPayloadAggregate = sha256(
    canonicalJson(
      retainedEntries.map((entry) => ({
        record_type: entry.record_type,
        external_id: entry.external_id,
        payload_sha256: entry.payload_sha256,
      })),
    ),
  );
  const retainedObservationAggregate = sha256(canonicalJson(retainedEntries));
  const defaultPartialBlocker = {
    apiId: "999",
    kind: "UPSTREAM_MISSING" as const,
    reason: "upstream did not return a page",
    blockingForComplete: true,
    discoveredMode: null,
  };
  const stateCounts = options.audit?.stateCounts ??
    (status === "COMPLETE"
      ? { INLINE_SWAGGER: EXPECTED_API_COUNT }
      : { INLINE_SWAGGER: EXPECTED_API_COUNT - 1, UPSTREAM_MISSING: 1 });
  const blockers = options.audit?.blockers ??
    (status === "COMPLETE" ? [] : [defaultPartialBlocker]);
  const rawOpenapiPageResponseCount =
    options.audit?.rawOpenapiPageResponseCount ?? EXPECTED_API_COUNT;
  const terminalApiCount =
    options.audit?.terminalApiCount ??
    (status === "COMPLETE" ? EXPECTED_API_COUNT : EXPECTED_API_COUNT - 1);
  const discoveredOperationCount = options.audit?.discoveredOperationCount ?? 1;
  const parsedOperationCount = options.audit?.parsedOperationCount ?? 1;
  const completeOperationCount = options.audit?.completeOperationCount ?? 1;
  const derivedPartialReasons = [
    rawOpenapiPageResponseCount !== EXPECTED_API_COUNT
      ? `RAW_OPENAPI_PAGE_RESPONSE_COVERAGE_MISMATCH:${rawOpenapiPageResponseCount}/${EXPECTED_API_COUNT}`
      : null,
    terminalApiCount !== EXPECTED_API_COUNT
      ? `TERMINAL_API_STATE_COVERAGE_MISMATCH:${terminalApiCount}/${EXPECTED_API_COUNT}`
      : null,
    parsedOperationCount !== discoveredOperationCount
      ? `OPERATION_PARSE_RECONCILIATION_FAILED:${parsedOperationCount}/${discoveredOperationCount}`
      : null,
    completeOperationCount !== parsedOperationCount
      ? `OPERATION_CONTRACT_COMPLETENESS_FAILED:${completeOperationCount}/${parsedOperationCount}`
      : null,
    blockers.filter((blocker) => blocker.blockingForComplete).length > 0
      ? `BLOCKING_UPSTREAM_RECORDS:${blockers.filter((blocker) => blocker.blockingForComplete).length}`
      : null,
  ].filter((item): item is string => item !== null);
  const partialReasons = options.audit?.partialReasons ?? derivedPartialReasons;
  const persistence: FixturePersistence = {
    observationCount: entries.length,
    newCount: 0,
    changedCount: 0,
    reactivatedCount: 0,
    missingCount: persistenceV2 ? retainedEntries.length : 0,
    deactivatedCount: 0,
    ...(persistenceV2
      ? {
          schemaVersion: "data-go-api-contract-persistence-v2" as const,
          retainedActiveUnseen: {
            count: retainedEntries.length,
            payloadAggregateSha256: retainedPayloadAggregate,
            observationAggregateSha256: retainedObservationAggregate,
          },
        }
      : {}),
    ...options.persistence,
  };
  const startedAt = timestampToIso(timestamp);
  const finishedAt = new Date(Date.parse(startedAt) + 1_000).toISOString();
  const rawArtifactDefinitions = [
    ["openapi-pages.jsonl.gz", "raw-openapi"],
    ["legacy-operation-fragments.jsonl.gz", "raw-legacy"],
    ["external-swagger.jsonl.gz", "raw-swagger"],
  ] as const;
  const rawArtifacts = rawArtifactDefinitions.map(([name, content], index) => {
    const localPath = `inventory/raw/data-go-kr-api-contracts/${runId}/${name}`;
    const bytes = Buffer.from(`${content}-${runId}\n`, "utf8");
    writeFileSync(resolve(root, localPath), bytes);
    return {
      officialUrl: `https://example.test/${name}`,
      localPath,
      fetchedAt: finishedAt,
      mimeType: "application/gzip",
      byteLength: bytes.length,
      sha256: sha256(bytes),
      rowCount: index + 1,
    };
  });
  const rawAggregate = sha256(
    rawArtifacts.map((artifact) => artifact.sha256).sort().join("\n"),
  );
  const portableRelativePath =
    `inventory/exports/data-go-kr-api-contracts-${sha256(runId)}.jsonl`;
  const portablePath = resolve(root, portableRelativePath);
  mkdirSync(dirname(portablePath), { recursive: true });
  const portableBytes = Buffer.from(
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf8",
  );
  writeFileSync(portablePath, portableBytes);
  const normalizedMetadata = {
    path: snapshotRelativePath,
    sha256: sha256(snapshotBytes),
    byte_length: snapshotBytes.length,
    observation_count: entries.length,
    payload_aggregate_sha256: payloadAggregate,
    observation_aggregate_sha256: observationAggregate,
    ...(persistenceV2
      ? {
          retained_observation_count: retainedEntries.length,
          retained_payload_aggregate_sha256: retainedPayloadAggregate,
          retained_observation_aggregate_sha256: retainedObservationAggregate,
        }
      : {}),
  };
  const portableMetadata = {
    path: portableRelativePath,
    schema_version: "data-go-kr-api-contract-portable-v1",
    sha256: sha256(portableBytes),
    byte_length: portableBytes.length,
    observation_count: entries.length,
    payload_aggregate_sha256: payloadAggregate,
    observation_aggregate_sha256: observationAggregate,
  };
  const metadataParent = {
    source_id: "data-go-kr-metadata-list",
    record_type: "DATA_GO_KR_METADATA_API",
    api_count: EXPECTED_API_COUNT,
    aggregate_sha256: parentAggregate,
  };
  const audit = {
    status,
    expectedApiCount: EXPECTED_API_COUNT,
    metadataApiCount: EXPECTED_API_COUNT,
    metadataIdsUnique: true,
    metadataIdsExact: true,
    selectedApiCount:
      typeof options.maxApis === "number"
        ? options.maxApis
        : EXPECTED_API_COUNT,
    rawOpenapiPageResponseCount,
    terminalApiCount,
    stateCounts,
    discoveredOperationCount,
    parsedOperationCount,
    completeOperationCount,
    requestFieldCount: 1,
    responseFieldCount: 1,
    protocolCounts: { REST: 1 },
    authenticationLocationCounts: { query: 1 },
    blockers,
    partialReasons:
      typeof options.maxApis === "number"
        ? [`MAX_APIS_CAP_APPLIED:${options.maxApis}/${EXPECTED_API_COUNT}`]
        : partialReasons,
  };
  const collectorVersion =
    options.collectorVersion ??
    (persistenceV2
      ? "data-go-api-contracts-collector-v6"
      : "data-go-api-contracts-collector-v1");
  const parserVersion = options.parserVersion ?? "data-go-api-contracts-parser-v2";
  const epochId = options.epochId ?? "kr-public-data-2026-07-18";
  const runRegistryRelativePath =
    `inventory/raw/data-go-kr-api-contracts/${runId}/contract-registry.json`;
  const stableRegistryRelativePath = "inventory/exports/data-go-kr-api-contracts.json";
  const registry = {
    schema_version: "data-go-kr-api-contract-coverage-index-v1",
    generated_at: finishedAt,
    source_id: SOURCE_ID,
    parent_source_id: "data-go-kr-metadata-list",
    parent_record_type: "DATA_GO_KR_METADATA_API",
    metadata_parent: metadataParent,
    run_id: runId,
    status,
    expected_api_count: EXPECTED_API_COUNT,
    normalized_contract_snapshot: normalizedMetadata,
    portable_contract_export: portableMetadata,
    audit,
    api_contracts: [],
  };
  const runRegistryPath = resolve(root, runRegistryRelativePath);
  const registryBytes = Buffer.from(`${JSON.stringify(registry, null, 2)}\n`, "utf8");
  writeFileSync(runRegistryPath, registryBytes);
  if (status === "COMPLETE") {
    const stablePath = resolve(root, stableRegistryRelativePath);
    mkdirSync(dirname(stablePath), { recursive: true });
    writeFileSync(stablePath, registryBytes);
  }
  const report = {
    run_id: runId,
    epoch_id: epochId,
    source_id: SOURCE_ID,
    parent_source_id: "data-go-kr-metadata-list",
    metadata_parent: metadataParent,
    collector_version: collectorVersion,
    parser_version: parserVersion,
    started_at: startedAt,
    finished_at: finishedAt,
    status,
    options: {
      expectedApiCount: EXPECTED_API_COUNT,
      concurrency: 8,
      retries: 4,
      timeoutMs: 45_000,
      maxApis: options.maxApis ?? null,
    },
    audit,
    persistence,
    normalized_contract_snapshot: normalizedMetadata,
    portable_contract_export: portableMetadata,
    raw_evidence: {
      aggregate_sha256: rawAggregate,
      artifacts: rawArtifacts,
      close_failures: [],
    },
    registry: {
      run_path: runRegistryRelativePath,
      stable_path: status === "COMPLETE" ? stableRegistryRelativePath : null,
      stable_export_requires_complete: true,
    },
  };
  const reportPath = resolve(root, "inventory/reports", `${runId}.json`);
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  const notes = {
    audit,
    metadata_parent: metadataParent,
    persistence,
    normalized_contract_snapshot: normalizedMetadata,
    portable_contract_export: portableMetadata,
    report_path: `inventory/reports/${runId}.json`,
    run_registry_path: runRegistryRelativePath,
    stable_registry_path:
      status === "COMPLETE" ? stableRegistryRelativePath : null,
    artifacts: rawArtifacts.map((artifact) => ({
      local_path: artifact.localPath,
      sha256: artifact.sha256,
      row_count: artifact.rowCount,
    })),
  };
  const database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE crawl_run (
      run_id TEXT PRIMARY KEY, epoch_id TEXT, source_id TEXT, mode TEXT,
      collector_version TEXT, parser_version TEXT, started_at TEXT, finished_at TEXT,
      status TEXT, reported_total INTEGER, fetched_count INTEGER, unique_count INTEGER,
      new_count INTEGER, changed_count INTEGER, missing_count INTEGER,
      fatal_error_count INTEGER, artifact_sha256 TEXT, notes TEXT
    );
    CREATE TABLE count_reconciliation (
      epoch_id TEXT, source_id TEXT, metric_name TEXT, reported_value INTEGER,
      observed_value INTEGER, delta INTEGER, status TEXT, reason TEXT,
      evidence_json TEXT, last_run_id TEXT, updated_at TEXT
    );
  `);
  database.prepare(
    `INSERT INTO crawl_run VALUES (?, ?, ?, 'FULL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    runId,
    epochId,
    SOURCE_ID,
    collectorVersion,
    parserVersion,
    startedAt,
    finishedAt,
    status,
    EXPECTED_API_COUNT,
    rawOpenapiPageResponseCount,
    persistence.observationCount,
    persistence.newCount,
    persistence.changedCount,
    persistence.missingCount,
    rawAggregate,
    JSON.stringify(notes),
  );
  const metrics = [
    [
      "metadata_api_ids",
      EXPECTED_API_COUNT,
      EXPECTED_API_COUNT,
      "data-go-kr-metadata-list DATA_GO_KR_METADATA_API exact ID reconciliation",
    ],
    [
      "openapi_page_raw_response_coverage",
      EXPECTED_API_COUNT,
      rawOpenapiPageResponseCount,
      "Every metadata API ID must have raw openapi.do response evidence",
    ],
    [
      "api_contract_terminal_states",
      EXPECTED_API_COUNT,
      terminalApiCount,
      "LEGACY/Swagger/LINK/WITHDRAWN terminal-state reconciliation",
    ],
    [
      "api_operations_discovered_vs_parsed",
      discoveredOperationCount,
      parsedOperationCount,
      "Every discovered LEGACY or Swagger operation must parse",
    ],
  ] as const;
  const evidenceJson = JSON.stringify([
    {
      run_id: runId,
      report_path: `inventory/reports/${runId}.json`,
      collector_status: status,
    },
  ]);
  for (const [metricName, reported, observed, reason] of metrics) {
    const delta = observed - reported;
    database.prepare(`INSERT INTO count_reconciliation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        epochId,
        SOURCE_ID,
        metricName,
        reported,
        observed,
        delta,
        status === "COMPLETE" && delta === 0 ? "RESOLVED" : "OPEN",
        reason,
        evidenceJson,
        runId,
        finishedAt,
      );
  }

  let journal: DataGoContractPublishJournal | undefined;
  if (status === "COMPLETE") {
    const descriptors = [
      ["report", "REPORT", `inventory/reports/${runId}.json`],
      ["run-registry", "RUN_REGISTRY", runRegistryRelativePath],
      ["normalized-contract-snapshot", "PORTABLE", snapshotRelativePath],
      ["portable-contract-jsonl", "PORTABLE", portableRelativePath],
      ...rawArtifacts.map((artifact) => [
        artifact.localPath.endsWith("openapi-pages.jsonl.gz")
          ? "raw-evidence-openapi-pages"
          : artifact.localPath.endsWith("legacy-operation-fragments.jsonl.gz")
          ? "raw-evidence-legacy-operation-fragments"
          : "raw-evidence-external-swagger",
        "PORTABLE",
        artifact.localPath,
      ]),
    ].map(([artifact_id, role, path]) => {
      const bytes = readFileSync(resolve(root, path!));
      return {
        artifact_id: artifact_id!,
        role: role as "REPORT" | "RUN_REGISTRY" | "PORTABLE",
        path: path!,
        byte_length: bytes.length,
        sha256: sha256(bytes),
      };
    });
    const stableSha = sha256(registryBytes);
    const identity = {
      schema_version: DATA_GO_CONTRACT_PUBLISH_JOURNAL_SCHEMA,
      source_id: SOURCE_ID,
      epoch_id: epochId,
      run_id: runId,
      stable_target_path: stableRegistryRelativePath,
      stable_sha256: stableSha,
    };
    const body = {
      schema_version: DATA_GO_CONTRACT_PUBLISH_JOURNAL_SCHEMA,
      journal_id: sha256(canonicalJson(identity)),
      source_id: SOURCE_ID,
      epoch_id: epochId,
      run_id: runId,
      expected_database_status: "COMPLETE" as const,
      phase: "DATABASE_FINALIZED" as const,
      created_at: finishedAt,
      updated_at: finishedAt,
      artifacts: descriptors,
      stable_publish: {
        source_artifact_id: "run-registry",
        target_path: stableRegistryRelativePath,
        byte_length: registryBytes.length,
        sha256: stableSha,
        previous_target: null,
      },
    };
    journal = {
      ...body,
      integrity: {
        algorithm: "SHA-256",
        canonical_body_sha256: sha256(canonicalJson(body)),
      },
    };
  }
  const receiptPath = dataGoApiContractFinalizationReceiptPath(root, runId);
  writeDataGoApiContractFinalizationReceipt({
    repositoryRoot: root,
    receiptPath,
    reportPath,
    database,
    journal,
  });
  database.close();
  return { runId, reportPath, snapshotPath, receiptPath };
}

function writeRejectedStatusRun(
  root: string,
  timestamp: string,
  status: "RUNNING" | "FAILED",
  maxApis?: number,
): string {
  const runId = `${SOURCE_ID}-full-${timestamp}`;
  const reportPath = resolve(root, "inventory/reports", `${runId}.json`);
  writeFileSync(
    reportPath,
    `${JSON.stringify({
      run_id: runId,
      source_id: SOURCE_ID,
      status,
      ...(maxApis === undefined ? {} : { options: { maxApis } }),
    })}\n`,
    "utf8",
  );
  return runId;
}

function check(
  verdict: DataGoConvergenceVerdict,
  name: string,
): boolean {
  const found = verdict.checks.find((item) => item.name === name);
  assert.ok(found, `missing check ${name}`);
  return found.passed;
}

test("newer uncapped FAILED/RUNNING attempts block older successful convergence", (t) => {
  const root = makeRoot(t);
  writeFileSync(resolve(root, "inventory/census.sqlite3"), "not a database", "utf8");
  const previous = writeRun(root, "20260719010000000", {
    persistence: { newCount: 2 },
  });
  const later = writeRun(root, "20260719020000000");
  const capped = writeRun(root, "20260719030000000", { maxApis: 10 });
  const failed = writeRejectedStatusRun(root, "20260719040000000", "FAILED");
  const running = writeRejectedStatusRun(root, "20260719050000000", "RUNNING");

  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "ERROR");
  assert.equal(verdict.exit_code, 2);
  assert.equal(verdict.mutable_database_read, false);
  assert.equal(verdict.immutable_run_artifacts_only, true);
  assert.deepEqual(verdict.selected_runs, []);
  assert.deepEqual(verdict.discovery.terminal_barriers_newer_than_selection, [
    running,
    failed,
  ]);
  assert.equal(
    verdict.discovery.candidates.find((item) => item.run_id === capped.runId)
      ?.classification,
    "REJECTED_CAPPED",
  );
  assert.equal(
    verdict.discovery.candidates.find((item) => item.run_id === failed)
      ?.classification,
    "REJECTED_FAILED",
  );
  assert.equal(
    verdict.discovery.candidates.find((item) => item.run_id === running)
      ?.classification,
    "REJECTED_RUNNING",
  );
  assert.ok(verdict.reasons.includes("RECENT_UNCAPPED_FAILED_OR_RUNNING_RUN"));
});

test("known capped FAILED/RUNNING attempts do not block full-run receipts", (t) => {
  const root = makeRoot(t);
  const previous = writeRun(root, "20260719010000000", {
    persistence: { newCount: 2 },
  });
  const later = writeRun(root, "20260719020000000");
  const failed = writeRejectedStatusRun(root, "20260719030000000", "FAILED", 10);
  const running = writeRejectedStatusRun(root, "20260719040000000", "RUNNING", 10);

  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "CONVERGED");
  assert.deepEqual(
    verdict.selected_runs.map((run) => run.run_id),
    [previous.runId, later.runId],
  );
  for (const runId of [failed, running]) {
    assert.equal(
      verdict.discovery.candidates.find((item) => item.run_id === runId)
        ?.classification,
      "REJECTED_CAPPED",
    );
  }
  assert.deepEqual(verdict.discovery.terminal_barriers_newer_than_selection, []);
});

test("accepts two honest, structurally consistent PARTIAL runs", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000", {
    status: "PARTIAL",
    persistence: { newCount: 2 },
  });
  writeRun(root, "20260719020000000", { status: "PARTIAL" });
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "CONVERGED");
  assert.equal(verdict.exit_code, 0);
  assert.ok(check(verdict, "same_partial_reasons"));
  assert.ok(check(verdict, "same_blocker_counts"));
});

test("persistence v2 converges with a stable nonzero retained LKG partition", (t) => {
  const root = makeRoot(t);
  const retainedEntries = defaultRetainedEntries();
  writeRun(root, "20260719010000000", {
    status: "PARTIAL",
    persistenceV2: true,
    retainedEntries,
    persistence: { newCount: 2 },
  });
  writeRun(root, "20260719020000000", {
    status: "PARTIAL",
    persistenceV2: true,
    retainedEntries,
  });
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "CONVERGED");
  assert.ok(check(verdict, "later_persistence_delta_is_zero"));
  assert.ok(check(verdict, "exact_sorted_retained_entries_equal"));
  assert.equal(verdict.selected_runs[1]?.persistence.missingCount, 1);
  assert.equal(verdict.selected_runs[1]?.retained_observation_count, 1);
  assert.equal(verdict.retained_entry_differences?.previous_only_count, 0);
});

test("persistence v2 detects retained identity and semantic drift at equal counts", async (t) => {
  const cases = [
    {
      name: "identity",
      later: [
        {
          ...defaultRetainedEntries()[0]!,
          external_id: "api:998:contract",
        },
      ],
    },
    { name: "semantic hashes", later: defaultRetainedEntries("changed") },
  ];
  for (const item of cases) {
    await t.test(item.name, (subtest) => {
      const root = makeRoot(subtest);
      writeRun(root, "20260719010000000", {
        status: "PARTIAL",
        persistenceV2: true,
        retainedEntries: defaultRetainedEntries(),
      });
      writeRun(root, "20260719020000000", {
        status: "PARTIAL",
        persistenceV2: true,
        retainedEntries: item.later,
      });
      const verdict = verifyDataGoApiContractConvergence(root, {
        generatedAt: GENERATED_AT,
      });
      assert.equal(verdict.verdict, "NOT_CONVERGED");
      assert.equal(check(verdict, "exact_sorted_retained_entries_equal"), false);
    });
  }
});

test("persistence v2 still requires every actual mutation delta to be zero", async (t) => {
  for (const field of [
    "newCount",
    "changedCount",
    "reactivatedCount",
    "deactivatedCount",
  ] as const) {
    await t.test(field, (subtest) => {
      const root = makeRoot(subtest);
      const retainedEntries = defaultRetainedEntries();
      writeRun(root, "20260719010000000", {
        status: "PARTIAL",
        persistenceV2: true,
        retainedEntries,
      });
      writeRun(root, "20260719020000000", {
        status: "PARTIAL",
        persistenceV2: true,
        retainedEntries,
        persistence: {
          [field]: 1,
          ...(field === "deactivatedCount" ? { missingCount: 2 } : {}),
        },
      });
      const verdict = verifyDataGoApiContractConvergence(root, {
        generatedAt: GENERATED_AT,
      });
      assert.equal(verdict.verdict, "NOT_CONVERGED");
      assert.equal(check(verdict, "later_persistence_delta_is_zero"), false);
    });
  }
});

test("detects exact immutable entry changes even when later DB deltas claim zero", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000", {
    entries: defaultEntries("previous"),
  });
  writeRun(root, "20260719020000000", {
    entries: defaultEntries("later"),
  });
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "NOT_CONVERGED");
  assert.equal(verdict.exit_code, 2);
  assert.equal(check(verdict, "exact_sorted_snapshot_entries_equal"), false);
  assert.equal(verdict.entry_differences?.payload_changed_count, 2);
  assert.equal(verdict.entry_differences?.observation_changed_count, 2);
  assert.ok(check(verdict, "later_persistence_delta_is_zero"));
});

test("every required later persistence delta independently blocks convergence", async (t) => {
  const fields = [
    "newCount",
    "changedCount",
    "reactivatedCount",
    "missingCount",
    "deactivatedCount",
  ] as const;
  for (const field of fields) {
    await t.test(field, (subtest) => {
      const root = makeRoot(subtest);
      writeRun(root, "20260719010000000");
      writeRun(root, "20260719020000000", {
        persistence: { [field]: 1 },
      });
      const verdict = verifyDataGoApiContractConvergence(root, {
        generatedAt: GENERATED_AT,
      });
      assert.equal(verdict.verdict, "NOT_CONVERGED");
      assert.equal(verdict.exit_code, 2);
      assert.equal(check(verdict, "later_persistence_delta_is_zero"), false);
    });
  }
});

test("requires the same metadata parent aggregate", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000", {
    metadataParentAggregateSha256: sha256("parent-a"),
  });
  writeRun(root, "20260719020000000", {
    metadataParentAggregateSha256: sha256("parent-b"),
  });
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "NOT_CONVERGED");
  assert.equal(check(verdict, "same_metadata_parent_aggregate"), false);
});

test("compares terminal, blocker, and state counts for PARTIAL runs", async (t) => {
  const cases: Array<{
    name: string;
    previous: AuditFixture;
    later: AuditFixture;
    failedCheck: string;
  }> = [
    {
      name: "terminal count",
      previous: { terminalApiCount: EXPECTED_API_COUNT - 1 },
      later: { terminalApiCount: EXPECTED_API_COUNT - 2 },
      failedCheck: "same_terminal_api_count",
    },
    {
      name: "blocker count",
      previous: {},
      later: {
        blockers: [
          {
            apiId: "999",
            kind: "UPSTREAM_MISSING",
            reason: "first",
            blockingForComplete: true,
            discoveredMode: null,
          },
          {
            apiId: "1000",
            kind: "UPSTREAM_MISSING",
            reason: "second",
            blockingForComplete: true,
            discoveredMode: null,
          },
        ],
      },
      failedCheck: "same_blocker_counts",
    },
    {
      name: "state counts",
      previous: {},
      later: {
        stateCounts: {
          INLINE_SWAGGER: EXPECTED_API_COUNT - 2,
          UPSTREAM_MISSING: 2,
        },
      },
      failedCheck: "same_state_counts",
    },
  ];
  for (const item of cases) {
    await t.test(item.name, (subtest) => {
      const root = makeRoot(subtest);
      writeRun(root, "20260719010000000", {
        status: "PARTIAL",
        audit: item.previous,
      });
      writeRun(root, "20260719020000000", {
        status: "PARTIAL",
        audit: item.later,
      });
      const verdict = verifyDataGoApiContractConvergence(root, {
        generatedAt: GENERATED_AT,
      });
      assert.equal(verdict.verdict, "NOT_CONVERGED");
      assert.equal(check(verdict, item.failedCheck), false);
    });
  }
});

test("complete operation count is immutable convergence evidence", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000", {
    status: "PARTIAL",
    audit: {
      discoveredOperationCount: 1,
      parsedOperationCount: 1,
      completeOperationCount: 0,
    },
  });
  writeRun(root, "20260719020000000", {
    status: "PARTIAL",
    audit: {
      discoveredOperationCount: 1,
      parsedOperationCount: 1,
      completeOperationCount: 1,
    },
  });

  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "NOT_CONVERGED");
  assert.equal(check(verdict, "same_audit_coverage_counts"), false);
  assert.deepEqual(
    verdict.selected_runs.map((run) => run.audit.complete_operation_count),
    [0, 1],
  );
});

test("a damaged newest selected snapshot fails closed instead of falling back", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000");
  writeRun(root, "20260719020000000");
  const newest = writeRun(root, "20260719030000000");
  writeFileSync(newest.snapshotPath, "{}\n", "utf8");

  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "ERROR");
  assert.equal(verdict.exit_code, 2);
  assert.match(
    verdict.reasons.join(" "),
    /FINALIZATION_RECEIPT_ARTIFACT_MISMATCH:.*:normalized-contract-snapshot/,
  );
});

test("a terminal-looking report without a post-COMMIT receipt is never eligible", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000");
  writeRun(root, "20260719020000000");
  const precommit = writeRun(root, "20260719030000000");
  rmSync(precommit.receiptPath);

  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "ERROR");
  assert.deepEqual(verdict.discovery.invalid_newer_than_selection, [precommit.runId]);
  const candidate = verdict.discovery.candidates.find(
    (item) => item.run_id === precommit.runId,
  );
  assert.equal(candidate?.classification, "INVALID");
  assert.ok(candidate?.reasons.includes("FINALIZATION_RECEIPT_MISSING"));
});

test("selected-run verification stream-hashes every receipt artifact", async (t) => {
  const artifactIds = [
    "report",
    "run-registry",
    "normalized-contract-snapshot",
    "portable-contract-jsonl",
    "raw-evidence-external-swagger",
    "raw-evidence-legacy-operation-fragments",
    "raw-evidence-openapi-pages",
  ] as const;
  for (const artifactId of artifactIds) {
    await t.test(artifactId, () => {
      const root = makeRoot(t);
      writeRun(root, "20260719010000000");
      const later = writeRun(root, "20260719020000000");
      const receipt = readDataGoApiContractFinalizationReceipt(
        root,
        later.receiptPath,
      );
      const artifact = receipt.artifacts.find(
        (item) => item.artifact_id === artifactId,
      );
      assert.ok(artifact);
      const path = resolve(root, artifact.path);
      writeFileSync(
        path,
        Buffer.concat([
          readFileSync(path),
          Buffer.from(artifactId === "report" ? " \n" : "tamper"),
        ]),
      );

      const verdict = verifyDataGoApiContractConvergence(root, {
        generatedAt: GENERATED_AT,
      });
      assert.equal(verdict.verdict, "ERROR");
      assert.match(
        verdict.reasons.join(" "),
        new RegExp(`FINALIZATION_RECEIPT_ARTIFACT_MISMATCH:.*:${artifactId}`),
      );
    });
  }
});

test("a malformed recent success report blocks fallback to older successes", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000");
  writeRun(root, "20260719020000000");
  const newest = writeRun(root, "20260719030000000");
  const report = JSON.parse(readFileSync(newest.reportPath, "utf8")) as Record<
    string,
    unknown
  >;
  (report.options as Record<string, unknown>).maxApis = "unknown";
  writeFileSync(newest.reportPath, `${JSON.stringify(report)}\n`, "utf8");

  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "ERROR");
  assert.equal(verdict.exit_code, 2);
  assert.deepEqual(verdict.discovery.invalid_newer_than_selection, [newest.runId]);
  assert.ok(verdict.reasons.includes("INVALID_RECENT_SUCCESS_REPORT"));
});

test("rejects unsorted snapshot entries after independently validating its report hashes", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000");
  const newest = writeRun(root, "20260719020000000", {
    entries: [...defaultEntries()].reverse(),
  });
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "ERROR");
  assert.match(verdict.reasons.join(" "), new RegExp(`SNAPSHOT_ENTRIES_NOT_STRICTLY_SORTED:${newest.runId}`));
});

test("reports insufficient eligible runs when only capped runs accompany one full run", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000");
  writeRun(root, "20260719020000000", { maxApis: 25 });
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "INSUFFICIENT_RUNS");
  assert.equal(verdict.exit_code, 2);
  assert.match(verdict.reasons.join(" "), /FEWER_THAN_TWO_ELIGIBLE/);
});

test("collector/parser version changes prevent a convergence verdict", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000", { parserVersion: "parser-v2" });
  writeRun(root, "20260719020000000", { parserVersion: "parser-v3" });
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "NOT_CONVERGED");
  assert.equal(check(verdict, "same_collector_and_parser_versions"), false);
});

test("CLI writes a machine-readable verdict and exits nonzero on mismatch", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000");
  writeRun(root, "20260719020000000", {
    persistence: { reactivatedCount: 1 },
  });
  const outputPath = resolve(root, "verdict.json");
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      resolve("scripts/inventory/verify-data-go-api-contract-convergence.ts"),
      "--repository-root",
      root,
      "--output",
      outputPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 2, result.stderr);
  const stdout = JSON.parse(result.stdout) as Record<string, unknown>;
  const written = JSON.parse(readFileSync(outputPath, "utf8")) as Record<
    string,
    unknown
  >;
  assert.equal(stdout.verdict, "NOT_CONVERGED");
  assert.equal(stdout.exit_code, 2);
  assert.equal(written.verdict, "NOT_CONVERGED");
  assert.equal(written.mutable_database_read, false);
});

test("inventory policy rejects a data.go database false-positive when immutable snapshots differ", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000", {
    entries: defaultEntries("previous"),
    epochId: "epoch-current",
  });
  writeRun(root, "20260719020000000", {
    entries: defaultEntries("later"),
    epochId: "epoch-current",
  });
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  assert.equal(verdict.verdict, "NOT_CONVERGED");

  const decision = decideSourceConvergence({
    sourceId: SOURCE_ID,
    epochId: "epoch-current",
    genericPassed: true,
    genericRunIds: ["mutable-run-a", "mutable-run-b"],
    dataGoVerdict: verdict,
  });

  assert.equal(decision.passed, false);
  assert.equal(
    decision.decision_basis,
    "IMMUTABLE_FULL_RUN_ARTIFACT_VERDICT",
  );
  assert.equal(
    decision.immutable_verdict?.selected_runs_match_requested_epoch,
    true,
  );
  assert.ok(decision.reasons.includes("IMMUTABLE_VERDICT_NOT_CONVERGED"));
  assert.ok(
    !decision.reasons.includes("IMMUTABLE_SELECTED_RUN_EPOCH_MISMATCH"),
  );
  assert.notDeepEqual(decision.selected_run_ids, [
    "mutable-run-a",
    "mutable-run-b",
  ]);
});

test("inventory policy accepts honest repeated PARTIAL artifacts for the requested epoch", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000", {
    status: "PARTIAL",
    epochId: "epoch-current",
    persistence: { newCount: 2 },
  });
  writeRun(root, "20260719020000000", {
    status: "PARTIAL",
    epochId: "epoch-current",
  });
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });

  const decision = decideSourceConvergence({
    sourceId: SOURCE_ID,
    epochId: "epoch-current",
    genericPassed: false,
    genericReasons: ["LATEST_RUN_NOT_COMPLETE_FULL"],
    dataGoVerdict: verdict,
  });

  assert.equal(verdict.verdict, "CONVERGED");
  assert.equal(decision.passed, true);
  assert.deepEqual(decision.reasons, []);
  assert.equal(
    decision.immutable_verdict?.selected_runs_match_requested_epoch,
    true,
  );
  assert.deepEqual(
    decision.immutable_verdict?.verifier.selected_runs.map(
      (run) => run.status,
    ),
    ["PARTIAL", "PARTIAL"],
  );
});

test("inventory policy fails closed when a converged immutable verdict belongs to another epoch", (t) => {
  const root = makeRoot(t);
  writeRun(root, "20260719010000000", { epochId: "epoch-old" });
  writeRun(root, "20260719020000000", { epochId: "epoch-old" });
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });

  const decision = decideSourceConvergence({
    sourceId: SOURCE_ID,
    epochId: "epoch-current",
    genericPassed: true,
    dataGoVerdict: verdict,
  });

  assert.equal(verdict.verdict, "CONVERGED");
  assert.equal(decision.passed, false);
  assert.ok(
    decision.reasons.includes("IMMUTABLE_SELECTED_RUN_EPOCH_MISMATCH"),
  );
});

test("inventory policy leaves non-data.go source convergence unchanged", (t) => {
  const root = makeRoot(t);
  const verdict = verifyDataGoApiContractConvergence(root, {
    generatedAt: GENERATED_AT,
  });
  const decision = decideSourceConvergence({
    sourceId: "ecos",
    epochId: "epoch-current",
    genericPassed: true,
    genericReasons: [],
    genericRunIds: ["ecos-run-a", "ecos-run-b"],
    dataGoVerdict: verdict,
  });

  assert.equal(decision.passed, true);
  assert.equal(decision.decision_basis, "DATABASE_ZERO_DELTA");
  assert.deepEqual(decision.selected_run_ids, ["ecos-run-a", "ecos-run-b"]);
  assert.equal(decision.immutable_verdict, null);
});
