import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  executeOfficialSourceDeepAudit,
  parseOfficialSourceDeepAuditAdjudications,
  preflightOfficialSourceDeepAudit,
  type OfficialSourceDeepAuditAdjudications,
} from "../scripts/inventory/apply-official-source-deep-audit-lib.js";
import type { RegistrySourceRecord } from "../scripts/inventory/apply-discovery-candidate-triage-lib.js";
import {
  parseDiscoveryPass,
  type DiscoveryPassInput,
} from "../scripts/inventory/source-universe-lib.js";

const root = resolve(import.meta.dirname, "..");
const schema = readFileSync(resolve(root, "inventory/schema.sql"), "utf8");
const productionPassPath = resolve(
  root,
  "inventory/discovery/passes/official-source-deep-audit-20260719-pass1.json",
);
const productionAdjudicationPath = resolve(
  root,
  "inventory/adjudications/official-source-deep-audit-20260719-pass1.json",
);
const passText = readFileSync(productionPassPath, "utf8");
const pass = parseDiscoveryPass(JSON.parse(passText) as unknown);
const adjudications = parseOfficialSourceDeepAuditAdjudications(
  JSON.parse(readFileSync(productionAdjudicationPath, "utf8")) as unknown,
);

interface Fixture {
  directory: string;
  databasePath: string;
  registryPath: string;
  receiptPath: string;
  database: DatabaseSync;
  initialRegistryText: string;
}

