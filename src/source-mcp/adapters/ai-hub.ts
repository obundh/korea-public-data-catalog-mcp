import { load } from "cheerio";

import { SourceMcpError } from "../error.js";
import { aiHubManifest } from "../manifests/ai-hub.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  OperationArguments,
  OperationCallOptions,
  OperationResponse,
  SearchDatasetsInput,
  SourceAdapter,
  SourceOperationManifest,
  SourceRuntimeContext,
} from "../types.js";

interface AiHubIndexRow {
  id: string;
  title: string;
  kind: "dataset" | "package";
}

type AiHubScreenCatalogKind = "data" | "extrldata";

interface AiHubScreenCatalogRow {
  datasetId: string;
  catalogKind: AiHubScreenCatalogKind;
  title: string;
  category: string;
  constructionYear: string | null;
  byteLength: number | null;
  accessLabel: string | null;
  safetyZoneLabel: string | null;
  badges: string[];
  landingUrl: string;
}

interface AiHubScreenCatalogPage {
  reportedTotal: number;
  rows: AiHubScreenCatalogRow[];
}

interface AiHubFileRow {
  fileSn: string;
  filename: string;
  displaySize: string;
  byteLength: number | null;
  path: string[];
}

interface AiHubExactFileRow {
  fileSn: string;
  filename: string;
  byteLength: number;
  path: string[];
  datasetKey: string | null;
}

interface AiHubReconciledFileRow extends AiHubFileRow {
  byteLength: number;
  shellEstimatedByteLength: number | null;
}

function normalizeText(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

function parseScreenInteger(value: string): number | null {
  const normalized = value.replace(/[^0-9-]/g, "");
  if (!/^-?\d+$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseScreenCatalogPage(
  html: string,
  catalogKind: AiHubScreenCatalogKind,
): AiHubScreenCatalogPage {
  const $ = load(html);
  const bodyText = normalizeText($("body").text());
  const totalMatch = bodyText.match(/데이터셋\s*\(([\d,]+)건\)/);
  if (!totalMatch) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `AI Hub ${catalogKind} 화면에 데이터셋 총계가 없습니다.`,
    );
  }
  const reportedTotal = Number(totalMatch[1]!.replaceAll(",", ""));
  if (!Number.isSafeInteger(reportedTotal) || reportedTotal < 0) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `AI Hub ${catalogKind} 화면의 데이터셋 총계가 잘못되었습니다.`,
    );
  }

  const rows = new Map<string, AiHubScreenCatalogRow>();
  $('a[href*="/aihubdata/data/view.do"][href*="dataSetSn="]').each(
    (_index, anchor) => {
      const href = $(anchor).attr("href");
      if (!href) return;
      const url = new URL(href, "https://www.aihub.or.kr");
      const datasetId = url.searchParams.get("dataSetSn")?.trim() ?? "";
      const actualKind = url.searchParams.get("aihubDataSe")?.trim() ?? "";
      if (!/^\d+$/.test(datasetId) || actualKind !== catalogKind) return;
      const item = $(anchor).closest("li");
      const title = normalizeText(item.find(".textBox .text").first().text());
      const category = normalizeText(item.find(".kind").first().text());
      if (!title || !category) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `AI Hub ${catalogKind}:${datasetId} 화면 행에 제목 또는 분류가 없습니다.`,
        );
      }
      const fileVolume = item.find(".fileVolume").first();
      const constructionYear =
        normalizeText(
          fileVolume.attr("data-dataCnstcYear") ??
            fileVolume.attr("data-datacnstcyear") ??
            "",
        ) || null;
      const accessLabel =
        normalizeText(item.find(".btnRight").first().text()) || null;
      const safetyZoneLabel =
        normalizeText(item.find(".kind2").first().text()) || null;
      const badges = [
        ...new Set(
          item
            .find(".labelPos")
            .map((_badgeIndex, badge) => normalizeText($(badge).text()))
            .get()
            .filter(Boolean),
        ),
      ].sort((left, right) => left.localeCompare(right, "ko"));
      const landingUrl = new URL(href, "https://www.aihub.or.kr");
      landingUrl.search = "";
      landingUrl.searchParams.set(
        "currMenu",
        catalogKind === "data" ? "115" : "118",
      );
      landingUrl.searchParams.set("topMenu", "100");
      landingUrl.searchParams.set("aihubDataSe", catalogKind);
      landingUrl.searchParams.set("dataSetSn", datasetId);
      const row: AiHubScreenCatalogRow = {
        datasetId,
        catalogKind,
        title,
        category,
        constructionYear,
        byteLength: parseScreenInteger(fileVolume.text()),
        accessLabel,
        safetyZoneLabel,
        badges,
        landingUrl: landingUrl.toString(),
      };
      const previous = rows.get(datasetId);
      if (previous && JSON.stringify(previous) !== JSON.stringify(row)) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `AI Hub ${catalogKind}:${datasetId} 화면 행이 충돌합니다.`,
        );
      }
      rows.set(datasetId, row);
    },
  );
  if (reportedTotal > 0 && rows.size === 0) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `AI Hub ${catalogKind} 화면 총계는 ${reportedTotal}이지만 행을 찾지 못했습니다.`,
    );
  }
  return {
    reportedTotal,
    rows: [...rows.values()].sort((left, right) =>
      left.datasetId.localeCompare(right.datasetId, "en", { numeric: true }),
    ),
  };
}

