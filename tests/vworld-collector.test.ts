import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  canonicalizeVworldPayload,
  extractVworldEndpoints,
  parseApiReferencePage,
  parseCatalogClassXml,
  parseDataServicePageV2,
  parseDownloadCatalogPage,
  parseDownloadDetailPage,
  parseNationalApiPage,
  parseOgcLayerReference,
  parseVworldCatalogGuide,
  stableDownloadDatasetFields,
} from "../scripts/inventory/crawl-vworld.js";
import { buildVworldCatalogSourceContracts } from "../scripts/inventory/export-vworld-catalog-source-contracts.js";
import {
  defaultDatabasePath,
  repositoryRoot,
} from "../scripts/inventory/db.js";

function catalogGuideFixture(): string {
  const table = (heading: string, rows: Array<[string, string, string]>) => `
    <div class="headline"><h5 class="title">${heading}</h5></div>
    <div class="grid"><table><thead><tr>
      <th>요청변수</th><th>설명</th><th>값</th>
    </tr></thead><tbody>${rows
      .map(
        ([name, description, values]) =>
          `<tr><td>${name}</td><td>${description}</td><td>${values}</td></tr>`,
      )
      .join("")}</tbody></table></div>`;
  const endpoint = (heading: string, url: string) => `
    <div class="headline"><h5 class="title">${heading}</h5></div>
    <div class="note bd"><div class="codetxt"><code>${url}</code></div></div>`;
  return `<article class="content">
    ${table("요청 파라미터", [
      ["gid_cd", "분류체계 코드", "01~16 *분류체계 정보 참고"],
      ["ds_id", "데이터셋 id", "-"],
      ["ds_nm", "데이터셋명", "-"],
      ["pageNo", "응답결과 페이지 번호", "숫자"],
      ["numOfRows", "한 페이지에 출력될 응답결과 건수", "최대(1000)"],
      ["format", "응답결과 포맷", "xml(기본값), json"],
    ])}
    ${endpoint("분류체계 정보", "https://api.vworld.kr/ned/dtmk/getGidList.do?format=[파일포맷]")}
    ${table("분류체계 정보 응답결과", [
      ["gid_cd", "분류체계 코드", "01~16 *분류체계 정보 참고"],
      ["gid_nm", "분류체계명", "-"],
    ])}
    ${endpoint("데이터셋명 요청", "https://api.vworld.kr/ned/dtmk/getGidDsList.do?format=[파일포맷]&amp;gid_cd=[gid코드]")}
    ${table("데이터셋명 응답결과", [
      ["ds_id", "데이터셋 id", "-"],
      ["ds_nm", "데이터셋명", "-"],
      ["sicd_nm", "분야 분류명", "국토관리 지역개발 등"],
      ["org_nm", "제공기관명", "국토교통부 등"],
      ["cls_kd_nm", "데이터 유형명", "공간, 속성"],
      ["sics_cd", "세부분류코드", "0101"],
      ["dta_dc", "데이터 설명", "-"],
      ["link_url", "공간정보 다운로드 상세페이지 URL", "-"],
    ])}
    ${endpoint("리소스 목록", "https://api.vworld.kr/ned/dtmk/getDatasetList.do?format=[파일포맷]&amp;gid_cd=[gid코드]&amp;ds_id=[데이터셋id]")}
    ${endpoint("리소스 검색", "https://api.vworld.kr/ned/dtmk/getDatasetList.do?format=[파일포맷]&amp;ds_nm=[데이터셋명]")}
    ${table("리소스 응답결과", [
      ["sicd_nm", "분야 분류명", "국토관리 지역개발 등"],
      ["org_nm", "제공기관명", "국토교통부 등"],
      ["cls_kd_nm", "데이터 유형명", "공간, 속성"],
      ["ds_nm", "데이터셋명", "-"],
      ["table_id", "테이블명", "-"],
      ["org_file_nm", "원본 파일명", "-"],
      ["upd_dt", "최신 갱신 일자", "-"],
      ["link_url", "공간정보 다운로드 상세페이지 URL", "-"],
      ["dta_dc", "데이터 설명", "-"],
    ])}
  </article>`;
}