function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function insertRegistrySource(
  database: DatabaseSync,
  source: RegistrySourceRecord,
): void {
  database
    .prepare(
      `INSERT INTO source_registry (
         source_id, name, official_owner, base_url, authority_level,
         collector_type, enumeration_url, auth_env_var, review_state,
         enabled, discovered_from, notes, last_checked_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      source.source_id,
      source.name,
      source.official_owner,
      source.base_url,
      source.authority_level,
      source.collector_type,
      source.enumeration_url,
      source.auth_env_var,
      source.review_state,
      source.enabled ? 1 : 0,
      source.discovered_from,
      source.notes,
      "2026-07-19T00:00:00.000Z",
    );
}

function setupFixture(): Fixture {
  const directory = mkdtempSync(resolve(tmpdir(), "official-source-audit-"));
  const databasePath = resolve(directory, "inventory.sqlite3");
  const registryPath = resolve(directory, "source-registry.json");
  const receiptPath = resolve(directory, "receipt.json");
  const database = new DatabaseSync(databasePath);
  database.exec(schema);
  database.exec("PRAGMA foreign_keys = ON");
  const fullRegistry = JSON.parse(
    readFileSync(resolve(root, "inventory/source-registry.json"), "utf8"),
  ) as RegistrySourceRecord[];
  const initialRegistry = ["data-go-kr-api-contracts", "kma-api-hub"].map(
    (sourceId) => {
      const source = fullRegistry.find((item) => item.source_id === sourceId);
      assert.ok(source, `production registry must contain ${sourceId}`);
      return source;
    },
  );
  const initialRegistryText = `${JSON.stringify(initialRegistry, null, 2)}\n`;
  writeFileSync(registryPath, initialRegistryText, "utf8");
  for (const source of initialRegistry) insertRegistrySource(database, source);
  database
    .prepare(
      `INSERT INTO census_epoch (
         epoch_id, cutoff_at, scope_policy_version, state, created_at
       ) VALUES (?, '2026-07-18T00:00:00.000Z', 'fixture-policy', 'OPEN',
                 '2026-07-18T00:00:00.000Z')`,
    )
    .run(pass.epoch_id);

  const findingById = new Map(
    pass.findings.map((finding) => [finding.finding_id, finding]),
  );
  const insertCandidate = database.prepare(
    `INSERT INTO source_discovery_candidate (
       candidate_id, name, url, discovered_from, status, reason,
       first_seen_at, last_reviewed_at
     ) VALUES (?, ?, ?, 'fixture-prior-pass', ?, 'fixture prior evidence',
               '2026-07-18T00:00:00.000Z', '2026-07-18T01:00:00.000Z')`,
  );
  for (const decision of adjudications.decisions) {
    if (decision.expected_prior_status === "ABSENT") continue;
    const finding = findingById.get(decision.finding_id)!;
    insertCandidate.run(
      decision.candidate_id,
      `prior ${finding.name}`,
      finding.url,
      decision.expected_prior_status,
    );
  }
  return {
    directory,
    databasePath,
    registryPath,
    receiptPath,
    database,
    initialRegistryText,
  };
}

function cleanup(fixture: Fixture): void {
  try {
    fixture.database.close();
  } catch {
    // CLI tests close the original handle before spawning.
  }
  rmSync(fixture.directory, { recursive: true, force: true });
}

test("production pass와 adjudication은 25개 신규 source 및 모든 판정 근거를 완전하게 고정한다", () => {
  assert.equal(pass.findings.length, 35);
  assert.equal(
    adjudications.source_mutations.filter((item) => item.action === "INSERT")
      .length,
    25,
  );
  assert.deepEqual(
    adjudications.source_mutations
      .filter((item) => item.source.source_id.startsWith("redtable-"))
      .map((item) => item.source.source_id)
      .sort(),
    [
      "redtable-busan-7beach",
      "redtable-busan-food",
      "redtable-gwangju",
      "redtable-gyeongnam",
      "redtable-gyeongnam-mice",
      "redtable-incheon",
      "redtable-jeonnam",
      "redtable-seoul",
    ],
  );
  assert.equal(
    adjudications.decisions.filter(
      (item) => item.classification === "REVIEW_REQUIRED",
    ).length,
    5,
  );
  assert.deepEqual(
    adjudications.decisions
      .filter((item) => item.target_status === "REJECTED")
      .map((item) => item.classification)
      .sort(),
    ["OUT_OF_SCOPE_NON_PUBLIC_INSTITUTION", "STALE_OR_CORRECTION"],
  );
  for (const mutation of adjudications.source_mutations) {
    assert.equal(mutation.source.collector_type, "MANUAL_REVIEW");
    assert.equal(mutation.source.review_state, "OFFICIAL_URL_VERIFIED");
    for (const label of [
      "official_url=",
      "owner=",
      "reported_count=",
      "enumerated_count=",
      "db_direct=",
      "db_alias=",
      "missing=",
      "auth=",
      "blocker=",
    ]) {
      assert.match(mutation.source.notes, new RegExp(label));
    }
  }
  const mnd = adjudications.source_mutations.find(
    (item) => item.source.source_id === "mnd-open-data",
  )!.source;
  assert.equal(mnd.base_url, "https://opendata.mnd.go.kr/");
  assert.equal(
    mnd.enumeration_url,
    "https://opendata.mnd.go.kr/openinf/dataset/datasetlist2.jsp",
  );
  const data4library = adjudications.source_mutations.find(
    (item) => item.source.source_id === "data4library",
  )!.source;
  assert.match(data4library.notes, /reported_count=UNKNOWN/);
  assert.match(data4library.notes, /FULL_OPERATION_ENUMERATION_PENDING/);
});

test("CLI 기본 경로는 dry-run이며 fixture DB·registry·receipt를 변경하지 않는다", () => {
  const fixture = setupFixture();
  fixture.database.close();
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        "tsx",
        resolve(root, "scripts/inventory/apply-official-source-deep-audit.ts"),
        "--database",
        fixture.databasePath,
        "--registry",
        fixture.registryPath,
        "--pass",
        productionPassPath,
        "--adjudications",
        productionAdjudicationPath,
        "--receipt",
        fixture.receiptPath,
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /"mode": "DRY_RUN"/);
    assert.match(result.stdout, /"source_insert_count": 25/);
    assert.equal(readFileSync(fixture.registryPath, "utf8"), fixture.initialRegistryText);
    assert.equal(existsSync(fixture.receiptPath), false);
    const verify = new DatabaseSync(fixture.databasePath, { readOnly: true });
    try {
      assert.equal(
        verify.prepare("SELECT COUNT(*) AS count FROM source_registry").get()!
          .count,
        2,
      );
      assert.equal(
        verify
          .prepare("SELECT COUNT(*) AS count FROM source_discovery_pass")
          .get()!.count,
        0,
      );
    } finally {
      verify.close();
    }
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test("--apply 경로는 pass/findings/candidates/registry를 함께 반영하고 재실행은 no-op이다", () => {
  const fixture = setupFixture();
  try {
    const first = executeOfficialSourceDeepAudit({
      database: fixture.database,
      registryPath: fixture.registryPath,
      receiptPath: fixture.receiptPath,
      pass,
      passText,
      adjudications,
      apply: true,
      appliedAt: "2026-07-19T03:00:00.000Z",
    });
    assert.equal(first.mode, "APPLIED");
    assert.equal(first.preflight.source_insert_count, 25);
    assert.equal(first.preflight.source_update_count, 1);
    assert.equal(first.preflight.pass_insert_count, 1);
    assert.equal(first.preflight.finding_insert_count, 35);
    assert.equal(first.preflight.candidate_insert_count, 21);
    assert.equal(first.preflight.candidate_update_count, 14);
    assert.deepEqual(first.preflight.candidate_status_counts, {
      NEW: 0,
      VERIFYING: 5,
      ACCEPTED: 26,
      REJECTED: 2,
      DUPLICATE: 2,
    });
    assert.equal(existsSync(fixture.receiptPath), true);

    const registry = JSON.parse(
      readFileSync(fixture.registryPath, "utf8"),
    ) as RegistrySourceRecord[];
    assert.equal(registry.length, 27);
    assert.equal(
      fixture.database.prepare("SELECT COUNT(*) AS count FROM source_registry").get()!
        .count,
      27,
    );
    const kma = fixture.database
      .prepare("SELECT notes, last_checked_at FROM source_registry WHERE source_id = ?")
      .get("kma-api-hub") as { notes: string; last_checked_at: string };
    assert.match(kma.notes, /enumerated_count=481 unique operations/);
    assert.match(kma.notes, /db_alias=48 LINK/);
    assert.match(kma.notes, /db_direct=0 operations/);
    assert.equal(kma.last_checked_at, "2026-07-19T03:00:00.000Z");

    assert.deepEqual(
      plain(
        fixture.database
          .prepare(
            `SELECT disposition, COUNT(*) AS count
             FROM source_discovery_finding WHERE pass_id = ?
             GROUP BY disposition ORDER BY disposition`,
          )
          .all(pass.pass_id),
      ),
      [
        { disposition: "DUPLICATE", count: 2 },
        { disposition: "IN_SCOPE", count: 26 },
        { disposition: "OUT_OF_SCOPE", count: 2 },
        { disposition: "UNRESOLVED", count: 5 },
      ],
    );
    const candidateIds = adjudications.decisions.map(
      (decision) => decision.candidate_id,
    );
    const batchStatuses = fixture.database
      .prepare(
        `SELECT status, COUNT(*) AS count FROM source_discovery_candidate
         WHERE candidate_id IN (${candidateIds.map(() => "?").join(",")})
         GROUP BY status ORDER BY status`,
      )
      .all(...candidateIds);
    assert.deepEqual(plain(batchStatuses), [
      { status: "ACCEPTED", count: 26 },
      { status: "DUPLICATE", count: 2 },
      { status: "REJECTED", count: 2 },
      { status: "VERIFYING", count: 5 },
    ]);
    const reviewCandidates = fixture.database
      .prepare(
        `SELECT COUNT(*) AS count FROM source_discovery_candidate
         WHERE candidate_id IN (${candidateIds.map(() => "?").join(",")})
           AND status = 'VERIFYING'`,
      )
      .get(...candidateIds)!.count;
    assert.equal(reviewCandidates, 5);

    const candidateBefore = fixture.database
      .prepare(
        `SELECT last_reviewed_at FROM source_discovery_candidate
         WHERE candidate_id = ?`,
      )
      .get(adjudications.decisions[0]!.candidate_id)!.last_reviewed_at;
    const second = executeOfficialSourceDeepAudit({
      database: fixture.database,
      registryPath: fixture.registryPath,
      receiptPath: fixture.receiptPath,
      pass,
      passText,
      adjudications,
      apply: true,
      appliedAt: "2026-07-19T04:00:00.000Z",
    });
    assert.equal(second.preflight.already_applied, true);
    assert.equal(second.preflight.source_insert_count, 0);
    assert.equal(second.preflight.source_update_count, 0);
    assert.equal(second.preflight.pass_insert_count, 0);
    assert.equal(second.preflight.finding_insert_count, 0);
    assert.equal(second.preflight.candidate_insert_count, 0);
    assert.equal(second.preflight.candidate_update_count, 0);
    assert.equal(
      fixture.database
        .prepare(
          `SELECT last_checked_at FROM source_registry WHERE source_id = 'kma-api-hub'`,
        )
        .get()!.last_checked_at,
      "2026-07-19T03:00:00.000Z",
    );
    assert.equal(
      fixture.database
        .prepare(
          `SELECT last_reviewed_at FROM source_discovery_candidate
           WHERE candidate_id = ?`,
        )
        .get(adjudications.decisions[0]!.candidate_id)!.last_reviewed_at,
      candidateBefore,
    );
  } finally {
    cleanup(fixture);
  }
});

test("registry 교체 뒤 실패하면 SQLite transaction과 registry 파일을 모두 복원한다", () => {
  const fixture = setupFixture();
  try {
    assert.throws(
      () =>
        executeOfficialSourceDeepAudit({
          database: fixture.database,
          registryPath: fixture.registryPath,
          receiptPath: fixture.receiptPath,
          pass,
          passText,
          adjudications,
          apply: true,
          appliedAt: "2026-07-19T03:00:00.000Z",
          failureInjection: "AFTER_REGISTRY_SWAP",
        }),
      /Injected failure/,
    );
    assert.equal(readFileSync(fixture.registryPath, "utf8"), fixture.initialRegistryText);
    assert.equal(existsSync(fixture.receiptPath), false);
    assert.equal(
      fixture.database.prepare("SELECT COUNT(*) AS count FROM source_registry").get()!
        .count,
      2,
    );
    assert.equal(
      fixture.database
        .prepare("SELECT COUNT(*) AS count FROM source_discovery_pass")
        .get()!.count,
      0,
    );
    assert.equal(
      fixture.database
        .prepare(
          "SELECT COUNT(*) AS count FROM source_discovery_finding WHERE pass_id = ?",
        )
        .get(pass.pass_id)!.count,
      0,
    );
    const mnd = adjudications.decisions.find(
      (decision) => decision.finding_id === "mnd-open-data",
    )!;
    assert.equal(
      fixture.database
        .prepare(
          "SELECT status FROM source_discovery_candidate WHERE candidate_id = ?",
        )
        .get(mnd.candidate_id)!.status,
      "REJECTED",
    );
  } finally {
    cleanup(fixture);
  }
});

test("pass 바이트가 바뀌면 해시 gate가 적용을 거부한다", () => {
  const fixture = setupFixture();
  try {
    assert.throws(
      () =>
        preflightOfficialSourceDeepAudit(
          fixture.database,
          JSON.parse(fixture.initialRegistryText) as RegistrySourceRecord[],
          pass,
          `${passText} `,
          adjudications,
        ),
      /SHA-256/,
    );
  } finally {
    cleanup(fixture);
  }
});

test("parser는 status 전환과 source notes 증거 누락을 거부한다", () => {
  const broken = JSON.parse(
    JSON.stringify(adjudications),
  ) as OfficialSourceDeepAuditAdjudications;
  broken.decisions[0]!.target_status = "VERIFYING";
  assert.throws(
    () => parseOfficialSourceDeepAuditAdjudications(broken),
    /target status does not match/,
  );

  const missingEvidence = JSON.parse(
    JSON.stringify(adjudications),
  ) as OfficialSourceDeepAuditAdjudications;
  missingEvidence.source_mutations[0]!.source.notes = "official_url=only";
  assert.throws(
    () => parseOfficialSourceDeepAuditAdjudications(missingEvidence),
    /must preserve owner/,
  );
});
