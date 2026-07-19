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
  executeCandidateTriageApply,
  parseOfficialSourceAdjudications,
  type OfficialSourceAdjudicationFile,
  type RegistrySourceRecord,
} from "../scripts/inventory/apply-discovery-candidate-triage-lib.js";
import type {
  CandidateTriageDecision,
  CandidateTriageReport,
  DiscoveryCandidateTriageClassification,
} from "../scripts/inventory/discovery-candidate-triage-lib.js";

const root = resolve(import.meta.dirname, "..");
const schema = readFileSync(resolve(root, "inventory/schema.sql"), "utf8");
const inputHash = "a".repeat(64);

function plainRows(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function decision(
  id: string,
  classification: DiscoveryCandidateTriageClassification,
  canonicalSourceIds: string[] = [],
): CandidateTriageDecision {
  const url = `https://${id}.example.kr/catalog`;
  return {
    candidate_id: id,
    name: `${id} source`,
    url,
    normalized_url: url,
    hostname: `${id}.example.kr`,
    registrable_domain: "example.kr",
    discovered_from: "source_discovery_pass:fixture-pass",
    candidate_reason: `${id} blocker and evidence`,
    classification,
    confidence:
      classification === "REVIEW_REQUIRED" ? "MANUAL_REVIEW" : "DETERMINISTIC",
    rule_id: `RULE_${classification}`,
    rationale: `${classification} rationale`,
    canonical_source_ids: canonicalSourceIds,
    replacement_urls: [],
    provider_review_signals: [],
  };
}

function fixtureReport(): CandidateTriageReport {
  const decisions = [
    decision("candidate-official", "OFFICIAL_SOURCE"),
    decision("candidate-exact", "REGISTRY_EXACT_ALIAS", ["existing-source"]),
    decision("candidate-domain", "REGISTRY_DOMAIN_ALIAS", ["existing-source"]),
    decision("candidate-closed", "CLOSED_OR_MOVED"),
    decision("candidate-content", "NON_SOURCE_OR_CONTENT_LINK"),
    decision("candidate-review", "REVIEW_REQUIRED"),
  ];
  return {
    report_version: "source-discovery-candidate-triage-dry-run-v1",
    rules_version: "source-discovery-candidate-triage-rules-v1",
    generated_at: "2026-07-19T00:00:00.000Z",
    input: {
      candidate_count: decisions.length,
      registry_source_count: 1,
      provider_review_count: 0,
      finding_evidence_count: decisions.length,
      input_sha256: inputHash,
    },
    summary: {
      classification_counts: {
        OFFICIAL_SOURCE: 1,
        REGISTRY_EXACT_ALIAS: 1,
        REGISTRY_DOMAIN_ALIAS: 1,
        CLOSED_OR_MOVED: 1,
        NON_SOURCE_OR_CONTENT_LINK: 1,
        REVIEW_REQUIRED: 1,
      },
      auto_classified_count: 5,
      manual_review_required_count: 1,
      coverage_complete: true,
    },
    false_positive_guardrails: [],
    decisions,
    manual_review_queue: decisions.filter(
      (item) => item.classification === "REVIEW_REQUIRED",
    ),
  };
}

function fixtureAdjudications(): OfficialSourceAdjudicationFile {
  return parseOfficialSourceAdjudications({
    version: "discovery-candidate-official-source-adjudications-v1",
    triage_report_version: "source-discovery-candidate-triage-dry-run-v1",
    triage_input_sha256: inputHash,
    sources: [
      {
        candidate_id: "candidate-official",
        source_id: "official-source",
        official_owner: "공식 소유기관",
        authority_level: "OWNER",
      },
    ],
  });
}

interface Fixture {
  directory: string;
  databasePath: string;
  registryPath: string;
  reportPath: string;
  adjudicationPath: string;
  receiptPath: string;
  database: DatabaseSync;
  report: CandidateTriageReport;
  adjudications: OfficialSourceAdjudicationFile;
}

function setupFixture(): Fixture {
  const directory = mkdtempSync(resolve(tmpdir(), "candidate-triage-apply-"));
  const databasePath = resolve(directory, "inventory.sqlite3");
  const registryPath = resolve(directory, "source-registry.json");
  const reportPath = resolve(directory, "triage-report.json");
  const adjudicationPath = resolve(directory, "adjudications.json");
  const receiptPath = resolve(directory, "receipt.json");
  const database = new DatabaseSync(databasePath);
  database.exec(schema);
  database.exec("PRAGMA foreign_keys = ON");
  const existingSource: RegistrySourceRecord = {
    source_id: "existing-source",
    name: "기존 source",
    official_owner: "기존 기관",
    base_url: "https://existing.example.kr/",
    authority_level: "OWNER",
    collector_type: "MANUAL_REVIEW",
    enumeration_url: "https://existing.example.kr/catalog",
    auth_env_var: null,
    review_state: "OFFICIAL_URL_VERIFIED",
    enabled: true,
    discovered_from: "fixture",
    notes: "fixture source",
  };
  writeFileSync(registryPath, `${JSON.stringify([existingSource], null, 2)}\n`);
  database
    .prepare(
      `INSERT INTO source_registry (
         source_id, name, official_owner, base_url, authority_level,
         collector_type, enumeration_url, auth_env_var, review_state,
         enabled, discovered_from, notes, last_checked_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    )
    .run(
      existingSource.source_id,
      existingSource.name,
      existingSource.official_owner,
      existingSource.base_url,
      existingSource.authority_level,
      existingSource.collector_type,
      existingSource.enumeration_url,
      existingSource.auth_env_var,
      existingSource.review_state,
      existingSource.discovered_from,
      existingSource.notes,
      "2026-07-19T00:00:00.000Z",
    );
  database
    .prepare(
      `INSERT INTO census_epoch (
         epoch_id, cutoff_at, scope_policy_version, state, created_at
       ) VALUES ('fixture-epoch', '2026-07-19T00:00:00Z',
                 'fixture-policy', 'OPEN', '2026-07-19T00:00:00Z')`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO source_discovery_pass (
         pass_id, epoch_id, pass_name, method_family, independence_basis,
         started_at, finished_at, status, raw_evidence_json, notes
       ) VALUES ('fixture-pass', 'fixture-epoch', 'fixture pass',
                 'FIXTURE_METHOD', 'fixture', '2026-07-19T00:00:00Z',
                 '2026-07-19T00:00:01Z', 'COMPLETE', '[]', '')`,
    )
    .run();
  const report = fixtureReport();
  const insertCandidate = database.prepare(
    `INSERT INTO source_discovery_candidate (
       candidate_id, name, url, discovered_from, status, reason,
       first_seen_at, last_reviewed_at
     ) VALUES (?, ?, ?, ?, 'NEW', ?, '2026-07-19T00:00:00Z', NULL)`,
  );
  const insertFinding = database.prepare(
    `INSERT INTO source_discovery_finding (
       pass_id, finding_id, canonical_source_id, name, normalized_url,
       registrable_domain, evidence_url, disposition, rationale
     ) VALUES ('fixture-pass', ?, NULL, ?, ?, 'example.kr', ?,
               'UNRESOLVED', 'fixture')`,
  );
  for (const item of report.decisions) {
    insertCandidate.run(
      item.candidate_id,
      item.name,
      item.url,
      item.discovered_from,
      item.candidate_reason,
    );
    insertFinding.run(item.candidate_id, item.name, item.normalized_url, item.url);
  }
  const adjudications = fixtureAdjudications();
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(adjudicationPath, `${JSON.stringify(adjudications, null, 2)}\n`);
  return {
    directory,
    databasePath,
    registryPath,
    reportPath,
    adjudicationPath,
    receiptPath,
    database,
    report,
    adjudications,
  };
}

function cleanup(fixture: Fixture): void {
  try {
    fixture.database.close();
  } catch {
    // Some CLI tests close the original handle before spawning.
  }
  rmSync(fixture.directory, { recursive: true, force: true });
}

test("CLI는 --apply가 없으면 DB·registry·receipt를 전혀 변경하지 않는다", () => {
  const fixture = setupFixture();
  const registryBefore = readFileSync(fixture.registryPath, "utf8");
  fixture.database.close();
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        "tsx",
        resolve(root, "scripts/inventory/apply-discovery-candidate-triage.ts"),
        "--database",
        fixture.databasePath,
        "--registry",
        fixture.registryPath,
        "--report",
        fixture.reportPath,
        "--adjudications",
        fixture.adjudicationPath,
        "--receipt",
        fixture.receiptPath,
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /"mode": "DRY_RUN"/);
    assert.equal(readFileSync(fixture.registryPath, "utf8"), registryBefore);
    assert.equal(existsSync(fixture.receiptPath), false);
    const verify = new DatabaseSync(fixture.databasePath, { readOnly: true });
    try {
      assert.deepEqual(
        plainRows(verify
          .prepare("SELECT DISTINCT status FROM source_discovery_candidate")
          .all()),
        [{ status: "NEW" }],
      );
      assert.equal(
        verify
          .prepare("SELECT COUNT(*) AS count FROM source_registry")
          .get()!.count,
        1,
      );
    } finally {
      verify.close();
    }
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test("--apply 경로는 registry·후보·finding을 정확히 동기화하고 재실행은 no-op이다", () => {
  const fixture = setupFixture();
  try {
    const first = executeCandidateTriageApply({
      database: fixture.database,
      registryPath: fixture.registryPath,
      receiptPath: fixture.receiptPath,
      report: fixture.report,
      adjudications: fixture.adjudications,
      apply: true,
      appliedAt: "2026-07-19T01:00:00.000Z",
    });
    assert.equal(first.mode, "APPLIED");
    assert.deepEqual(first.preflight.candidate_status_counts, {
      ACCEPTED: 1,
      DUPLICATE: 2,
      REJECTED: 2,
      VERIFYING: 1,
    });
    assert.equal(first.preflight.registry_insert_count, 1);
    assert.equal(first.preflight.finding_change_count, 5);
    assert.equal(existsSync(fixture.receiptPath), true);

    const statuses = fixture.database
      .prepare(
        `SELECT candidate_id, status FROM source_discovery_candidate
         ORDER BY candidate_id`,
      )
      .all();
    assert.deepEqual(plainRows(statuses), [
      { candidate_id: "candidate-closed", status: "REJECTED" },
      { candidate_id: "candidate-content", status: "REJECTED" },
      { candidate_id: "candidate-domain", status: "DUPLICATE" },
      { candidate_id: "candidate-exact", status: "DUPLICATE" },
      { candidate_id: "candidate-official", status: "ACCEPTED" },
      { candidate_id: "candidate-review", status: "VERIFYING" },
    ]);
    const findings = fixture.database
      .prepare(
        `SELECT finding_id, disposition, canonical_source_id
         FROM source_discovery_finding ORDER BY finding_id`,
      )
      .all();
    assert.deepEqual(plainRows(findings), [
      {
        finding_id: "candidate-closed",
        disposition: "OUT_OF_SCOPE",
        canonical_source_id: null,
      },
      {
        finding_id: "candidate-content",
        disposition: "OUT_OF_SCOPE",
        canonical_source_id: null,
      },
      {
        finding_id: "candidate-domain",
        disposition: "DUPLICATE",
        canonical_source_id: "existing-source",
      },
      {
        finding_id: "candidate-exact",
        disposition: "DUPLICATE",
        canonical_source_id: "existing-source",
      },
      {
        finding_id: "candidate-official",
        disposition: "IN_SCOPE",
        canonical_source_id: "official-source",
      },
      {
        finding_id: "candidate-review",
        disposition: "UNRESOLVED",
        canonical_source_id: null,
      },
    ]);
    const source = fixture.database
      .prepare("SELECT * FROM source_registry WHERE source_id = 'official-source'")
      .get() as Record<string, unknown>;
    assert.equal(source.base_url, "https://candidate-official.example.kr/");
    assert.equal(
      source.enumeration_url,
      "https://candidate-official.example.kr/catalog",
    );
    assert.equal(source.collector_type, "MANUAL_REVIEW");
    assert.equal(source.review_state, "OFFICIAL_URL_VERIFIED");
    assert.match(String(source.notes), /candidate-official blocker and evidence/);
    assert.match(String(source.notes), /RULE_OFFICIAL_SOURCE/);
    const registry = JSON.parse(
      readFileSync(fixture.registryPath, "utf8"),
    ) as RegistrySourceRecord[];
    assert.equal(registry.length, 2);
    assert.deepEqual(
      registry.find((item) => item.source_id === "official-source"),
      {
        source_id: "official-source",
        name: "candidate-official source",
        official_owner: "공식 소유기관",
        base_url: "https://candidate-official.example.kr/",
        authority_level: "OWNER",
        collector_type: "MANUAL_REVIEW",
        enumeration_url: "https://candidate-official.example.kr/catalog",
        auth_env_var: null,
        review_state: "OFFICIAL_URL_VERIFIED",
        enabled: true,
        discovered_from: "source_discovery_pass:fixture-pass",
        notes: source.notes,
      },
    );

    const second = executeCandidateTriageApply({
      database: fixture.database,
      registryPath: fixture.registryPath,
      receiptPath: fixture.receiptPath,
      report: fixture.report,
      adjudications: fixture.adjudications,
      apply: true,
      appliedAt: "2026-07-19T02:00:00.000Z",
    });
    assert.equal(second.preflight.already_applied, true);
    assert.equal(second.preflight.candidate_change_count, 0);
    assert.equal(second.preflight.finding_change_count, 0);
    assert.equal(second.preflight.registry_insert_count, 0);
  } finally {
    cleanup(fixture);
  }
});

test("registry 교체 뒤 실패하면 DB transaction과 registry 파일을 모두 복원한다", () => {
  const fixture = setupFixture();
  const registryBefore = readFileSync(fixture.registryPath, "utf8");
  try {
    assert.throws(
      () =>
        executeCandidateTriageApply({
          database: fixture.database,
          registryPath: fixture.registryPath,
          receiptPath: fixture.receiptPath,
          report: fixture.report,
          adjudications: fixture.adjudications,
          apply: true,
          appliedAt: "2026-07-19T01:00:00.000Z",
          failureInjection: "AFTER_REGISTRY_SWAP",
        }),
      /Injected failure/,
    );
    assert.equal(readFileSync(fixture.registryPath, "utf8"), registryBefore);
    assert.equal(existsSync(fixture.receiptPath), false);
    assert.deepEqual(
      plainRows(fixture.database
        .prepare("SELECT DISTINCT status FROM source_discovery_candidate")
        .all()),
      [{ status: "NEW" }],
    );
    assert.equal(
      fixture.database
        .prepare("SELECT COUNT(*) AS count FROM source_registry")
        .get()!.count,
      1,
    );
    assert.deepEqual(
      plainRows(fixture.database
        .prepare("SELECT DISTINCT disposition FROM source_discovery_finding")
        .all()),
      [{ disposition: "UNRESOLVED" }],
    );
  } finally {
    cleanup(fixture);
  }
});