function responseText(response: OperationResponse): string {
  if (response.encoding !== "text" || typeof response.data !== "string") {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${response.operation_id} 응답이 공식 aihubshell 텍스트 형식이 아닙니다.`,
    );
  }
  return response.data;
}

function responseObject(response: OperationResponse): Record<string, JsonValue> {
  if (
    response.encoding !== "json" ||
    response.data === null ||
    Array.isArray(response.data) ||
    typeof response.data !== "object"
  ) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `${response.operation_id} 응답이 공식 JSON 객체 형식이 아닙니다.`,
    );
  }
  return response.data;
}

function parseIndex(text: string, kind: "dataset" | "package"): AiHubIndexRow[] {
  const expectedHeader = kind === "dataset" ? "DataSet 목록" : "DataPackage 목록";
  if (!text.includes(expectedHeader)) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `AI Hub 공개 목록에 ${expectedHeader} 표지가 없습니다.`,
    );
  }
  const rows = new Map<string, AiHubIndexRow>();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s*,\s*(.+?)\s*$/);
    if (!match) continue;
    const id = match[1]!;
    const title = normalizeText(match[2]!);
    if (!title) continue;
    const row = { id, title, kind } as const;
    const previous = rows.get(id);
    if (previous && previous.title !== title) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `AI Hub 공개 목록의 키 ${id} 제목이 충돌합니다.`,
      );
    }
    rows.set(id, row);
  }
  if (rows.size === 0) {
    throw new SourceMcpError("UPSTREAM_RESPONSE_INVALID", "AI Hub 공개 목록이 비어 있습니다.");
  }
  return [...rows.values()].sort((left, right) =>
    left.id.localeCompare(right.id, "en", { numeric: true }),
  );
}

async function fetchCompleteScreenCatalog(
  catalogKind: AiHubScreenCatalogKind,
  context: SourceRuntimeContext,
): Promise<{ reportedTotal: number; rows: AiHubScreenCatalogRow[] }> {
  const operationId =
    catalogKind === "data" ? "list_main_catalog" : "list_external_catalog";
  const commonArguments: OperationArguments = {
    curr_menu: catalogKind === "data" ? 115 : 118,
    top_menu: 100,
    page_size: 1000,
  };
  const fetchPage = async (pageIndex: number) =>
    parseScreenCatalogPage(
      responseText(
        await context.callOperation(operationId, {
          ...commonArguments,
          page_index: pageIndex,
          ...(catalogKind === "data" ? { sort_order: "ORDER001" } : {}),
        }),
      ),
      catalogKind,
    );
  const first = await fetchPage(1);
  const pageCount = Math.max(1, Math.ceil(first.reportedTotal / 1000));
  if (pageCount > 100) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `AI Hub ${catalogKind} 카탈로그 ${pageCount}페이지가 manifest 상한 100을 초과합니다.`,
    );
  }
  const rows = new Map<string, AiHubScreenCatalogRow>();
  const addPage = (page: AiHubScreenCatalogPage) => {
    if (page.reportedTotal !== first.reportedTotal) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `AI Hub ${catalogKind} 페이지 사이의 총계가 달라졌습니다.`,
      );
    }
    for (const row of page.rows) {
      const previous = rows.get(row.datasetId);
      if (previous) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `AI Hub ${catalogKind}:${row.datasetId}가 여러 페이지에 중복되었습니다.`,
        );
      }
      rows.set(row.datasetId, row);
    }
  };
  addPage(first);
  for (let pageIndex = 2; pageIndex <= pageCount; pageIndex += 1) {
    addPage(await fetchPage(pageIndex));
  }
  if (rows.size !== first.reportedTotal) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `AI Hub ${catalogKind} 화면 총계 ${first.reportedTotal}와 완전 열거 ${rows.size}가 다릅니다.`,
    );
  }
  return {
    reportedTotal: first.reportedTotal,
    rows: [...rows.values()].sort((left, right) =>
      left.datasetId.localeCompare(right.datasetId, "en", { numeric: true }),
    ),
  };
}

const SIZE_MULTIPLIERS: Record<string, number> = {
  B: 1,
  BYTE: 1,
  BYTES: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
};

function parseDisplaySize(value: string): number | null {
  const match = normalizeText(value)
    .replaceAll(",", "")
    .match(/^(\d+(?:\.\d+)?)\s*([A-Za-z]+)$/);
  if (!match) return null;
  const amount = Number(match[1]);
  const multiplier = SIZE_MULTIPLIERS[match[2]!.toUpperCase()];
  if (!Number.isFinite(amount) || multiplier === undefined) return null;
  const result = Math.round(amount * multiplier);
  return Number.isSafeInteger(result) ? result : null;
}

function parseFileTree(text: string): AiHubFileRow[] {
  if (!text.includes("The contents are encoded in UTF-8")) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      "AI Hub 파일트리에 공식 UTF-8 표지가 없습니다.",
    );
  }
  const parentAtDepth = new Map<number, string>();
  const files = new Map<string, AiHubFileRow>();
  for (const line of text.split(/\r?\n/)) {
    const markers = [line.indexOf("├─"), line.indexOf("└─")].filter(
      (index) => index >= 0,
    );
    if (markers.length === 0) continue;
    const markerIndex = Math.min(...markers);
    // AI Hub의 트리는 공백 4칸뿐 아니라 `│  ` 3문자 continuation을 사용한다.
    // 따라서 들여쓰기를 고정 폭으로 나누지 않고 marker의 절대 열을 depth key로 쓴다.
    const depth = markerIndex;
    const content = normalizeText(line.slice(markerIndex + 2));
    const file = content.match(/^(.+?)\s*\|\s*([^|]+?)\s*\|\s*(\d+)\s*$/);
    if (file) {
      const filename = normalizeText(file[1]!);
      const displaySize = normalizeText(file[2]!);
      const fileSn = file[3]!;
      const path = [...parentAtDepth.entries()]
        .filter(([parentDepth]) => parentDepth < depth)
        .sort(([left], [right]) => left - right)
        .map(([, name]) => name)
        .concat(filename);
      const row: AiHubFileRow = {
        fileSn,
        filename,
        displaySize,
        byteLength: parseDisplaySize(displaySize),
        path,
      };
      const previous = files.get(fileSn);
      if (previous && JSON.stringify(previous) !== JSON.stringify(row)) {
        throw new SourceMcpError(
          "UPSTREAM_RESPONSE_INVALID",
          `AI Hub 파일트리의 fileSn ${fileSn} 경로가 충돌합니다.`,
        );
      }
      files.set(fileSn, row);
      continue;
    }
    if (content) {
      parentAtDepth.set(depth, content);
      for (const parentDepth of parentAtDepth.keys()) {
        if (parentDepth > depth) parentAtDepth.delete(parentDepth);
      }
    }
  }
  return [...files.values()].sort((left, right) =>
    left.fileSn.localeCompare(right.fileSn, "en", { numeric: true }),
  );
}

function requiredScalarString(value: JsonValue | undefined, context: string): string {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `AI Hub exact 파일 목록 ${context} 값이 문자열 또는 숫자가 아닙니다.`,
    );
  }
  const normalized = String(value).trim();
  if (!normalized) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `AI Hub exact 파일 목록 ${context} 값이 비어 있습니다.`,
    );
  }
  return normalized;
}

function parseExactFileList(response: OperationResponse): AiHubExactFileRow[] {
  const envelope = responseObject(response);
  if (envelope.success !== true || !Array.isArray(envelope.list)) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      "AI Hub exact 파일 목록 응답이 success=true/list 배열 형식이 아닙니다.",
    );
  }
  const rows = new Map<string, AiHubExactFileRow>();
  for (const [index, value] of envelope.list.entries()) {
    if (value === null || Array.isArray(value) || typeof value !== "object") {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `AI Hub exact 파일 목록 list[${index}]가 객체가 아닙니다.`,
      );
    }
    const fileSn = requiredScalarString(value.fileSn, `list[${index}].fileSn`);
    if (!/^\d+$/.test(fileSn)) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `AI Hub exact 파일 목록 list[${index}].fileSn이 숫자가 아닙니다.`,
      );
    }
    const byteLength =
      typeof value.fileSize === "number"
        ? value.fileSize
        : Number(value.fileSize);
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `AI Hub exact 파일 목록 list[${index}].fileSize가 안전한 바이트 정수가 아닙니다.`,
      );
    }
    const rawPath = requiredScalarString(
      value.fileStreCours,
      `list[${index}].fileStreCours`,
    );
    const path = rawPath.split("/").map(normalizeText).filter(Boolean);
    if (path.length === 0) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `AI Hub exact 파일 목록 list[${index}] 경로가 비어 있습니다.`,
      );
    }
    const datasetKey =
      value.dataSetSn === null || value.dataSetSn === undefined
        ? null
        : requiredScalarString(value.dataSetSn, `list[${index}].dataSetSn`);
    const row: AiHubExactFileRow = {
      fileSn,
      filename: path.at(-1)!,
      byteLength,
      path,
      datasetKey,
    };
    const previous = rows.get(fileSn);
    if (previous && JSON.stringify(previous) !== JSON.stringify(row)) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `AI Hub exact 파일 목록 fileSn ${fileSn} 행이 충돌합니다.`,
      );
    }
    rows.set(fileSn, row);
  }
  return [...rows.values()].sort((left, right) =>
    left.fileSn.localeCompare(right.fileSn, "en", { numeric: true }),
  );
}

function knownBytes(files: readonly AiHubFileRow[]): string {
  return files
    .reduce(
      (sum, file) =>
        file.byteLength === null ? sum : sum + BigInt(file.byteLength),
      0n,
    )
    .toString();
}

function fileAsJson(file: AiHubReconciledFileRow): JsonValue {
  return {
    file_sn: file.fileSn,
    filename: file.filename,
    display_size: file.displaySize,
    byte_length: file.byteLength,
    byte_length_source: "official_ajax_fileSize",
    shell_estimated_byte_length: file.shellEstimatedByteLength,
    path: file.path,
  };
}

async function fetchReconciledFiles(
  kind: "dataset" | "package",
  key: string,
  context: SourceRuntimeContext,
): Promise<AiHubReconciledFileRow[]> {
  const treeOperationId =
    kind === "dataset" ? "get_dataset_file_tree" : "get_package_file_tree";
  const exactOperationId =
    kind === "dataset"
      ? "get_dataset_exact_file_list"
      : "get_package_exact_file_list";
  const [treeResponse, exactResponse] = await Promise.all([
    context.callOperation(treeOperationId, {
      [kind === "dataset" ? "dataset_key" : "package_key"]: key,
    }),
    context.callOperation(
      exactOperationId,
      kind === "dataset"
        ? { dataset_key: key, package_key_empty: "" }
        : { dataset_key_empty: "", package_key: key },
    ),
  ]);
  const shellFiles = parseFileTree(responseText(treeResponse));
  const exactFiles = parseExactFileList(exactResponse);
  const exactByKey = new Map(exactFiles.map((file) => [file.fileSn, file]));
  if (shellFiles.length !== exactFiles.length) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `AI Hub ${kind} ${key} shell/AJAX 파일 수가 ${shellFiles.length}/${exactFiles.length}로 다릅니다.`,
    );
  }
  const reconciled = shellFiles.map((shellFile) => {
    const exactFile = exactByKey.get(shellFile.fileSn);
    if (!exactFile) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `AI Hub ${kind} ${key} fileSn ${shellFile.fileSn}이 exact AJAX 목록에 없습니다.`,
      );
    }
    if (shellFile.path.join("/") !== exactFile.path.join("/")) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `AI Hub ${kind} ${key} fileSn ${shellFile.fileSn}의 shell/AJAX 경로가 다릅니다.`,
      );
    }
    if (kind === "dataset" && exactFile.datasetKey !== key) {
      throw new SourceMcpError(
        "UPSTREAM_RESPONSE_INVALID",
        `AI Hub dataset ${key} fileSn ${shellFile.fileSn}의 AJAX dataSetSn이 일치하지 않습니다.`,
      );
    }
    exactByKey.delete(shellFile.fileSn);
    return {
      ...shellFile,
      byteLength: exactFile.byteLength,
      shellEstimatedByteLength: shellFile.byteLength,
    };
  });
  if (exactByKey.size > 0) {
    throw new SourceMcpError(
      "UPSTREAM_RESPONSE_INVALID",
      `AI Hub ${kind} ${key} exact AJAX 목록에 shell에 없는 fileSn이 있습니다.`,
    );
  }
  return reconciled;
}

export const aiHubAdapter: SourceAdapter = {
  manifest: aiHubManifest,

  async searchDatasets(
    input: SearchDatasetsInput,
    context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const [mainCatalog, externalCatalog, shellDatasetResponse, packageResponse] =
      await Promise.all([
        fetchCompleteScreenCatalog("data", context),
        fetchCompleteScreenCatalog("extrldata", context),
        context.callOperation("list_datasets", {}),
        input.includePackages
          ? context.callOperation("list_data_packages", {})
          : Promise.resolve(null),
      ]);
    const shellDatasets = parseIndex(responseText(shellDatasetResponse), "dataset");
    const packages = packageResponse
      ? parseIndex(responseText(packageResponse), "package")
      : [];
    const screenRows = [...mainCatalog.rows, ...externalCatalog.rows];
    const screenByDatasetId = new Map<string, AiHubScreenCatalogRow[]>();
    for (const row of screenRows) {
      const candidates = screenByDatasetId.get(row.datasetId) ?? [];
      candidates.push(row);
      screenByDatasetId.set(row.datasetId, candidates);
    }
    const shellMatchByCatalogId = new Map<
      string,
      { key: string; quality: "id_and_title" | "id_only" }
    >();
    const matchedShellKeys = new Set<string>();
    for (const shellRow of shellDatasets) {
      const candidates = screenByDatasetId.get(shellRow.id) ?? [];
      const exactTitle = candidates.filter(
        (candidate) => normalizeText(candidate.title) === normalizeText(shellRow.title),
      );
      const match =
        exactTitle.length === 1
          ? { row: exactTitle[0]!, quality: "id_and_title" as const }
          : candidates.length === 1
            ? { row: candidates[0]!, quality: "id_only" as const }
            : null;
      if (!match) continue;
      shellMatchByCatalogId.set(
        `${match.row.catalogKind}:${match.row.datasetId}`,
        { key: shellRow.id, quality: match.quality },
      );
      matchedShellKeys.add(shellRow.id);
    }
    const screenSearchRows = screenRows.map((row) => {
      const catalogId = `${row.catalogKind}:${row.datasetId}`;
      const shellMatch = shellMatchByCatalogId.get(catalogId) ?? null;
      return {
        searchText: normalizeText(
          [
            catalogId,
            row.datasetId,
            row.title,
            row.category,
            row.accessLabel ?? "",
            row.safetyZoneLabel ?? "",
            ...row.badges,
          ].join(" "),
        ),
        value: {
          catalog_id: catalogId,
          dataset_id: row.datasetId,
          kind: "dataset",
          catalog_kind: row.catalogKind,
          title: row.title,
          category: row.category,
          construction_year: row.constructionYear,
          byte_length: row.byteLength,
          access_label: row.accessLabel,
          safety_zone_label: row.safetyZoneLabel,
          badges: row.badges,
          official_landing_url: row.landingUrl,
          shell_file_tree_available: shellMatch !== null,
          shell_dataset_key: shellMatch?.key ?? null,
          shell_match_quality: shellMatch?.quality ?? null,
          details_kind: shellMatch ? "dataset" : null,
        } satisfies JsonValue,
      };
    });
    const shellOnlyRows = shellDatasets
      .filter((row) => !matchedShellKeys.has(row.id))
      .map((row) => ({
        searchText: normalizeText(`shell:${row.id} ${row.id} ${row.title}`),
        value: {
          catalog_id: `shell:${row.id}`,
          dataset_id: row.id,
          kind: "dataset",
          catalog_kind: "shell_only",
          title: row.title,
          category: null,
          construction_year: null,
          byte_length: null,
          access_label: null,
          safety_zone_label: null,
          badges: [],
          official_landing_url: null,
          shell_file_tree_available: true,
          shell_dataset_key: row.id,
          shell_match_quality: "shell_only",
          details_kind: "dataset",
        } satisfies JsonValue,
      }));
    const packageRows = packages.map((row) => ({
      searchText: normalizeText(`package:${row.id} ${row.id} ${row.title}`),
      value: {
        catalog_id: `package:${row.id}`,
        dataset_id: row.id,
        kind: "package",
        catalog_kind: "package",
        title: row.title,
        category: null,
        construction_year: null,
        byte_length: null,
        access_label: null,
        safety_zone_label: null,
        badges: [],
        official_landing_url: null,
        shell_file_tree_available: true,
        shell_dataset_key: row.id,
        shell_match_quality: "package_index",
        details_kind: "package",
      } satisfies JsonValue,
    }));
    const query = normalizeText(input.query ?? "").toLocaleLowerCase("ko");
    const searchable = [...screenSearchRows, ...shellOnlyRows, ...packageRows];
    const matching = searchable.filter((row) =>
      query ? row.searchText.toLocaleLowerCase("ko").includes(query) : true,
    );
    const page = matching.slice(input.cursor, input.cursor + input.limit);
    const nextCursor =
      input.cursor + page.length < matching.length
        ? input.cursor + page.length
        : null;
    const catalogTotal =
      mainCatalog.reportedTotal + externalCatalog.reportedTotal;
    return {
      source_id: aiHubManifest.sourceId,
      catalog_surface: "official_screen_catalog_with_aihubshell_access_map",
      query,
      catalog_total: catalogTotal,
      shell_access_total: shellDatasets.length,
      searchable_record_total: searchable.length,
      total_matches: matching.length,
      cursor: input.cursor,
      next_cursor: nextCursor,
      returned: page.length,
      datasets: page.map((row) => row.value),
      coverage_scope: {
        official_screen_catalog_complete: true,
        catalog_total: catalogTotal,
        main_catalog_total: mainCatalog.reportedTotal,
        external_catalog_total: externalCatalog.reportedTotal,
        screen_namespaces: ["data", "extrldata"],
        screen_rows_enumerated: screenRows.length,
        shell_access_total: shellDatasets.length,
        shell_to_screen_matched_total: matchedShellKeys.size,
        shell_only_total: shellOnlyRows.length,
        screen_without_shell_file_tree_total: screenRows.length - shellMatchByCatalogId.size,
        package_access_total: input.includePackages ? packages.length : null,
        package_records_included: input.includePackages,
        details_scope:
          "get_dataset_details는 shell_file_tree_available=true인 dataset/package만 지원",
      },
    };
  },

  async getDatasetDetails(
    input: GetDatasetDetailsInput,
    context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const files = await fetchReconciledFiles(input.kind, input.datasetId, context);
    const query = normalizeText(input.fileQuery ?? "").toLocaleLowerCase("ko");
    const filtered = files.filter((file) =>
      query ? file.path.join(" / ").toLocaleLowerCase("ko").includes(query) : true,
    );
    const page = filtered.slice(input.cursor, input.cursor + input.limit);
    const nextCursor =
      input.cursor + page.length < filtered.length
        ? input.cursor + page.length
        : null;
    return {
      source_id: aiHubManifest.sourceId,
      dataset_id: input.datasetId,
      kind: input.kind,
      file_count: files.length,
      known_total_bytes: knownBytes(files),
      file_query: query || null,
      matching_file_count: filtered.length,
      cursor: input.cursor,
      next_cursor: nextCursor,
      files: page.map(fileAsJson),
      note:
        "fileSn/경로는 공개 shell과 공식 화면 AJAX를 완전 교차검증했고 byte_length는 AJAX fileSize의 exact 바이트입니다. 다운로드 가능 여부는 사용자 계정 승인 상태와 별개입니다.",
    };
  },

  async beforeCallApi(
    operation: SourceOperationManifest,
    args: OperationArguments,
    options: OperationCallOptions,
    context: SourceRuntimeContext,
  ): Promise<void> {
    if (operation.risk !== "download") return;
    const kind = operation.id === "download_dataset_file" ? "dataset" : "package";
    const keyName = kind === "dataset" ? "dataset_key" : "package_key";
    const key = String(args[keyName] ?? "");
    const fileSn = String(args.file_sn ?? "");
    const files = await fetchReconciledFiles(kind, key, context);
    const file = files.find((candidate) => candidate.fileSn === fileSn);
    if (!file) {
      throw new SourceMcpError(
        "DATASET_FILE_NOT_FOUND",
        `공개 ${kind} 파일트리에 fileSn ${fileSn}이 없습니다.`,
      );
    }
    if (file.byteLength === null) {
      throw new SourceMcpError(
        "DOWNLOAD_SIZE_UNKNOWN",
        `fileSn ${fileSn}의 크기를 검증할 수 없어 다운로드를 차단했습니다.`,
      );
    }
    const callLimit =
      options.maxResponseBytes ?? aiHubManifest.downloadPolicy.defaultMaxBytes;
    const allowed = Math.min(callLimit, aiHubManifest.downloadPolicy.hardMaxBytes);
    if (file.byteLength > allowed) {
      throw new SourceMcpError(
        "DOWNLOAD_TOO_LARGE",
        `fileSn ${fileSn} 크기 ${file.byteLength}바이트가 호출 상한 ${allowed}바이트를 초과합니다. 대용량 다운로드는 이 MCP에서 지원하지 않습니다.`,
      );
    }
  },
};
