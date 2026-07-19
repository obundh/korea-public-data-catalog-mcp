import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

const DEFAULT_INPUT_PATH = resolve(
  repositoryRoot,
  "inventory/exports/localdata-access-units.json",
);
const DEFAULT_OUTPUT_PATH = resolve(
  repositoryRoot,
  "src/source-mcp/generated/localdata-contracts.json",
);
const OFFICIAL_ORIGIN = "https://www.data.go.kr";
const OFFICIAL_NOTICE_URL =
  "https://www.data.go.kr/bbs/ntc/selectNotice.do?originId=NOTICE_0000000004824";
const EXPECTED_LOGICAL_DATASETS = 209;
const EXPECTED_ACCESS_UNITS = 418;
const EXPECTED_UNIVERSE_COUNTS = { PERMIT: 195, CONVENIENCE: 14 } as const;

type AccessType = "API" | "FILE";
type UniverseKind = "PERMIT" | "CONVENIENCE";

interface ExportAccessUnit {
  universe_sequence: number;
  universe_kind: UniverseKind;
  universe_label: string;
  group_name: string;
  logical_service_name: string;
  access_type: AccessType;
  public_data_id: string;
  title: string;
  landing_url: string;
  source_modified_at: string;
  access_views: string[];
  format: string;
  api_type: string | null;
  reported_file_rows: number | null;
  mcp_checklist_status: string;
}

interface LocaldataExport {
  schema_version: string;
  source_id: string;
  enumeration_status: string;
  content_capture_status: string;
  logical_dataset_count: number;
  access_unit_count: number;
  items: ExportAccessUnit[];
}

export interface GeneratedLocaldataAccessUnit {
  dataset_id: string;
  access_type: AccessType;
  public_data_id: string;
  title: string;
  landing_url: string;
  source_modified_at: string;
  access_views: string[];
  format: string;
  api_type: string | null;
  reported_file_rows: number | null;
  mcp_checklist_status: string;
}

export interface GeneratedLocaldataDataset {
  dataset_id: string;
  universe_sequence: number;
  universe_kind: UniverseKind;
  universe_label: string;
  group_name: string;
  logical_service_name: string;
  access_units: GeneratedLocaldataAccessUnit[];
}

export interface GeneratedLocaldataBundle {
  contract_version: "localdata-source-contracts-v1";
  official_source_id: "localdata";
  official_notice_url: string;
  source_export_schema_version: "localdata-access-units-v1";
  source_export_sha256: string;
  enumeration_status: "COMPLETE";
  content_capture_status: "PARTIAL_NOT_DOWNLOADED";
  logical_dataset_count: 209;
  access_unit_count: 418;
  access_type_counts: { API: 209; FILE: 209 };
  universe_kind_counts: { PERMIT: 195; CONVENIENCE: 14 };
  generated_payload_sha256: string;
  logical_datasets: GeneratedLocaldataDataset[];
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${context} must be a nonempty string`);
  }
  if (value !== value.normalize("NFC")) {
    throw new Error(`${context} must be NFC-normalized`);
  }
  return value;
}

function requiredInteger(
  value: unknown,
  context: string,
  minimum = 0,
): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new Error(`${context} must be a safe integer >= ${minimum}`);
  }
  return value as number;
}

function requiredDate(value: unknown, context: string): string {
  const text = requiredString(value, context);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match?.[1] || !match[2] || !match[3]) {
    throw new Error(`${context} must be YYYY-MM-DD`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`${context} is not a real calendar date`);
  }
  return text;
}

function stringArray(value: unknown, context: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${context} must be a nonempty string array`);
  }
  const values = value.map((item, index) =>
    requiredString(item, `${context}[${index}]`),
  );
  if (new Set(values).size !== values.length) {
    throw new Error(`${context} contains duplicate values`);
  }
  return values;
}

function accessType(value: unknown, context: string): AccessType {
  if (value !== "API" && value !== "FILE") {
    throw new Error(`${context} must be API or FILE`);
  }
  return value;
}

function universeKind(value: unknown, context: string): UniverseKind {
  if (value !== "PERMIT" && value !== "CONVENIENCE") {
    throw new Error(`${context} must be PERMIT or CONVENIENCE`);
  }
  return value;
}

