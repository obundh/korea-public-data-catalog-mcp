import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

import * as cheerio from "cheerio";

import { repositoryRoot } from "./db.js";
import { parseLawRequestParameterGroups } from "./law-openapi-lib.js";

const SOURCE_ID = "law-openapi" as const;
const CONTRACT_VERIFIED_AT = "2026-07-19" as const;
const API_ORIGIN = "https://www.law.go.kr" as const;
const GUIDE_ORIGIN = "https://open.law.go.kr" as const;
const CREDENTIAL_ENVIRONMENT_VARIABLE = "LAW_OPEN_API_OC" as const;
const OUTPUT_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/law-openapi-source-evidence.json",
);

const EXPECTED = {
  run_id: "law-openapi-official-sample-smoke-20260718140755389",
  epoch_id: "kr-public-data-2026-07-18",
  collector_version: "law-openapi-guide-and-record-crawler-v1",
  parser_version: "law-openapi-html-json-parser-v2",
  report_path:
    "inventory/reports/law-openapi-official-sample-smoke-20260718140755389.json",
  report_sha256:
    "b237c6079d06ded3a1e5dc2f1cf19f9ac654c6f94282049960dc5b58962fae72",
  catalog_path:
    "inventory/raw/law-openapi/law-openapi-official-sample-smoke-20260718140755389/guide-catalog.html.gz",
  catalog_sha256:
    "b04e5f7e022a706707850aef277d7bb8ee2c1eb14385ea51c87962645d15b3c3",
  catalog_gzip_sha256:
    "f082b8a480890fc68b4c7ac5bb4b63560a333f1854a7f0576d646f0317ef1c4d",
  guide_path:
    "inventory/raw/law-openapi/law-openapi-official-sample-smoke-20260718140755389/guide-003-lsNwListGuide.html.gz",
  guide_sha256:
    "3cd0556a0cb0a78d56212b50082e05967648f38cc43c641d007dbd3df1a77c55",
  guide_gzip_sha256:
    "4c9a992d858edd5a194cd609babbd311d4939f8ddb9b2668c8f69c20d3af7cf7",
  sample_path:
    "inventory/raw/law-openapi/law-openapi-official-sample-smoke-20260718140755389/target-law-page-000001.json.gz",
  sample_sha256:
    "695a1db99b7618d0c6662f57f9257daff262a2aec1eb87aed5a247c43cdc9e2a",
  sample_gzip_sha256:
    "861657099a8cb86256be006a7a9ce40ed7792d071c7c4a798b7e46368bb68f01",
} as const;

const EXPECTED_REQUEST_PARAMETER_NAMES = [
  "OC",
  "target",
  "type",
  "search",
  "query",
  "display",
  "page",
  "sort",
  "date",
  "efYd",
  "ancYd",
  "ancNo",
  "rrClsCd",
  "nb",
  "org",
  "knd",
  "lsChapNo",
  "gana",
  "popYn",
] as const;

const EXPECTED_OFFICIAL_RESPONSE_FIELD_NAMES = [
  "target",
  "키워드",
  "section",
  "totalCnt",
  "page",
  "law id",
  "법령일련번호",
  "현행연혁코드",
  "법령명한글",
  "법령약칭명",
  "법령ID",
  "공포일자",
  "공포번호",
  "제개정구분명",
  "소관부처명",
  "소관부처코드",
  "법령구분명",
  "공동부령구분",
  "공포번호",
  "시행일자",
  "자법타법여부",
  "법령상세링크",
] as const;

const EXPECTED_OBSERVED_ROW_FIELDS = [
  "id",
  "공동부령정보",
  "공포번호",
  "공포일자",
  "법령ID",
  "법령구분명",
  "법령명한글",
  "법령상세링크",
  "법령약칭명",
  "법령일련번호",
  "소관부처명",
  "소관부처코드",
  "시행일자",
  "자법타법여부",
  "제개정구분명",
  "현행연혁코드",
] as const;

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function exact(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${label} changed: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
    );
  }
}

function readExpectedFile(
  root: string,
  path: string,
  expectedSha256: string,
): Buffer {
  const bytes = readFileSync(resolve(root, path));
  exact(sha256(bytes), expectedSha256, `${path} SHA-256`);
  return bytes;
}

function readExpectedGzip(
  root: string,
  path: string,
  expectedGzipSha256: string,
  expectedRawSha256: string,
): string {
  const compressed = readExpectedFile(root, path, expectedGzipSha256);
  const raw = gunzipSync(compressed);
  exact(sha256(raw), expectedRawSha256, `${path} raw SHA-256`);
  return raw.toString("utf8");
}

