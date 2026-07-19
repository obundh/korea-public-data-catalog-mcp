import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { DATA_GO_API_CONTRACT_SOURCE_ID } from "../scripts/inventory/data-go-api-contracts-collector-lib.js";
import {
  DATA_GO_PORTABLE_IO_CHUNK_BYTES,
  DATA_GO_PORTABLE_CONTRACT_SCHEMA_VERSION,
  exportDataGoApiContractsPortable,
  readDataGoApiContractsPortable,
  verifyDataGoApiContractsPortable,
} from "../scripts/inventory/export-data-go-api-contracts-portable-lib.js";
import { canonicalJson } from "../scripts/inventory/data-go-api-contracts-lib.js";
import {
  DataGoResourceBudgetExceededError,
  DataGoRunByteBudget,
} from "../scripts/inventory/data-go-api-contract-resource-budget.js";

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function temporaryDirectory(t: test.TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "data-go-portable-export-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function database(): DatabaseSync {
  const result = new DatabaseSync(":memory:");
  // Intentionally omit production UNIQUE constraints so fail-closed duplicate
  // validation can be exercised against a malformed database, too.
  result.exec(`
    CREATE TABLE crawl_run (
      run_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      epoch_id TEXT NOT NULL DEFAULT 'test-epoch',
      status TEXT NOT NULL DEFAULT 'COMPLETE'
    );
    CREATE TABLE source_observation (
      observation_id TEXT PRIMARY KEY,
      source_id TEXT,
      external_id TEXT,
      record_type TEXT,
      title TEXT,
      description TEXT,
      classification TEXT,
      provider_code TEXT,
      provider_name TEXT,
      landing_url TEXT,
      payload_json TEXT,
      payload_sha256 TEXT,
      last_run_id TEXT
    );
    CREATE TABLE source_snapshot_member (
      run_id TEXT NOT NULL,
      observation_id TEXT NOT NULL
    );
    CREATE TABLE data_go_api_contract_run_staging (
      run_id TEXT NOT NULL,
      observation_id TEXT NOT NULL,
      api_id TEXT NOT NULL,
      external_id TEXT NOT NULL,
      record_type TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      classification TEXT NOT NULL,
      provider_code TEXT NOT NULL,
      provider_name TEXT NOT NULL,
      landing_url TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      observation_sha256 TEXT NOT NULL,
      checklist_status TEXT NOT NULL,
      checklist_evidence_json TEXT NOT NULL,
      staged_at TEXT NOT NULL
    );
    CREATE TABLE data_go_api_contract_terminal_api_staging (
      run_id TEXT NOT NULL,
      api_id TEXT NOT NULL,
      staged_at TEXT NOT NULL
    );
  `);
  return result;
}

function insertRun(
  db: DatabaseSync,
  runId: string,
  sourceId = DATA_GO_API_CONTRACT_SOURCE_ID,
  status: "RUNNING" | "COMPLETE" | "PARTIAL" = "COMPLETE",
): void {
  db.prepare(
    `INSERT INTO crawl_run (run_id, source_id, status) VALUES (?, ?, ?)`,
  ).run(
    runId,
    sourceId,
    status,
  );
}

interface ObservationFixture {
  observationId: string;
  externalId: string;
  recordType:
    | "DATA_GO_KR_API_CONTRACT"
    | "DATA_GO_KR_API_OPERATION"
    | "DATA_GO_KR_API_LINK"
    | "DATA_GO_KR_API_CONTRACT_BLOCKER";
  title: string;
  payload: Record<string, unknown>;
}

const OPERATION_PAYLOAD = {
  hierarchy_level: "API_OPERATION",
  api_id: "100",
  contract_mode: "INLINE_SWAGGER",
  method: "GET",
  path: "/weather/{station}",
  endpoint_templates: ["https://api.example.go.kr/weather/{station}"],
  authentication: {
    required: true,
    alternatives: [["serviceKey"]],
    variables: [
      { name: "serviceKey", location: "query", source: "securitySchemes" },
    ],
  },
  request_fields: [
    { name: "station", location: "path", required: true, type: "string" },
  ],
  response_fields: [
    { path: "$.temperature", required: false, type: "number" },
  ],
  response_status_codes: ["200"],
};

const CONTRACT_PAYLOAD = {
  hierarchy_level: "API",
  api_id: "100",
  contract_mode: "INLINE_SWAGGER",
  operation_external_ids: ["api:100:swagger:get:weather"],
};