function parseAccessUnit(value: unknown, index: number): ExportAccessUnit {
  const context = `items[${index}]`;
  if (!isRecord(value)) throw new Error(`${context} must be an object`);
  const type = accessType(value.access_type, `${context}.access_type`);
  const publicDataId = requiredString(
    value.public_data_id,
    `${context}.public_data_id`,
  );
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(publicDataId)) {
    throw new Error(`${context}.public_data_id is not safely representable`);
  }
  const landingUrl = new URL(
    requiredString(value.landing_url, `${context}.landing_url`),
  );
  const expectedSuffix = type === "API" ? "openapi.do" : "fileData.do";
  if (
    landingUrl.origin !== OFFICIAL_ORIGIN ||
    landingUrl.pathname !== `/data/${publicDataId}/${expectedSuffix}` ||
    landingUrl.username !== "" ||
    landingUrl.password !== "" ||
    landingUrl.port !== "" ||
    landingUrl.search !== "" ||
    landingUrl.hash !== ""
  ) {
    throw new Error(`${context}.landing_url is outside the exact official path`);
  }
  const apiType = value.api_type;
  const rows = value.reported_file_rows;
  if (type === "API") {
    if (apiType !== "REST" || rows !== null) {
      throw new Error(`${context} API metadata contract changed`);
    }
  } else if (
    apiType !== null ||
    !Number.isSafeInteger(rows) ||
    (rows as number) < 0
  ) {
    throw new Error(`${context} FILE metadata contract changed`);
  }
  return {
    universe_sequence: requiredInteger(
      value.universe_sequence,
      `${context}.universe_sequence`,
      1,
    ),
    universe_kind: universeKind(
      value.universe_kind,
      `${context}.universe_kind`,
    ),
    universe_label: requiredString(
      value.universe_label,
      `${context}.universe_label`,
    ),
    group_name: requiredString(value.group_name, `${context}.group_name`),
    logical_service_name: requiredString(
      value.logical_service_name,
      `${context}.logical_service_name`,
    ),
    access_type: type,
    public_data_id: publicDataId,
    title: requiredString(value.title, `${context}.title`),
    landing_url: landingUrl.toString(),
    source_modified_at: requiredDate(
      value.source_modified_at,
      `${context}.source_modified_at`,
    ),
    access_views: stringArray(value.access_views, `${context}.access_views`),
    format: requiredString(value.format, `${context}.format`),
    api_type: apiType as string | null,
    reported_file_rows: rows as number | null,
    mcp_checklist_status: requiredString(
      value.mcp_checklist_status,
      `${context}.mcp_checklist_status`,
    ),
  };
}

function parseExport(value: unknown): LocaldataExport {
  if (!isRecord(value)) throw new Error("LOCALDATA export must be an object");
  if (
    value.schema_version !== "localdata-access-units-v1" ||
    value.source_id !== "localdata" ||
    value.enumeration_status !== "COMPLETE" ||
    value.content_capture_status !== "PARTIAL_NOT_DOWNLOADED" ||
    value.logical_dataset_count !== EXPECTED_LOGICAL_DATASETS ||
    value.access_unit_count !== EXPECTED_ACCESS_UNITS ||
    !Array.isArray(value.items) ||
    value.items.length !== EXPECTED_ACCESS_UNITS
  ) {
    throw new Error(
      "LOCALDATA export header/count invariant changed; re-audit the official successor manifest before regenerating",
    );
  }
  return {
    schema_version: value.schema_version,
    source_id: value.source_id,
    enumeration_status: value.enumeration_status,
    content_capture_status: value.content_capture_status,
    logical_dataset_count: value.logical_dataset_count,
    access_unit_count: value.access_unit_count,
    items: value.items.map(parseAccessUnit),
  } as LocaldataExport;
}

function generatedAccessUnit(
  unit: ExportAccessUnit,
): GeneratedLocaldataAccessUnit {
  return {
    dataset_id: `${unit.access_type}:${unit.public_data_id}`,
    access_type: unit.access_type,
    public_data_id: unit.public_data_id,
    title: unit.title,
    landing_url: unit.landing_url,
    source_modified_at: unit.source_modified_at,
    access_views: unit.access_views,
    format: unit.format,
    api_type: unit.api_type,
    reported_file_rows: unit.reported_file_rows,
    mcp_checklist_status: unit.mcp_checklist_status,
  };
}