function parseReport(root: string): Record<string, unknown> {
  const raw = readExpectedFile(
    root,
    EXPECTED.report_path,
    EXPECTED.report_sha256,
  ).toString("utf8");
  const report = JSON.parse(raw) as Record<string, unknown>;
  exact(report.run_id, EXPECTED.run_id, "law report run_id");
  exact(report.epoch_id, EXPECTED.epoch_id, "law report epoch_id");
  exact(report.source_id, SOURCE_ID, "law report source_id");
  exact(report.status, "PARTIAL", "law report status");
  exact(report.credential_mode, "OFFICIAL_SAMPLE", "law credential mode");
  exact(report.credential_persisted, false, "law credential persistence");
  exact(
    report.official_reported_operation_count,
    191,
    "law reported guide count",
  );
  exact(report.parsed_operation_links, 195, "law DOM guide count");
  exact(report.unique_operation_html_names, 195, "law unique guide count");
  return report;
}

function parseCatalog(root: string): {
  reported_count: 191;
  dom_guide_document_count: 195;
  unique_html_name_count: 195;
  selected_catalog_position: 3;
  selected_title: "현행법령(공포일) 목록 조회";
} {
  const raw = readExpectedGzip(
    root,
    EXPECTED.catalog_path,
    EXPECTED.catalog_gzip_sha256,
    EXPECTED.catalog_sha256,
  );
  const $ = cheerio.load(raw);
  const reported = Number(
    $(".area_search .result_count .strong")
      .first()
      .text()
      .replace(/[^0-9]/g, ""),
  );
  const entries = $("a[onclick*='openApiGuide']")
    .toArray()
    .map((anchor) => {
      const onclick = $(anchor).attr("onclick") ?? "";
      const htmlName = onclick.match(/openApiGuide\('([^']+)'\)/)?.[1];
      if (!htmlName) throw new Error(`invalid guide link onclick: ${onclick}`);
      return {
        html_name: htmlName,
        title: $(anchor).text().replace(/\s+/g, " ").trim(),
      };
    });
  const selected = entries
    .map((entry, index) => ({ ...entry, position: index + 1 }))
    .filter((entry) => entry.html_name === "lsNwListGuide");
  exact(reported, 191, "catalog displayed guide count");
  exact(entries.length, 195, "catalog DOM guide document count");
  exact(new Set(entries.map((entry) => entry.html_name)).size, 195, "catalog unique guide htmlName count");
  exact(selected, [
    {
      html_name: "lsNwListGuide",
      title: "현행법령(공포일) 목록 조회",
      position: 3,
    },
  ], "selected guide catalog entry");
  return {
    reported_count: 191,
    dom_guide_document_count: 195,
    unique_html_name_count: 195,
    selected_catalog_position: 3,
    selected_title: "현행법령(공포일) 목록 조회",
  };
}

function parseGuide(root: string): {
  heading: string;
  request_url: string;
  request_parameters: Array<{
    name: string;
    value: string;
    description: string;
    required: boolean;
  }>;
  official_response_fields_verbatim: Array<{
    name: string;
    value: string;
    description: string;
  }>;
} {
  const raw = readExpectedGzip(
    root,
    EXPECTED.guide_path,
    EXPECTED.guide_gzip_sha256,
    EXPECTED.guide_sha256,
  );
  const $ = cheerio.load(raw);
  const groups = parseLawRequestParameterGroups(raw);
  exact(groups.length, 1, "lsNwListGuide request group count");
  const group = groups[0];
  if (!group) throw new Error("lsNwListGuide request group is missing");
  exact(group.targets, ["law"], "lsNwListGuide target");
  const requestTerm = $(".guide_area dt")
    .toArray()
    .map((term) => $(term).text().replace(/\s+/g, " ").trim())
    .find((term) => term.includes("/DRF/lawSearch.do?target=law"));
  const requestUrl = requestTerm?.match(
    /https?:\/\/www\.law\.go\.kr\/DRF\/lawSearch\.do\?target=law/,
  )?.[0];
  exact(
    requestUrl,
    "http://www.law.go.kr/DRF/lawSearch.do?target=law",
    "lsNwListGuide request URL",
  );
  exact(
    group.parameters.map((parameter) => parameter.name),
    EXPECTED_REQUEST_PARAMETER_NAMES,
    "lsNwListGuide request parameter names",
  );
  const responseTerm = $(".guide_area dt")
    .toArray()
    .find((term) =>
      $(term).text().toLowerCase().includes("response field"),
    );
  if (!responseTerm) throw new Error("lsNwListGuide response field table is missing");
  const responseRows = $(responseTerm)
    .next("dd")
    .find("table")
    .first()
    .find("tr")
    .toArray()
    .flatMap((row) => {
      const cells = $(row).children("td").toArray();
      if (cells.length < 2) return [];
      const values = cells.map((cell) =>
        $(cell).text().replace(/\s+/g, " ").trim(),
      );
      return [
        {
          name: values[0] ?? "",
          value: values[1] ?? "",
          description: values.slice(2).join(" "),
        },
      ];
    });
  exact(
    responseRows.map((row) => row.name),
    EXPECTED_OFFICIAL_RESPONSE_FIELD_NAMES,
    "lsNwListGuide response field labels",
  );
  const heading = $(".guide_area h3").first().text().replace(/\s+/g, " ").trim();
  exact(heading, "현행법령(공포일) 목록 조회 API", "lsNwListGuide heading");
  return {
    heading,
    request_url: "https://www.law.go.kr/DRF/lawSearch.do?target=law",
    request_parameters: group.parameters,
    official_response_fields_verbatim: responseRows,
  };
}