test("API reference families preserve every official variant link", () => {
  const families = parseApiReferencePage(`
    <article class="content"><div class="list"><ul><li><div class="item">
      <div class="tit">WMS/WFS API</div><div class="con" title="OGC services">short</div>
      <a href="/dev/v4dv_wmsguide_s001.do">version 1</a>
      <a href="/dev/v4dv_wmsguide2_s001.do">version 2</a>
    </div></li></ul></div></article>`);
  assert.equal(families.length, 1);
  assert.equal(families[0]?.variants.length, 2);
  assert.equal(
    families[0]?.variants[1]?.href,
    "https://www.vworld.kr/dev/v4dv_wmsguide2_s001.do",
  );
});

test("catalog guide seals exactly three endpoints, four semantic modes, and official field tables", () => {
  const guide = parseVworldCatalogGuide(catalogGuideFixture());
  assert.equal(guide.endpoint_count, 3);
  assert.equal(guide.operation_mode_count, 4);
  assert.deepEqual(
    guide.endpoints.map((endpoint) => endpoint.endpoint),
    [
      "https://api.vworld.kr/ned/dtmk/getGidList.do",
      "https://api.vworld.kr/ned/dtmk/getGidDsList.do",
      "https://api.vworld.kr/ned/dtmk/getDatasetList.do",
    ],
  );
  assert.deepEqual(
    guide.endpoints.flatMap((endpoint) =>
      endpoint.operation_modes.map((mode) => ({
        operation_id: mode.operation_id,
        required: mode.required_parameters,
        optional: mode.optional_parameters,
      })),
    ),
    [
      {
        operation_id: "list_download_classes",
        required: [],
        optional: ["format"],
      },
      {
        operation_id: "list_download_datasets",
        required: ["gid_cd"],
        optional: ["pageNo", "numOfRows", "format"],
      },
      {
        operation_id: "list_download_resources_by_dataset_id",
        required: ["gid_cd", "ds_id"],
        optional: ["pageNo", "numOfRows", "format"],
      },
      {
        operation_id: "search_download_resources_by_name",
        required: ["ds_nm"],
        optional: ["pageNo", "numOfRows", "format"],
      },
    ],
  );
  assert.deepEqual(
    guide.endpoints.map((endpoint) => endpoint.response_fields.length),
    [2, 8, 9],
  );
  assert.deepEqual(
    guide.endpoints[2]?.request_fields.map((field) => field.name),
    ["gid_cd", "ds_id", "ds_nm", "pageNo", "numOfRows", "format"],
  );
});

test("catalog guide parser fails closed on field or endpoint signature drift", () => {
  assert.throws(
    () =>
      parseVworldCatalogGuide(
        catalogGuideFixture().replace(">numOfRows<", ">pageSize<"),
      ),
    /fields changed/u,
  );
  assert.throws(
    () =>
      parseVworldCatalogGuide(
        catalogGuideFixture().replace(
          "getGidDsList.do?format=[파일포맷]&amp;gid_cd=[gid코드]",
          "getGidDsList.do?gid_cd=[gid코드]&amp;format=[파일포맷]",
        ),
      ),
    /query signature changed/u,
  );
});

test("download catalog parser audits the reported page cardinality and all access metadata", () => {
  const page = parseDownloadCatalogPage(
    `
    <form id="eForm"><div class="count"><span>total 11 items</span><span>2 / 2 page</span></div>
    <div class="list"><ul><li><a class="item" href="javascript:listFnc.goDetail('DT', 'A-1');">
      <div class="tit">three dimensional terrain</div><div class="con">terrain description</div>
      <div class="path"><span>3D</span><span>terrain</span></div>
      <div class="format"><span>3D</span></div>
      <div class="txt"><span>institution<em>MOLIT</em></span><span>modified<em>2026-07-18</em></span></div>
    </a></li></ul></div></form>`,
    2,
  );
  assert.equal(page.reportedTotal, 11);
  assert.equal(page.datasets[0]?.serviceCode, "DT");
  assert.equal(page.datasets[0]?.datasetId, "A-1");
  assert.deepEqual(
    stableDownloadDatasetFields({
      기관: "국토교통부",
      다운로드: "1",
      문의: "2",
      조회: "3",
    }),
    { 기관: "국토교통부" },
  );
});