export function buildLocaldataSourceContracts(
  rawExport: unknown,
  sourceExportSha256: string,
): GeneratedLocaldataBundle {
  if (!/^[0-9a-f]{64}$/.test(sourceExportSha256)) {
    throw new Error("sourceExportSha256 must be a lowercase SHA-256 digest");
  }
  const source = parseExport(rawExport);
  const bySequence = new Map<number, ExportAccessUnit[]>();
  const accessIds = new Set<string>();
  for (const unit of source.items) {
    if (unit.universe_sequence > EXPECTED_LOGICAL_DATASETS) {
      throw new Error(`sequence ${unit.universe_sequence} is outside 1..209`);
    }
    const accessId = `${unit.access_type}:${unit.public_data_id}`;
    if (accessIds.has(accessId)) {
      throw new Error(`duplicate LOCALDATA access unit ${accessId}`);
    }
    accessIds.add(accessId);
    const values = bySequence.get(unit.universe_sequence) ?? [];
    values.push(unit);
    bySequence.set(unit.universe_sequence, values);
  }
  if (
    bySequence.size !== EXPECTED_LOGICAL_DATASETS ||
    accessIds.size !== EXPECTED_ACCESS_UNITS
  ) {
    throw new Error(
      `LOCALDATA logical/access unique counts mismatch: ${bySequence.size}/${accessIds.size}`,
    );
  }

  const logicalNames = new Set<string>();
  const universeCounts = { PERMIT: 0, CONVENIENCE: 0 };
  const logicalDatasets: GeneratedLocaldataDataset[] = [];
  for (let sequence = 1; sequence <= EXPECTED_LOGICAL_DATASETS; sequence += 1) {
    const pair = bySequence.get(sequence);
    if (!pair || pair.length !== 2) {
      throw new Error(`LOCALDATA sequence ${sequence} must have exactly two access units`);
    }
    const byType = new Map(pair.map((unit) => [unit.access_type, unit]));
    const api = byType.get("API");
    const file = byType.get("FILE");
    if (!api || !file || byType.size !== 2) {
      throw new Error(`LOCALDATA sequence ${sequence} must contain one API and one FILE`);
    }
    const sharedKeys = [
      "universe_sequence",
      "universe_kind",
      "universe_label",
      "group_name",
      "logical_service_name",
    ] as const;
    for (const key of sharedKeys) {
      if (api[key] !== file[key]) {
        throw new Error(`LOCALDATA sequence ${sequence} pair mismatch on ${key}`);
      }
    }
    if (logicalNames.has(api.logical_service_name)) {
      throw new Error(`duplicate LOCALDATA logical name ${api.logical_service_name}`);
    }
    logicalNames.add(api.logical_service_name);
    universeCounts[api.universe_kind] += 1;
    logicalDatasets.push({
      dataset_id: `LOGICAL:${String(sequence).padStart(4, "0")}`,
      universe_sequence: sequence,
      universe_kind: api.universe_kind,
      universe_label: api.universe_label,
      group_name: api.group_name,
      logical_service_name: api.logical_service_name,
      access_units: [generatedAccessUnit(api), generatedAccessUnit(file)],
    });
  }
  if (
    universeCounts.PERMIT !== EXPECTED_UNIVERSE_COUNTS.PERMIT ||
    universeCounts.CONVENIENCE !== EXPECTED_UNIVERSE_COUNTS.CONVENIENCE
  ) {
    throw new Error(
      `LOCALDATA universe counts changed: ${universeCounts.PERMIT}/${universeCounts.CONVENIENCE}`,
    );
  }

  const payload = {
    contract_version: "localdata-source-contracts-v1" as const,
    official_source_id: "localdata" as const,
    official_notice_url: OFFICIAL_NOTICE_URL,
    source_export_schema_version: "localdata-access-units-v1" as const,
    source_export_sha256: sourceExportSha256,
    enumeration_status: "COMPLETE" as const,
    content_capture_status: "PARTIAL_NOT_DOWNLOADED" as const,
    logical_dataset_count: EXPECTED_LOGICAL_DATASETS as 209,
    access_unit_count: EXPECTED_ACCESS_UNITS as 418,
    access_type_counts: { API: 209 as const, FILE: 209 as const },
    universe_kind_counts: {
      PERMIT: 195 as const,
      CONVENIENCE: 14 as const,
    },
    logical_datasets: logicalDatasets,
  };
  return {
    ...payload,
    generated_payload_sha256: sha256(JSON.stringify(payload)),
  };
}

export function generateLocaldataSourceContracts(options: {
  inputPath?: string;
  outputPath?: string;
} = {}): {
  output_path: string;
  source_export_sha256: string;
  generated_payload_sha256: string;
  logical_dataset_count: number;
  access_unit_count: number;
} {
  const inputPath = resolve(options.inputPath ?? DEFAULT_INPUT_PATH);
  const outputPath = resolve(options.outputPath ?? DEFAULT_OUTPUT_PATH);
  const sourceBytes = readFileSync(inputPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceBytes.toString("utf8"));
  } catch (error) {
    throw new Error("LOCALDATA source export is not valid UTF-8 JSON", {
      cause: error,
    });
  }
  const bundle = buildLocaldataSourceContracts(parsed, sha256(sourceBytes));
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  return {
    output_path: outputPath,
    source_export_sha256: bundle.source_export_sha256,
    generated_payload_sha256: bundle.generated_payload_sha256,
    logical_dataset_count: bundle.logical_dataset_count,
    access_unit_count: bundle.access_unit_count,
  };
}

function main(): void {
  const result = generateLocaldataSourceContracts({
    inputPath: process.env.LOCALDATA_SOURCE_EXPORT_INPUT?.trim() || undefined,
    outputPath: process.env.LOCALDATA_SOURCE_CONTRACT_OUTPUT?.trim() || undefined,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main();
}