function parseSample(root: string): {
  http_status: 200;
  content_type: "application/json;charset=UTF-8";
  result_code: "00";
  result_message: "success";
  target: "law";
  page: 1;
  returned_rows: 3;
  reported_total: 5596;
  observed_envelope_fields: string[];
  observed_row_fields: string[];
} {
  const raw = readExpectedGzip(
    root,
    EXPECTED.sample_path,
    EXPECTED.sample_gzip_sha256,
    EXPECTED.sample_sha256,
  );
  if (/OC=(?!__REDACTED__)/i.test(raw)) {
    throw new Error("law sample fixture contains an unredacted OC value");
  }
  const parsed = JSON.parse(raw) as {
    LawSearch?: Record<string, unknown>;
  };
  const envelope = parsed.LawSearch;
  if (!envelope) throw new Error("law sample fixture has no LawSearch envelope");
  const rows = envelope.law;
  if (!Array.isArray(rows)) throw new Error("law sample fixture law rows are not an array");
  exact(envelope.resultCode, "00", "law sample resultCode");
  exact(envelope.resultMsg, "success", "law sample resultMsg");
  exact(envelope.target, "law", "law sample target");
  exact(envelope.page, "1", "law sample page");
  exact(envelope.numOfRows, "3", "law sample numOfRows");
  exact(envelope.totalCnt, "5596", "law sample totalCnt");
  exact(rows.length, 3, "law sample row count");
  const observedRowFields = [
    ...new Set(
      rows.flatMap((row) =>
        typeof row === "object" && row !== null ? Object.keys(row) : [],
      ),
    ),
  ].sort(compareStrings);
  exact(
    observedRowFields,
    EXPECTED_OBSERVED_ROW_FIELDS,
    "law sample observed row fields",
  );
  return {
    http_status: 200,
    content_type: "application/json;charset=UTF-8",
    result_code: "00",
    result_message: "success",
    target: "law",
    page: 1,
    returned_rows: 3,
    reported_total: 5596,
    observed_envelope_fields: Object.keys(envelope).sort(compareStrings),
    observed_row_fields: observedRowFields,
  };
}