const FIXTURES: ObservationFixture[] = [
  {
    observationId: "operation-observation",
    externalId: "api:100:swagger:get:weather",
    recordType: "DATA_GO_KR_API_OPERATION",
    title: "Weather lookup",
    payload: OPERATION_PAYLOAD,
  },
  {
    observationId: "contract-observation",
    externalId: "api:100:contract",
    recordType: "DATA_GO_KR_API_CONTRACT",
    title: "Weather API",
    payload: CONTRACT_PAYLOAD,
  },
];

function insertObservation(
  db: DatabaseSync,
  runId: string,
  fixture: ObservationFixture,
  options: {
    sourceId?: string;
    lastRunId?: string;
    payloadJson?: string;
    payloadSha256?: string;
  } = {},
): void {
  const payloadJson = options.payloadJson ?? canonicalJson(fixture.payload);
  const payloadSha256 = options.payloadSha256 ?? sha256(payloadJson);
  db.prepare(
    `INSERT INTO source_observation (
       observation_id, source_id, external_id, record_type, title,
       description, classification, provider_code, provider_name, landing_url,
       payload_json, payload_sha256, last_run_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    fixture.observationId,
    options.sourceId ?? DATA_GO_API_CONTRACT_SOURCE_ID,
    fixture.externalId,
    fixture.recordType,
    fixture.title,
    `${fixture.title} description`,
    `public-data > ${fixture.recordType}`,
    "P100",
    "Provider 100",
    "https://www.data.go.kr/data/100/openapi.do",
    payloadJson,
    payloadSha256,
    options.lastRunId ?? runId,
  );
  db.prepare(
    `INSERT INTO source_snapshot_member (run_id, observation_id) VALUES (?, ?)`,
  ).run(runId, fixture.observationId);
}

function seedRun(db: DatabaseSync, runId: string): void {
  insertRun(db, runId);
  // Reverse semantic order to prove DB row order cannot affect artifact bytes.
  for (const fixture of FIXTURES) insertObservation(db, runId, fixture);
}

function insertStagedObservation(
  db: DatabaseSync,
  runId: string,
  fixture: ObservationFixture,
): ObservationFixture {
  const payloadJson = canonicalJson(fixture.payload);
  const payloadSha256 = sha256(payloadJson);
  const description = `${fixture.title} description`;
  const classification = `public-data > ${fixture.recordType}`;
  const providerCode = "P100";
  const providerName = "Provider 100";
  const landingUrl = "https://www.data.go.kr/data/100/openapi.do";
  const observationId = sha256(
    `${DATA_GO_API_CONTRACT_SOURCE_ID}\0${fixture.recordType}\0${fixture.externalId}`,
  );
  const observationSha256 = sha256(
    canonicalJson({
      title: fixture.title,
      description,
      classification,
      provider_code: providerCode,
      provider_name: providerName,
      landing_url: landingUrl,
      payload_sha256: payloadSha256,
    }),
  );
  const apiId = /^api:(\d+):/.exec(fixture.externalId)?.[1];
  assert.ok(apiId);
  db.prepare(
    `INSERT INTO data_go_api_contract_run_staging (
       run_id, observation_id, api_id, external_id, record_type, title,
       description, classification, provider_code, provider_name, landing_url,
       payload_json, payload_sha256, observation_sha256, checklist_status,
       checklist_evidence_json, staged_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    runId,
    observationId,
    apiId,
    fixture.externalId,
    fixture.recordType,
    fixture.title,
    description,
    classification,
    providerCode,
    providerName,
    landingUrl,
    payloadJson,
    payloadSha256,
    observationSha256,
    "UNASSESSED",
    "[]",
    "2026-07-19T00:00:00.000Z",
  );
  return { ...fixture, observationId };
}

function rewriteContentAddressedFile(
  originalPath: string,
  value: Buffer,
): string {
  const nextPath = join(
    dirname(originalPath),
    `data-go-kr-api-contracts-${sha256(value)}.jsonl`,
  );
  writeFileSync(nextPath, value);
  return nextPath;
}

test("portable export remains queryable after its SQLite and raw evidence are gone", (t) => {
  const root = temporaryDirectory(t);
  const exportDirectory = join(root, "inventory", "exports");
  const rawDirectory = join(root, "inventory", "raw", "run-a");
  mkdirSync(rawDirectory, { recursive: true });
  writeFileSync(join(rawDirectory, "evidence.html"), "temporary raw evidence");
  const db = database();
  seedRun(db, "run-a");

  const result = exportDataGoApiContractsPortable(db, "run-a", exportDirectory);
  db.close();
  rmSync(join(root, "inventory", "raw"), { recursive: true });

  const loaded = readDataGoApiContractsPortable(result.absolute_path);
  const operation = loaded.observations.find(
    (item) => item.record_type === "DATA_GO_KR_API_OPERATION",
  );
  assert.ok(operation);
  assert.equal(operation.schema_version, DATA_GO_PORTABLE_CONTRACT_SCHEMA_VERSION);
  assert.deepEqual(operation.payload.endpoint_templates, [
    "https://api.example.go.kr/weather/{station}",
  ]);
  assert.deepEqual(operation.payload.request_fields, OPERATION_PAYLOAD.request_fields);
  assert.deepEqual(
    operation.payload.response_fields,
    OPERATION_PAYLOAD.response_fields,
  );
  assert.deepEqual(
    operation.payload.authentication,
    OPERATION_PAYLOAD.authentication,
  );
  assert.equal(loaded.manifest.sha256, result.manifest.sha256);
  assert.equal(result.manifest.observation_count, 2);
  const normalizedEntries = loaded.observations.map((item) => ({
    record_type: item.record_type,
    external_id: item.external_id,
    payload_sha256: item.payload_sha256,
    observation_sha256: item.observation_sha256,
  }));
  assert.equal(
    result.manifest.payload_aggregate_sha256,
    sha256(
      canonicalJson(
        normalizedEntries.map(({ observation_sha256: _ignored, ...entry }) =>
          entry
        ),
      ),
    ),
  );
  assert.equal(
    result.manifest.observation_aggregate_sha256,
    sha256(canonicalJson(normalizedEntries)),
  );
  assert.deepEqual(result.manifest.record_type_counts, {
    DATA_GO_KR_API_CONTRACT: 1,
    DATA_GO_KR_API_OPERATION: 1,
    DATA_GO_KR_API_LINK: 0,
    DATA_GO_KR_API_CONTRACT_BLOCKER: 0,
  });
  assert.equal(
    readdirSync(exportDirectory).some((name) => name.endsWith(".tmp")),
    false,
  );
  assert.doesNotMatch(readFileSync(result.absolute_path, "utf8"), /run-a/);
});

test("portable order matches the collector normalized snapshot comparator", (t) => {
  const root = temporaryDirectory(t);
  const db = database();
  insertRun(db, "numeric-order-run");
  for (const apiId of ["10", "2"]) {
    insertObservation(db, "numeric-order-run", {
      observationId: `link-${apiId}`,
      externalId: `api:${apiId}:link`,
      recordType: "DATA_GO_KR_API_LINK",
      title: `API ${apiId} link`,
      payload: { api_id: apiId, official_outbound_url: `https://example/${apiId}` },
    });
  }
  const result = exportDataGoApiContractsPortable(
    db,
    "numeric-order-run",
    root,
  );
  db.close();
  const loaded = readDataGoApiContractsPortable(result.absolute_path);
  assert.deepEqual(
    loaded.observations.map((item) => item.external_id),
    ["api:2:link", "api:10:link"],
  );
});

test("two equivalent run snapshots produce byte-identical content-addressed exports", (t) => {
  const root = temporaryDirectory(t);
  const exportDirectory = join(root, "exports");
  const db = database();
  seedRun(db, "run-a");
  const first = exportDataGoApiContractsPortable(db, "run-a", exportDirectory);
  const firstBytes = readFileSync(first.absolute_path);

  insertRun(db, "run-b");
  db.prepare(
    `UPDATE source_observation SET last_run_id = ? WHERE source_id = ?`,
  ).run("run-b", DATA_GO_API_CONTRACT_SOURCE_ID);
  for (const fixture of FIXTURES) {
    db.prepare(
      `INSERT INTO source_snapshot_member (run_id, observation_id) VALUES (?, ?)`,
    ).run("run-b", fixture.observationId);
  }
  const second = exportDataGoApiContractsPortable(db, "run-b", exportDirectory);
  db.close();

  assert.deepEqual(second.manifest, first.manifest);
  assert.equal(second.absolute_path, first.absolute_path);
  assert.deepEqual(readFileSync(second.absolute_path), firstBytes);
  assert.equal(basename(first.absolute_path), first.manifest.filename);
});

test("RUNNING staging and finalized canonical snapshot export identical bytes", (t) => {
  const root = temporaryDirectory(t);
  const db = database();
  insertRun(db, "two-phase-run", DATA_GO_API_CONTRACT_SOURCE_ID, "RUNNING");
  const stagedFixtures = [
    insertStagedObservation(db, "two-phase-run", {
      observationId: "replaced-by-helper",
      externalId: "api:10:link",
      recordType: "DATA_GO_KR_API_LINK",
      title: "API 10 link",
      payload: { api_id: "10", official_outbound_url: "https://example/10" },
    }),
    insertStagedObservation(db, "two-phase-run", {
      observationId: "replaced-by-helper",
      externalId: "api:2:link",
      recordType: "DATA_GO_KR_API_LINK",
      title: "API 2 link",
      payload: { api_id: "2", official_outbound_url: "https://example/2" },
    }),
  ];

  const staged = exportDataGoApiContractsPortable(db, "two-phase-run", root);
  assert.deepEqual(
    readDataGoApiContractsPortable(staged.absolute_path).observations.map(
      (item) => item.external_id,
    ),
    ["api:2:link", "api:10:link"],
  );

  for (const fixture of stagedFixtures) {
    insertObservation(db, "two-phase-run", fixture);
  }
  db.prepare(
    `DELETE FROM data_go_api_contract_run_staging WHERE run_id = ?`,
  ).run("two-phase-run");
  db.prepare(`UPDATE crawl_run SET status = 'COMPLETE' WHERE run_id = ?`).run(
    "two-phase-run",
  );
  const finalized = exportDataGoApiContractsPortable(db, "two-phase-run", root);
  db.close();

  assert.equal(finalized.absolute_path, staged.absolute_path);
  assert.deepEqual(finalized.manifest, staged.manifest);
});

test("export and standalone verification stay bounded across large records and many rows", (t) => {
  const root = temporaryDirectory(t);
  const db = database();
  insertRun(db, "streaming-run");
  const largeText = "가".repeat(DATA_GO_PORTABLE_IO_CHUNK_BYTES + 137);
  insertObservation(db, "streaming-run", {
    observationId: "large-link",
    externalId: "api:1:link",
    recordType: "DATA_GO_KR_API_LINK",
    title: "Large portable record",
    payload: { api_id: "1", text: largeText },
  });
  for (let apiId = 2; apiId <= 514; apiId += 1) {
    insertObservation(db, "streaming-run", {
      observationId: `link-${apiId}`,
      externalId: `api:${apiId}:link`,
      recordType: "DATA_GO_KR_API_LINK",
      title: `API ${apiId}`,
      payload: { api_id: String(apiId), text: "x".repeat(1024) },
    });
  }

  const result = exportDataGoApiContractsPortable(db, "streaming-run", root);
  db.close();
  assert.equal(result.manifest.observation_count, 514);
  assert.equal(result.streaming_statistics.peak_database_observations_in_memory, 1);
  assert.equal(
    result.streaming_statistics.io_chunk_byte_length,
    DATA_GO_PORTABLE_IO_CHUNK_BYTES,
  );
  assert.ok(
    result.streaming_statistics.max_record_byte_length >
      DATA_GO_PORTABLE_IO_CHUNK_BYTES * 3,
  );

  const verified = verifyDataGoApiContractsPortable(result.absolute_path);
  assert.deepEqual(verified.manifest, result.manifest);
  assert.equal(
    verified.streaming_statistics.io_chunk_byte_length,
    DATA_GO_PORTABLE_IO_CHUNK_BYTES,
  );
  assert.equal(
    verified.streaming_statistics.max_record_byte_length,
    result.streaming_statistics.max_record_byte_length,
  );
});

test("portable output charges a shared byte budget before writes and cleans partial temp files", (t) => {
  const root = temporaryDirectory(t);
  const db = database();
  seedRun(db, "budget-run");
  const budget = new DataGoRunByteBudget(1, "derived artifacts");
  assert.throws(
    () =>
      exportDataGoApiContractsPortable(db, "budget-run", root, {
        outputByteBudget: budget,
      }),
    (error) => {
      assert.ok(error instanceof DataGoResourceBudgetExceededError);
      return true;
    },
  );
  db.close();
  assert.equal(budget.snapshot().consumed_bytes, 0);
  assert.deepEqual(readdirSync(root), []);
});

test("database payload/hash tampering fails closed", (t) => {
  const root = temporaryDirectory(t);
  const db = database();
  seedRun(db, "run-a");
  db.prepare(
    `UPDATE source_observation SET payload_json = ?
     WHERE observation_id = 'operation-observation'`,
  ).run(canonicalJson({ ...OPERATION_PAYLOAD, method: "DELETE" }));

  assert.throws(
    () => exportDataGoApiContractsPortable(db, "run-a", join(root, "exports")),
    /payload SHA-256 mismatch/,
  );
  db.close();
});

test("portable reader rejects payload and observation tampering", (t) => {
  const root = temporaryDirectory(t);
  const db = database();
  seedRun(db, "run-a");
  const result = exportDataGoApiContractsPortable(db, "run-a", root);
  db.close();
  const lines = readFileSync(result.absolute_path, "utf8").trimEnd().split("\n");
  const operationIndex = lines.findIndex((line) =>
    line.includes("DATA_GO_KR_API_OPERATION"),
  );
  assert.notEqual(operationIndex, -1);
  const operation = JSON.parse(lines[operationIndex]!) as Record<string, unknown>;
  operation.payload = { ...(operation.payload as object), method: "DELETE" };
  lines[operationIndex] = canonicalJson(operation);
  const payloadTampered = rewriteContentAddressedFile(
    result.absolute_path,
    Buffer.from(`${lines.join("\n")}\n`),
  );
  assert.throws(
    () => readDataGoApiContractsPortable(payloadTampered),
    /payload SHA-256 mismatch/,
  );

  const freshLines = readFileSync(result.absolute_path, "utf8").trimEnd().split("\n");
  const titleTamperedRecord = JSON.parse(
    freshLines[operationIndex]!,
  ) as Record<string, unknown>;
  titleTamperedRecord.title = "Tampered title";
  freshLines[operationIndex] = canonicalJson(titleTamperedRecord);
  const observationTampered = rewriteContentAddressedFile(
    result.absolute_path,
    Buffer.from(`${freshLines.join("\n")}\n`),
  );
  assert.throws(
    () => readDataGoApiContractsPortable(observationTampered),
    /observation SHA-256 mismatch/,
  );
});

test("duplicate semantic keys and snapshot mismatches fail closed", async (t) => {
  const root = temporaryDirectory(t);
  await t.test("duplicate semantic key", () => {
    const db = database();
    insertRun(db, "duplicate-run");
    insertObservation(db, "duplicate-run", FIXTURES[0]!);
    insertObservation(db, "duplicate-run", {
      ...FIXTURES[0]!,
      observationId: "duplicate-operation-observation",
    });
    assert.throws(
      () =>
        exportDataGoApiContractsPortable(
          db,
          "duplicate-run",
          join(root, "duplicates"),
        ),
      /duplicate portable contract observation key/,
    );
    db.close();
  });

  await t.test("run source mismatch", () => {
    const db = database();
    insertRun(db, "wrong-source-run", "some-other-source");
    assert.throws(
      () =>
        exportDataGoApiContractsPortable(
          db,
          "wrong-source-run",
          join(root, "wrong-run-source"),
        ),
      /crawl run source mismatch/,
    );
    db.close();
  });

  await t.test("member source mismatch", () => {
    const db = database();
    insertRun(db, "wrong-member-run");
    insertObservation(db, "wrong-member-run", FIXTURES[0]!, {
      sourceId: "some-other-source",
    });
    assert.throws(
      () =>
        exportDataGoApiContractsPortable(
          db,
          "wrong-member-run",
          join(root, "wrong-member-source"),
        ),
      /source mismatch/,
    );
    db.close();
  });

  await t.test("mutable observation reused by a later run", () => {
    const db = database();
    insertRun(db, "stale-run");
    insertObservation(db, "stale-run", FIXTURES[0]!, {
      lastRunId: "later-run",
    });
    assert.throws(
      () =>
        exportDataGoApiContractsPortable(
          db,
          "stale-run",
          join(root, "stale-member"),
        ),
      /no longer reflects run stale-run/,
    );
    db.close();
  });
});
