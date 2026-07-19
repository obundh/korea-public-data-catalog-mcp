import assert from "node:assert/strict";
import test from "node:test";

import {
  auditItemTree,
  auditTableTree,
  canonicalizeEcosPayload,
  parseItemListResponse,
  parseTableListResponse,
  sanitizeEcosUrl,
  type EcosItemRow,
  type EcosTableRow,
} from "../scripts/inventory/crawl-ecos.js";

test("ECOS 통계표 응답을 부모-자식 트리 노드로 파싱한다", () => {
  const parsed = parseTableListResponse(
    JSON.stringify({
      StatisticTableList: {
        list_total_count: 2,
        row: [
          {
            P_STAT_CODE: "*",
            STAT_CODE: "ROOT",
            STAT_NAME: "1. 통화/금융",
            CYCLE: null,
            SRCH_YN: "N",
            ORG_NAME: null,
          },
          {
            P_STAT_CODE: "ROOT",
            STAT_CODE: "102Y004",
            STAT_NAME: "본원통화 구성내역",
            CYCLE: "M",
            SRCH_YN: "Y",
            ORG_NAME: "한국은행",
          },
        ],
      },
    }),
  );
  assert.equal(parsed.reportedTotal, 2);
  assert.equal(parsed.rows[1]?.searchable, true);
  assert.equal(parsed.rows[1]?.parentStatCode, "ROOT");
  assert.equal(auditTableTree(parsed.rows).reconciled, true);
});

test("ECOS 통계항목 응답에서 그룹·부모항목·주기 계층을 보존한다", () => {
  const parsed = parseItemListResponse(
    JSON.stringify({
      StatisticItemList: {
        list_total_count: "2",
        row: [
          {
            STAT_CODE: "102Y004",
            STAT_NAME: "본원통화 구성내역",
            GRP_CODE: "Group1",
            GRP_NAME: "계정항목",
            ITEM_CODE: "ABA1",
            ITEM_NAME: "본원통화",
            P_ITEM_CODE: null,
            P_ITEM_NAME: null,
            CYCLE: "M",
            START_TIME: "200310",
            END_TIME: "202605",
            DATA_CNT: "272",
            UNIT_NAME: "십억원",
            WEIGHT: null,
          },
          {
            STAT_CODE: "102Y004",
            STAT_NAME: "본원통화 구성내역",
            GRP_CODE: "Group1",
            GRP_NAME: "계정항목",
            ITEM_CODE: "ABA104",
            ITEM_NAME: "현금통화",
            P_ITEM_CODE: "ABA1",
            P_ITEM_NAME: "본원통화",
            CYCLE: "M",
            START_TIME: "200310",
            END_TIME: "202605",
            DATA_CNT: 272,
            UNIT_NAME: "십억원",
            WEIGHT: "1",
          },
        ],
      },
    }),
  );
  assert.equal(parsed.reportedTotal, 2);
  assert.equal(parsed.rows[0]?.dataCount, 272);
  assert.equal(parsed.rows[1]?.parentItemCode, "ABA1");
  assert.equal(auditItemTree(parsed.rows).reconciled, true);
});

test("샘플의 무자료 INFO-200은 빈 페이지로 명시적으로 파싱한다", () => {
  const parsed = parseItemListResponse(
    JSON.stringify({
      RESULT: {
        CODE: "INFO-200",
        MESSAGE: "해당하는 데이터가 없습니다.",
      },
    }),
  );
  assert.equal(parsed.reportedTotal, 0);
  assert.deepEqual(parsed.rows, []);
  assert.equal(parsed.resultCode, "INFO-200");
});

test("트리 감사는 누락 부모, 순환, 중복을 COMPLETE로 인정하지 않는다", () => {
  const tableRows: EcosTableRow[] = [
    {
      parentStatCode: "B",
      statCode: "A",
      statName: "A",
      cycle: null,
      searchable: false,
      organizationName: null,
    },
    {
      parentStatCode: "A",
      statCode: "B",
      statName: "B",
      cycle: null,
      searchable: false,
      organizationName: null,
    },
    {
      parentStatCode: "MISSING",
      statCode: "C",
      statName: "C",
      cycle: "M",
      searchable: true,
      organizationName: "한국은행",
    },
  ];
  const audit = auditTableTree(tableRows);
  assert.equal(audit.reconciled, false);
  assert.deepEqual(audit.cycleStatCodes, ["A", "B"]);
  assert.deepEqual(audit.missingParentReferences, [
    { stat_code: "C", parent_stat_code: "MISSING" },
  ]);

  const item: EcosItemRow = {
    statCode: "T",
    statName: "표",
    groupCode: "Group1",
    groupName: "항목",
    itemCode: "CHILD",
    itemName: "자식",
    parentItemCode: "ABSENT",
    parentItemName: null,
    cycle: "M",
    startTime: "202001",
    endTime: "202012",
    dataCount: 12,
    unitName: null,
    weight: null,
  };
  assert.equal(auditItemTree([item]).reconciled, false);
});

test("canonical payload는 객체 키 순서와 무관하고 ECOS URL의 키를 제거한다", () => {
  assert.equal(
    JSON.stringify(canonicalizeEcosPayload({ b: 2, a: { d: 4, c: 3 } })),
    JSON.stringify(canonicalizeEcosPayload({ a: { c: 3, d: 4 }, b: 2 })),
  );
  const sanitized = sanitizeEcosUrl(
    "https://ecos.bok.or.kr/api/StatisticItemList/VERY_SECRET/json/kr/1/10/102Y004/",
  );
  assert.doesNotMatch(sanitized, /VERY_SECRET/);
  assert.match(sanitized, /__REDACTED__/);
});