export function buildLawOpenApiSourceEvidence(options: {
  root?: string;
} = {}) {
  const root = resolve(options.root ?? repositoryRoot);
  parseReport(root);
  const catalog = parseCatalog(root);
  const guide = parseGuide(root);
  const sample = parseSample(root);
  const payload = {
    contract_version: "law-openapi-source-evidence-v1" as const,
    official_source_id: SOURCE_ID,
    official_api_origin: API_ORIGIN,
    official_guide_origin: GUIDE_ORIGIN,
    credential_environment_variable: CREDENTIAL_ENVIRONMENT_VARIABLE,
    official_contract_verified_at: CONTRACT_VERIFIED_AT,
    runtime_readiness: {
      search_current_laws_by_name:
        "READY_OFFICIAL_SAMPLE_SUCCESS_RAW_JSON" as const,
    },
    provenance: {
      run_id: EXPECTED.run_id,
      epoch_id: EXPECTED.epoch_id,
      collector_version: EXPECTED.collector_version,
      parser_version: EXPECTED.parser_version,
      report_path: EXPECTED.report_path,
      report_sha256: EXPECTED.report_sha256,
      catalog_artifact_path: EXPECTED.catalog_path,
      catalog_artifact_sha256: EXPECTED.catalog_sha256,
      catalog_gzip_sha256: EXPECTED.catalog_gzip_sha256,
      guide_artifact_path: EXPECTED.guide_path,
      guide_artifact_sha256: EXPECTED.guide_sha256,
      guide_gzip_sha256: EXPECTED.guide_gzip_sha256,
      sample_artifact_path: EXPECTED.sample_path,
      sample_artifact_sha256: EXPECTED.sample_sha256,
      sample_gzip_sha256: EXPECTED.sample_gzip_sha256,
      credential_mode: "OFFICIAL_SAMPLE" as const,
      user_credential_success_fixture: false as const,
      credential_persisted: false as const,
    },
    coverage: {
      status: "PARTIAL" as const,
      embedded_guide_entry_count: 1 as const,
      observed_catalog_reported_count: catalog.reported_count,
      observed_catalog_dom_guide_document_count:
        catalog.dom_guide_document_count,
      observed_catalog_unique_html_name_count:
        catalog.unique_html_name_count,
      all_guide_documents_or_schema_variants_claimed: false as const,
      normalized_response_schema_claimed: false as const,
      scope_statement:
        "The embedded catalog intentionally contains only the hash-sealed lsNwListGuide entry. It does not claim all 191 displayed items, 195 observed guide documents, or every request-schema variant.",
      partial_reasons: [
        "OFFICIAL_191_VS_DOM_195_GUIDE_COUNT_MISMATCH",
        "ONLY_LS_NW_LIST_GUIDE_INCLUDED",
        "NO_USER_CREDENTIAL_SUCCESS_FIXTURE",
        "OFFICIAL_RESPONSE_LABELS_AND_OBSERVED_JSON_FIELDS_NOT_NORMALIZED",
      ] as const,
    },
    operations: [
      {
        operation_id: "search_current_laws_by_name" as const,
        callable: true as const,
        readiness: "READY_OFFICIAL_SAMPLE_SUCCESS_RAW_JSON" as const,
        method: "GET" as const,
        origin: API_ORIGIN,
        path: "/DRF/lawSearch.do" as const,
        documentation_url:
          "https://open.law.go.kr/LSO/openApi/guideResult.do?htmlName=lsNwListGuide",
        credential_query_parameter: "OC" as const,
        fixed_query: {
          target: "law" as const,
          type: "JSON" as const,
          search: "1" as const,
        },
        required_query_parameters: ["OC", "query"] as const,
        optional_query_parameters: ["display", "page"] as const,
        constraints: {
          query_non_blank: true,
          query_max_characters_local_safety_limit: 200,
          display_minimum: 1,
          display_maximum: 100,
          page_minimum: 1,
          page_maximum_local_safety_limit: 100_000,
          current_law_target_only: true,
          body_search_supported: false,
          raw_json_passthrough_only: true,
          normalized_law_row_schema: false,
        },
        evidence: {
          official_documentation_verified_at: CONTRACT_VERIFIED_AT,
          official_sample_success_fixture: true as const,
          user_credential_success_fixture: false as const,
          sample,
        },
      },
    ],
    guide_entries: [
      {
        dataset_id: "guide:lsNwListGuide" as const,
        html_name: "lsNwListGuide" as const,
        title: catalog.selected_title,
        heading: guide.heading,
        catalog_position: catalog.selected_catalog_position,
        catalog_group: "법령" as const,
        catalog_classification: "본문" as const,
        catalog_column: "LEFT" as const,
        guide_url:
          "https://open.law.go.kr/LSO/openApi/guideResult.do?htmlName=lsNwListGuide",
        request_url: guide.request_url,
        target: "law" as const,
        endpoint_kind: "SEARCH" as const,
        supported_operation_id: "search_current_laws_by_name" as const,
        request_parameters_verbatim: guide.request_parameters,
        official_response_fields_verbatim:
          guide.official_response_fields_verbatim,
        observed_json_envelope_fields: sample.observed_envelope_fields,
        observed_json_row_fields: sample.observed_row_fields,
        response_field_normalization_status:
          "RAW_ONLY_GUIDE_AND_FIXTURE_DIFFER" as const,
        raw_guide_sha256: EXPECTED.guide_sha256,
      },
    ],
  };
  return {
    ...payload,
    generated_payload_sha256: sha256(JSON.stringify(payload)),
  };
}

export type GeneratedLawOpenApiSourceEvidence = ReturnType<
  typeof buildLawOpenApiSourceEvidence
>;

export function generateLawOpenApiSourceEvidence(
  options: { outputPath?: string; root?: string } = {},
): {
  output_path: string;
  generated_payload_sha256: string;
  embedded_guide_entry_count: 1;
  callable_operation_count: 1;
} {
  const outputPath = resolve(options.outputPath ?? OUTPUT_PATH);
  const evidence = buildLawOpenApiSourceEvidence({ root: options.root });
  const bytes = Buffer.from(`${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  mkdirSync(dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, bytes, { flag: "wx", mode: 0o600 });
    renameSync(temporaryPath, outputPath);
  } catch (error) {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
  return {
    output_path: relative(repositoryRoot, outputPath).replaceAll("\\", "/"),
    generated_payload_sha256: evidence.generated_payload_sha256,
    embedded_guide_entry_count: 1,
    callable_operation_count: 1,
  };
}

function main(): void {
  const result = generateLawOpenApiSourceEvidence({
    outputPath:
      process.env.LAW_OPEN_API_SOURCE_EVIDENCE_OUTPUT?.trim() || undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main();
}
