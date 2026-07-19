import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  persistKmaRecords,
  persistKmaReconciliations,
} from "../scripts/inventory/crawl-kma-api-hub.js";
import {
  KMA_API_HUB_EXPECTED_CONTRACT,
  auditKmaCatalog,
  type KmaInventoryRecord,
} from "../scripts/inventory/kma-api-hub-collector-lib.js";

const records: KmaInventoryRecord[] = [
  {
    externalId: "category:2",
    recordType: "KMA_API_CATEGORY",
    title: "지상관측",
    description: "지상 관측자료",
    classification: "지상관측",
    landingUrl: "https://apihub.kma.go.kr/apiList.do?seqApi=2",
    payload: { category_id: "2", access_type: "API_CATALOG_CATEGORY" },
    checklistStatus: "NON_DATA_RECORD_CONFIRMED",
  },
  {
    externalId: "group:2:238",
    recordType: "KMA_API_GROUP",
    title: "종관기상관측(ASOS)",
    description: "지상관측 > 종관기상관측(ASOS)",
    classification: "지상관측 > 종관기상관측(ASOS)",
    landingUrl: "https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=238",
    payload: {
      parent_source_id: "kma-api-hub",
      parent_external_id: "category:2",
      access_type: "API_CATALOG_GROUP",
    },
    checklistStatus: "NON_DATA_RECORD_CONFIRMED",
  },
  {
    externalId: "operation:418",
    recordType: "KMA_API_OPERATION",
    title: "시간자료",
    description: "시간자료 조회",
    classification: "지상관측 > 종관기상관측(ASOS)",
    landingUrl: "https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=238",
    payload: {
      method: "GET",
      authentication_required: true,
      endpoint_templates: [
        "https://apihub.kma.go.kr/api/typ01/url/example?tm={tm}&authKey={credential}",
      ],
    },
    checklistStatus: "BLOCKED_AUTH",
  },
  {
    externalId: "placement:2:238:418:fixture",
    recordType: "KMA_API_OPERATION_PLACEMENT",
    title: "1.1 시간자료",
    description: "공식 렌더링 변형",
    classification: "지상관측 > 종관기상관측(ASOS) > 지상 관측자료 조회",
    landingUrl: "https://apihub.kma.go.kr/apiList.do?seqApi=2&seqApiSub=238",
    payload: {
      parent_source_id: "kma-api-hub",
      parent_external_id: "operation:418",
      access_type: "API_VARIANT_RELATION",
    },
    checklistStatus: "ACCESS_EVIDENCE_READY",
  },
];

function addRun(database: DatabaseSync, runId: string): void {
  database
    .prepare(
      `INSERT INTO crawl_run (
        run_id, epoch_id, source_id, mode, collector_version, parser_version,
        started_at, status
      ) VALUES (?, 'epoch-kma', 'kma-api-hub', 'FULL', 'fixture-v1',
                'fixture-parser-v1', ?, 'RUNNING')`,
    )
    .run(runId, `2026-07-19T00:00:0${runId.at(-1)}.000Z`);
}

test("KMA records reuse the census ledger transactionally and deactivate only a complete supplied set", () => {
  const directory = mkdtempSync(join(tmpdir(), "kma-ledger-test-"));
  try {
    const databasePath = join(directory, "census.sqlite3");
    const database = new DatabaseSync(databasePath);
    database.exec(readFileSync("inventory/schema.sql", "utf8"));
    database
      .prepare(
        `INSERT INTO census_epoch (
          epoch_id, cutoff_at, scope_policy_version, state, created_at
        ) VALUES ('epoch-kma', '2026-07-19T00:00:00.000Z', 'fixture-v1',
                  'OPEN', '2026-07-19T00:00:00.000Z')`,
      )
      .run();
    database
      .prepare(
        `INSERT INTO source_registry (
          source_id, name, official_owner, base_url, authority_level,
          collector_type, enumeration_url, auth_env_var, review_state,
          enabled, discovered_from, notes
        ) VALUES ('kma-api-hub', '기상청 API허브', '기상청',
                  'https://apihub.kma.go.kr/', 'OWNER', 'PAGE',
                  'https://apihub.kma.go.kr/main.do', NULL,
                  'OFFICIAL_URL_VERIFIED', 1, 'fixture', '')`,
      )
      .run();

    addRun(database, "run-1");
    assert.deepEqual(persistKmaRecords(database, "run-1", records), {
      newCount: 4,
      changedCount: 0,
      missingCount: 0,
    });
    assert.equal(
      (
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM source_observation WHERE source_id = 'kma-api-hub' AND active_in_source = 1",
          )
          .get() as { count: number }
      ).count,
      4,
    );
    assert.equal(
      (
        database
          .prepare("SELECT COUNT(*) AS count FROM source_snapshot_member WHERE run_id = 'run-1'")
          .get() as { count: number }
      ).count,
      4,
    );

    const incompleteAudit = auditKmaCatalog(
      [],
      [],
      [],
      KMA_API_HUB_EXPECTED_CONTRACT,
    );
    persistKmaReconciliations(
      database,
      "epoch-kma",
      "run-1",
      incompleteAudit,
    );
    assert.equal(
      (
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM count_reconciliation WHERE source_id = 'kma-api-hub' AND status = 'OPEN'",
          )
          .get() as { count: number }
      ).count,
      9,
    );

    addRun(database, "run-2");
    const changedRecords = records.map((record) =>
      record.externalId === "operation:418"
        ? { ...record, payload: { ...record.payload, documentation_revision: 2 } }
        : record,
    );
    assert.deepEqual(persistKmaRecords(database, "run-2", changedRecords), {
      newCount: 0,
      changedCount: 1,
      missingCount: 0,
    });

    addRun(database, "run-3");
    assert.deepEqual(persistKmaRecords(database, "run-3", records.slice(0, 2)), {
      newCount: 0,
      changedCount: 0,
      missingCount: 2,
    });
    assert.equal(
      (
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM source_observation WHERE source_id = 'kma-api-hub' AND active_in_source = 0",
          )
          .get() as { count: number }
      ).count,
      2,
    );
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(
      (database.prepare("PRAGMA integrity_check").get() as { integrity_check: string })
        .integrity_check,
      "ok",
    );
    database.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
