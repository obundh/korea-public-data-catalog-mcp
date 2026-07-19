import assert from "node:assert/strict";
import test from "node:test";

import {
  auditAiHubFileReconciliation,
  auditAiHubEnumeration,
  canonicalizeAiHubPayload,
  parseAiHubAjaxFileList,
  parseAiHubCatalogPage,
  parseAiHubDatasetDetail,
  parseAiHubDisplaySize,
  parseAiHubFileTree,
  parseAiHubShellList,
} from "../scripts/inventory/ai-hub-collector-lib.js";

test("AI Hub catalog parser preserves stable access metadata and isolates volatile counters", () => {
  const html = `
    <div>데이터셋 (2건)</div>
    <ul>
      <li>
        <a href="/aihubdata/data/view.do?pageIndex=1&aihubDataSe=data&dataSetSn=593">
          <span class="labelPos">생성형AI</span>
          <p class="kind">농축수산</p>
          <p class="kind2">안심존(온라인)</p>
          <div class="textBox"><p class="text">지능형 스마트양식장 통합 데이터(가리비)</p></div>
          <div class="info">
            <p>조회수 1,234</p><p>관심등록 5</p><p>다운수 67</p>
            <p class="fileVolume" data-dataCnstcYear="2021">11811160064</p>
          </div>
          <span class="btnRight apply">신청하기</span>
        </a>
      </li>
      <li>
        <a href="/aihubdata/data/view.do?aihubDataSe=data&dataSetSn=71982">
          <p class="kind">헬스케어</p>
          <div class="textBox"><p class="text">네일 및 페디큐어 데이터</p></div>
          <div class="info"><p class="fileVolume" data-dataCnstcYear="2025">245182624311</p></div>
          <span class="btnRight down">다운로드</span>
        </a>
      </li>
    </ul>
    <a href="javascript:fnList(1)">1</a><a href="javascript:fnList(3)">끝</a>`;
  const parsed = parseAiHubCatalogPage(html, "data");
  assert.equal(parsed.reportedTotal, 2);
  assert.equal(parsed.reportedLastPage, 3);
  assert.equal(parsed.rows.length, 2);
  assert.deepEqual(parsed.rows[0], {
    datasetId: "593",
    catalogKind: "data",
    title: "지능형 스마트양식장 통합 데이터(가리비)",
    category: "농축수산",
    constructionYear: "2021",
    byteLength: 11811160064,
    accessLabel: "신청하기",
    safetyZoneLabel: "안심존(온라인)",
    badges: ["생성형AI"],
    landingUrl:
      "https://www.aihub.or.kr/aihubdata/data/view.do?aihubDataSe=data&dataSetSn=593&currMenu=115&topMenu=100",
    rawCounters: { views: 1234, likes: 5, downloads: 67 },
  });
  assert.deepEqual(canonicalizeAiHubPayload(parsed.rows[0]), {
    accessLabel: "신청하기",
    badges: ["생성형AI"],
    byteLength: 11811160064,
    catalogKind: "data",
    category: "농축수산",
    constructionYear: "2021",
    datasetId: "593",
    landingUrl:
      "https://www.aihub.or.kr/aihubdata/data/view.do?aihubDataSe=data&dataSetSn=593&currMenu=115&topMenu=100",
    safetyZoneLabel: "안심존(온라인)",
    title: "지능형 스마트양식장 통합 데이터(가리비)",
  });
});

test("AI Hub aihubshell list parser rejects the wrong branch and deduplicates exact rows", () => {
  const text = `==================DataSet 목록==================\n50, K-Fashion 이미지\n593, 지능형 스마트양식장 통합 데이터(가리비)\n593, 지능형 스마트양식장 통합 데이터(가리비)\n==========================================`;
  assert.deepEqual(parseAiHubShellList(text, "dataset"), [
    { key: "50", title: "K-Fashion 이미지" },
    { key: "593", title: "지능형 스마트양식장 통합 데이터(가리비)" },
  ]);
  assert.throws(() => parseAiHubShellList(text, "package"), /DataPackage/);
});

test("AI Hub file-tree parser retains hierarchy, display size, bytes, and exact file key", () => {
  const text = `The contents are encoded in UTF-8 including Korean characters.
=================공지사항===================
==========================================
    └─111.지능형 스마트양식장 통합 데이터(가리비)
        └─01.데이터
            ├─1.Training
            │   ├─라벨링데이터
            │   │   └─TL1.zip | 108 MB | 51937
            │   └─원천데이터
            │       └─TS1.zip | 11 GB | 51938`;
  assert.deepEqual(parseAiHubFileTree(text), [
    {
      fileKey: "51937",
      filename: "TL1.zip",
      displaySize: "108 MB",
      byteLength: 113246208,
      path: [
        "111.지능형 스마트양식장 통합 데이터(가리비)",
        "01.데이터",
        "1.Training",
        "라벨링데이터",
        "TL1.zip",
      ],
    },
    {
      fileKey: "51938",
      filename: "TS1.zip",
      displaySize: "11 GB",
      byteLength: 11811160064,
      path: [
        "111.지능형 스마트양식장 통합 데이터(가리비)",
        "01.데이터",
        "1.Training",
        "원천데이터",
        "TS1.zip",
      ],
    },
  ]);
  assert.equal(parseAiHubDisplaySize("1.5 TB"), 1649267441664);
  assert.equal(parseAiHubDisplaySize("unknown"), null);
});