test("2D data and national-key pagers retain stable operation identities", () => {
  const data = parseDataServicePageV2(
    `
    <article class="content"><div class="count">total 11 items 2 / 2 page</div><div class="list"><ul><li>
      <a class="item row" href="javascript:listFnc.goDetail('cadastral');">
       <div class="cate">land</div><div class="tit">cadastral</div>
       <div class="txt"><span>serviceID<em>LP_PA_CBND</em></span><span>provider<em>MOLIT</em></span></div>
      </a></li></ul></div></article>`,
    2,
  );
  assert.equal(data.services[0]?.serviceKey, "cadastral");

  const national = parseNationalApiPage(
    `
    <article class="content"><div class="count">total 11 items 2 / 2 page</div><div class="list"><ul><li>
      <a class="item" href="javascript:listFnc.goDetail('11')">
       <div class="path"><span>fusion</span><span>building</span></div><div class="tit">building WMS</div>
       <div class="format"><span>MAP</span></div><div class="con">map operation</div>
      </a></li></ul></div></article>`,
    2,
  );
  assert.equal(national.operations[0]?.apiNumber, "11");
});

test("rowspans, one-protocol targets, and style variants collapse to exactly 169 WMS/WFS data targets", () => {
  const rows = Array.from(
    { length: 169 },
    (_value, index) =>
      `<tr><td>class ${index}</td><td>layer ${index}</td><td>wms_${index}</td><td>${index === 0 ? "" : `wfs_${index}`}</td><td>style_${index}</td><td>2D</td></tr>`,
  ).join("");
  const parsed = parseOgcLayerReference(
    `
    <article class="content"><p>service targets 169\uc885</p><table>
      <tr><th>\uad6c\ubd84</th><th>\ud55c\uae00\uba85\uce6d</th><th>WMS\uba85</th><th>WFS\uba85</th><th>\uc2a4\ud0c0\uc77c\uba85</th><th>\ube44\uace0</th></tr>${rows}
    </table></article>`,
    "2",
  );
  assert.equal(parsed.layers.length, 169);
  assert.equal(parsed.layers[0]?.wfsName, "");
  assert.equal(parsed.layers[168]?.styles[0]?.name, "style_99");
});

test("download detail parser keeps file identity and linked map dimensions", () => {
  const parsed = parseDownloadDetailPage(
    `
    <article class="article space download">
      <div class="count"><span>selected 0 items</span><span>total 1 items (1 / 1 page)</span></div>
      <div class="list bd box"><ul><li><div class="item row">
        <div class="format"><span>SHP</span></div><div class="path"><span>nationwide</span></div>
        <div class="tit">parcel.zip</div><div class="txt"><span>size<em>10 MB</em></span></div>
      </div><button onclick="listFnc.download('30052', '71', '10240')">download</button></li></ul></div>
      <div class="list card"><ul><li><div class="tit">parcel layer</div>
        <button onclick="fn_lyrMapPopup('LAYER_1','2D')">2D</button>
        <button onclick="fn_lyrMapPopup('LAYER_1','3D')">3D</button></li></ul></div>
    </article>`,
    "MK",
    "30052",
  );
  assert.equal(parsed.reportedTotal, 1);
  assert.equal(parsed.resources[0]?.fileNumber, "71");
  assert.deepEqual(
    parsed.layers.map((layer) => layer.dimension),
    ["2D", "3D"],
  );
});