test("AI Hub file-tree parser preserves levels that use the live three-character continuation token", () => {
  const text = `The contents are encoded in UTF-8 including Korean characters.
    └─dataset
        └─01.data
            ├─1.Training
            │  ├─labels
            │  │  └─train.zip | 1 MB | 1
            └─2.Validation
                └─labels
                    └─validation.zip | 2 MB | 2`;
  assert.deepEqual(
    parseAiHubFileTree(text).map((row) => row.path),
    [
      ["dataset", "01.data", "1.Training", "labels", "train.zip"],
      ["dataset", "01.data", "2.Validation", "labels", "validation.zip"],
    ],
  );
});

test("AI Hub AJAX file inventory independently reconciles exact file keys and paths", () => {
  const shell = parseAiHubFileTree(`The contents are encoded in UTF-8 including Korean characters.
    └─111.dataset
        └─01.data
            ├─TL1.zip | 108 MB | 51937
            └─TS1.zip | 11 GB | 51938`);
  const ajax = parseAiHubAjaxFileList(
    JSON.stringify({
      success: true,
      list: [
        {
          fileSn: 51937,
          fileSize: 112943182,
          fileStreCours: "111.dataset/01.data/TL1.zip",
          dataSetSn: "593",
        },
        {
          fileSn: "51938",
          fileSize: "12003676539",
          fileStreCours: "111.dataset/01.data/TS1.zip",
          dataSetSn: 593,
        },
      ],
    }),
  );
  assert.equal(ajax[0]?.byteLength, 112943182);
  assert.equal(ajax[1]?.datasetKey, "593");
  assert.deepEqual(auditAiHubFileReconciliation(shell, ajax), {
    complete: true,
    shellOnlyFileKeys: [],
    ajaxOnlyFileKeys: [],
    pathMismatches: [],
  });
  const mismatch = auditAiHubFileReconciliation(shell, ajax.slice(0, 1));
  assert.equal(mismatch.complete, false);
  assert.deepEqual(mismatch.shellOnlyFileKeys, ["51938"]);
});

test("AI Hub detail parser extracts the official metadata table without presentation markup", () => {
  const html = `
    <meta name="keywords" content="가리비, 스마트양식, 이미지">
    <div class="dataSetTitle"><h3>지능형 스마트양식장 통합 데이터(가리비)</h3><em>구축년도 : 2021</em></div>
    <table><tbody><tr><th scope="row">데이터 영역</th><td>농축수산</td><th scope="row">데이터 유형</th><td>이미지</td></tr>
    <tr><th scope="row">데이터 형식</th><td>JPG, JSON</td><th scope="row">라벨링 형식</th><td>JSON</td></tr></tbody></table>`;
  assert.deepEqual(parseAiHubDatasetDetail(html), {
    title: "지능형 스마트양식장 통합 데이터(가리비)",
    constructionYear: "2021",
    fields: {
      "데이터 영역": "농축수산",
      "데이터 유형": "이미지",
      "데이터 형식": "JPG, JSON",
      "라벨링 형식": "JSON",
    },
    keywords: ["가리비", "스마트양식", "이미지"],
  });
});

test("AI Hub enumeration audit requires all reported rows, details, and shell trees", () => {
  const makeRow = (datasetId: string, catalogKind: "data" | "extrldata") => ({
    datasetId,
    catalogKind,
    title: datasetId,
    category: "category",
    constructionYear: null,
    byteLength: null,
    accessLabel: null,
    safetyZoneLabel: null,
    badges: [],
    landingUrl: `https://example.test/${datasetId}`,
    rawCounters: { views: null, likes: null, downloads: null },
  });
  const complete = auditAiHubEnumeration({
    mainReportedTotal: 2,
    mainRows: [makeRow("1", "data"), makeRow("2", "data")],
    externalReportedTotal: 1,
    externalRows: [makeRow("3", "extrldata")],
    shellDatasets: [{ key: "1", title: "one" }],
    shellPackages: [{ key: "9", title: "package" }],
    detailKeys: ["data:1", "data:2", "extrldata:3"],
    fileTreeDatasetKeys: ["1"],
    packageTreeKeys: ["9"],
  });
  assert.equal(complete.complete, true);
  const incomplete = auditAiHubEnumeration({
    mainReportedTotal: 2,
    mainRows: [makeRow("1", "data")],
    externalReportedTotal: 1,
    externalRows: [makeRow("3", "extrldata")],
    shellDatasets: [{ key: "2", title: "two" }],
    shellPackages: [{ key: "9", title: "package" }],
    detailKeys: ["data:1"],
    fileTreeDatasetKeys: [],
    packageTreeKeys: [],
  });
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.mainCountDelta, -1);
  assert.deepEqual(incomplete.shellOnlyDatasetKeys, ["2"]);
  assert.deepEqual(incomplete.missingDetailKeys, ["extrldata:3"]);
  assert.deepEqual(incomplete.missingFileTreeDatasetKeys, ["2"]);
  assert.deepEqual(incomplete.missingPackageTreeKeys, ["9"]);
});