test("classification XML is strict and documented endpoints never retain a key literal", () => {
  const rows = Array.from(
    { length: 16 },
    (_value, index) =>
      `<data><gid_cd>${String(index + 1).padStart(2, "0")}</gid_cd><gid_nm>class ${index + 1}</gid_nm></data>`,
  ).join("");
  assert.equal(
    parseCatalogClassXml(`<response><list>${rows}</list></response>`).length,
    16,
  );
  const endpoints = extractVworldEndpoints(`
    <article class="content">https://api.vworld.kr/req/search?key=secret-value&amp;request=search</article>
    <article><e id="requestUrl">https://api.vworld.kr/ned/data/getByZoning</e></article>`);
  assert.doesNotMatch(JSON.stringify(endpoints), /secret-value/);
  assert.ok(endpoints.includes("https://api.vworld.kr/ned/data/getByZoning"));
  assert.equal(
    JSON.stringify(canonicalizeVworldPayload({ b: 2, a: { d: 4, c: 3 } })),
    JSON.stringify(canonicalizeVworldPayload({ a: { c: 3, d: 4 }, b: 2 })),
  );
});

test("generated VWorld catalog contracts preserve the exact census, exposure, and integrity hashes", () => {
  const bytes = readFileSync(
    "src/source-mcp/generated/vworld-catalog-contracts.json",
  );
  const bundle = JSON.parse(bytes.toString("utf8")) as Record<string, any>;
  assert.equal(bundle.contract_version, "vworld-catalog-source-contracts-v1");
  assert.equal(bundle.official_source_id, "vworld");
  assert.equal(bundle.official_api_origin, "https://api.vworld.kr");
  assert.deepEqual(bundle.counts, {
    census_observations: 144357,
    endpoints: 3,
    operation_modes: 4,
    classifications: 16,
    datasets: 737,
    public_api_exposed_datasets: 658,
    public_api_unexposed_dt_datasets: 79,
    resource_observations: 142506,
    service_codes: { DT: 79, MK: 630, NA: 28 },
  });
  const { generated_payload_sha256: digest, ...payload } = bundle;
  assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.equal(
    digest,
    createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  );
  assert.equal(
    digest,
    "de3b8880dc53495e523891a9fe180d8d91be681f55631925ca90b4f93fbb144d",
  );
  assert.deepEqual(bundle.provenance, {
    run_id: "vworld-official-manifests-20260718224718013",
    preceding_same_version_run_id:
      "vworld-official-manifests-20260718224438251",
    epoch_id: "kr-public-data-2026-07-18",
    collector_version: "vworld-hierarchical-census-v2",
    parser_version: "vworld-html-xml-strict-v2",
    source_artifact_aggregate_sha256:
      "dbd7e13bef748eca164bf85e4a7e47ba968d43b9da46b4e511b72687b8cd5045",
    preceding_source_artifact_aggregate_sha256:
      "7ee1de6ffed35654d0e8de0fe580942f6c3af870c953a88a90e9d4c9aa99cb45",
    run_report_sha256:
      "93af6737bc253a84fe7db432dcdc7f58d10b9c61824ab68ab976651726273779",
    preceding_run_report_sha256:
      "6fce5b18995f6d87808c52498736479cb6f8cbdead50f98a6ffac82cf5411a82",
    raw_artifact_occurrence_count: 2694,
    raw_artifact_identity_sha256:
      "9a3a2befa4a20cfc8326d439aee7ed4d900a6755e6d7b58b4743e05dd8e44a86",
    preceding_changed_observation_count: 3,
    source_observation_aggregate_sha256:
      "dda35cc17485bbfe854438e4c62ccdaba1995232bbaf4d1a3551580ad69f655a",
    catalog_guide_artifact_sha256:
      "46af1a03067df89f42d8d1e65f9275d7ea22db8d02847537fd7f841cd6c7529d",
  });

  const expectedRequestFields: Record<string, Array<[string, boolean]>> = {
    list_download_classes: [["format", false]],
    list_download_datasets: [
      ["gid_cd", true],
      ["pageNo", false],
      ["numOfRows", false],
      ["format", false],
    ],
    list_download_resources_by_dataset_id: [
      ["gid_cd", true],
      ["ds_id", true],
      ["pageNo", false],
      ["numOfRows", false],
      ["format", false],
    ],
    search_download_resources_by_name: [
      ["ds_nm", true],
      ["pageNo", false],
      ["numOfRows", false],
      ["format", false],
    ],
  };
  assert.equal(bundle.operations.length, 4);
  assert.equal(
    new Set(bundle.operations.map((item: any) => item.path)).size,
    3,
  );
  for (const operation of bundle.operations) {
    assert.equal(operation.method, "GET");
    assert.equal(operation.origin, "https://api.vworld.kr");
    assert.deepEqual(operation.formats, ["json", "xml"]);
    assert.deepEqual(
      operation.request_fields.map((field: any) => [
        field.name,
        field.required,
      ]),
      expectedRequestFields[operation.operation_id],
    );
  }

  const classes = new Map(
    bundle.classifications.map((item: any) => [item.gid_cd, item]),
  );
  assert.equal(classes.size, 16);
  assert.equal(bundle.datasets.length, 737);
  assert.equal(
    new Set(bundle.datasets.map((item: any) => item.dataset_id)).size,
    737,
  );
  const serviceCounts = { DT: 0, MK: 0, NA: 0 };
  let exposed = 0;
  let resources = 0;
  const classCounts = new Map<string, { all: number; exposed: number }>();
  for (const dataset of bundle.datasets) {
    assert.equal(
      dataset.dataset_id,
      `download:${dataset.service_code}:${dataset.vworld_dataset_id}`,
    );
    assert.equal(dataset.callable, dataset.public_catalog_api_exposed);
    assert.equal(dataset.binary_download_requires_portal_login, true);
    assert.equal(classes.get(dataset.gid_cd)?.gid_nm, dataset.gid_nm);
    assert.equal(dataset.classification_path[0], dataset.gid_nm);
    serviceCounts[dataset.service_code as keyof typeof serviceCounts] += 1;
    exposed += Number(dataset.public_catalog_api_exposed);
    resources += dataset.resource_metadata_count;
    const count = classCounts.get(dataset.gid_cd) ?? { all: 0, exposed: 0 };
    count.all += 1;
    count.exposed += Number(dataset.public_catalog_api_exposed);
    classCounts.set(dataset.gid_cd, count);
    if (dataset.service_code === "DT") {
      assert.equal(dataset.callable, false);
      assert.equal(dataset.resource_metadata_count, 0);
    } else {
      assert.equal(dataset.callable, true);
    }
  }
  assert.deepEqual(serviceCounts, { DT: 79, MK: 630, NA: 28 });
  assert.equal(exposed, 658);
  assert.equal(resources, 142506);
  for (const classification of bundle.classifications) {
    assert.deepEqual(
      classCounts.get(classification.gid_cd) ?? { all: 0, exposed: 0 },
      {
        all: classification.dataset_count,
        exposed: classification.public_api_exposed_dataset_count,
      },
    );
  }
  assert.ok(
    bundle.datasets.some(
      (item: any) =>
        item.dataset_id === "download:DT:DAT_0000000000000068" &&
        item.title === "연속지적도" &&
        item.callable === false,
    ),
  );
  assert.ok(
    bundle.datasets.some(
      (item: any) =>
        item.dataset_id === "download:MK:30052" && item.callable === true,
    ),
  );
  assert.doesNotMatch(
    bytes.toString("utf8"),
    /VWORLD_API_KEY|VWORLD_PORTAL_SESSION_COOKIE/u,
  );
});

test("VWorld exporter replays the exact consecutive v2 changed-then-zero-delta lineage", () => {
  const database = new DatabaseSync(defaultDatabasePath, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 30000; PRAGMA query_only = ON");
  try {
    const generated = JSON.parse(
      readFileSync(
        "src/source-mcp/generated/vworld-catalog-contracts.json",
        "utf8",
      ),
    );
    assert.deepEqual(
      buildVworldCatalogSourceContracts({ database, root: repositoryRoot }),
      generated,
    );
  } finally {
    database.close();
  }
});
