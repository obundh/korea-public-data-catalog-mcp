import { SourceMcpError } from "../error.js";
import {
  dataGoKrStandardMembersManifest,
  standardMembersRuntimeSeal,
  type StandardDefinitionProjection,
  type StandardMemberFileProjection,
} from "../manifests/data-go-kr-standard-members.js";
import {
  scanSealedJsonl,
  type StreamableJsonlProjectionSeal,
} from "../streaming-jsonl.js";
import type {
  GetDatasetDetailsInput,
  JsonValue,
  SearchDatasetsInput,
  SourceAdapter,
  SourceRuntimeContext,
} from "../types.js";

const RUNTIME_ASSET_URL = new URL(
  "../assets/catalogs/data-go-kr-standard-members.jsonl",
  import.meta.url,
);
const DEFINITION_ID = /^standard-definition:(\d{8})$/u;
const HASH = /^[0-9a-f]{64}$/u;

interface ProjectionTotals {
  definitions: number;
  definitionsWithMembers: number;
  zeroMemberDefinitions: number;
  members: number;
  hiddenFragmentDefinitions: number;
  hiddenFragmentMembers: number;
  maximumMembers: number;
  providers: Set<string>;
  definitionClassifications: Map<string, number>;
  memberClassifications: Map<string, number>;
}

function invalidProjection(message: string): never {
  throw new SourceMcpError(
    "UPSTREAM_RESPONSE_INVALID",
    `The sealed standard-members projection is invalid: ${message}`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

function exactDefinitionUrl(value: unknown, standardId: string): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "www.data.go.kr" &&
      url.port === "" &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === `/data/${standardId}/standard.do` &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

function newTotals(): ProjectionTotals {
  return {
    definitions: 0,
    definitionsWithMembers: 0,
    zeroMemberDefinitions: 0,
    members: 0,
    hiddenFragmentDefinitions: 0,
    hiddenFragmentMembers: 0,
    maximumMembers: 0,
    providers: new Set(),
    definitionClassifications: new Map(),
    memberClassifications: new Map(),
  };
}

function validateMember(
  raw: unknown,
  definition: StandardDefinitionProjection,
  standardId: string,
  seenMemberIds: Set<string>,
  seenDetailIds: Set<string>,
  totals: ProjectionTotals,
): StandardMemberFileProjection {
  if (!isRecord(raw)) invalidProjection("member file is not an object");
  const member = raw as unknown as StandardMemberFileProjection;
  if (
    !nonempty(member.member_id) ||
    !nonempty(member.member_detail_id) ||
    member.member_detail_id.length > 128 ||
    /[\u0000-\u001F\u007F]/u.test(member.member_detail_id) ||
    member.member_id !== `${standardId}:${member.member_detail_id}` ||
    member.parent_definition_id !== definition.definition_id ||
    member.record_type !== "STD_MEMBER" ||
    seenMemberIds.has(member.member_id) ||
    seenDetailIds.has(member.member_detail_id) ||
    !nonempty(member.title) ||
    !nonempty(member.provider_name) ||
    member.landing_url !== definition.landing_url ||
    !exactDefinitionUrl(member.landing_url, standardId) ||
    (member.source_modified_at !== null &&
      (typeof member.source_modified_at !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/u.test(member.source_modified_at))) ||
    typeof member.payload_sha256 !== "string" ||
    !HASH.test(member.payload_sha256) ||
    member.checklist_status !== "UNASSESSED" ||
    member.callable !== false ||
    member.operation_id !== null ||
    member.operation_arguments !== null ||
    member.file_body_embedded !== false ||
    member.file_access_callable !== false ||
    member.navigation_callable !== false
  ) {
    invalidProjection(`member relation failed: ${String(member.member_id)}`);
  }
  seenMemberIds.add(member.member_id);
  seenDetailIds.add(member.member_detail_id);
  totals.members += 1;
  totals.providers.add(member.provider_name);
  totals.memberClassifications.set(
    definition.classification,
    (totals.memberClassifications.get(definition.classification) ?? 0) + 1,
  );
  return member;
}

function validateDefinition(
  raw: unknown,
  line: number,
  previousDefinitionId: string,
  seenDefinitionIds: Set<string>,
  seenMemberIds: Set<string>,
  seenDetailIds: Set<string>,
  totals: ProjectionTotals,
): StandardDefinitionProjection {
  if (!isRecord(raw)) invalidProjection(`line ${line + 1} is not an object`);
  const definition = raw as unknown as StandardDefinitionProjection;
  const match =
    typeof definition.definition_id === "string"
      ? definition.definition_id.match(DEFINITION_ID)
      : null;
  const standardId = match?.[1];
  if (
    !standardId ||
    definition.data_go_kr_standard_id !== standardId ||
    definition.definition_id <= previousDefinitionId ||
    seenDefinitionIds.has(definition.definition_id) ||
    !nonempty(definition.title) ||
    !nonempty(definition.description) ||
    !nonempty(definition.classification) ||
    !exactDefinitionUrl(definition.landing_url, standardId) ||
    !Number.isSafeInteger(definition.reported_member_count) ||
    definition.reported_member_count < 0 ||
    ![
      "DETAIL_HEADING",
      "ENUMERATED_HIDDEN_FRAGMENT",
    ].includes(definition.member_count_source) ||
    typeof definition.zero_member_detail_layout !== "boolean" ||
    definition.zero_member_detail_layout !==
      (definition.member_count_source === "ENUMERATED_HIDDEN_FRAGMENT") ||
    !Array.isArray(definition.member_files) ||
    definition.member_files.length !== definition.reported_member_count ||
    definition.callable !== false ||
    definition.operation_id !== null ||
    definition.operation_arguments !== null ||
    definition.file_bodies_embedded !== false ||
    definition.member_files_callable !== false ||
    definition.navigation_callable !== false
  ) {
    invalidProjection(`definition invariant failed on line ${line + 1}`);
  }
  seenDefinitionIds.add(definition.definition_id);
  totals.definitions += 1;
  totals.definitionClassifications.set(
    definition.classification,
    (totals.definitionClassifications.get(definition.classification) ?? 0) + 1,
  );
  if (definition.member_files.length === 0) {
    totals.zeroMemberDefinitions += 1;
  } else {
    totals.definitionsWithMembers += 1;
  }
  if (definition.member_count_source === "ENUMERATED_HIDDEN_FRAGMENT") {
    totals.hiddenFragmentDefinitions += 1;
    totals.hiddenFragmentMembers += definition.member_files.length;
  }
  totals.maximumMembers = Math.max(
    totals.maximumMembers,
    definition.member_files.length,
  );
  let previousMemberId = "";
  for (const rawMember of definition.member_files) {
    const member = validateMember(
      rawMember,
      definition,
      standardId,
      seenMemberIds,
      seenDetailIds,
      totals,
    );
    if (member.member_id <= previousMemberId) {
      invalidProjection(`${definition.definition_id} members are not sorted`);
    }
    previousMemberId = member.member_id;
  }
  return definition;
}

function sortedCounts(counts: ReadonlyMap<string, number>): Record<string, number> {
  return Object.fromEntries(
    [...counts.entries()].sort(([left], [right]) => left.localeCompare(right)),
  );
}

function finalizeTotals(totals: ProjectionTotals): void {
  const coverage = standardMembersRuntimeSeal.coverage;
  if (
    totals.definitions !== coverage.definition_count ||
    totals.definitionsWithMembers !== coverage.definition_with_members_count ||
    totals.zeroMemberDefinitions !== coverage.zero_member_definition_count ||
    totals.members !== coverage.member_relationship_count ||
    totals.providers.size !== coverage.unique_provider_name_count ||
    totals.hiddenFragmentDefinitions !==
      coverage.hidden_fragment_definition_count ||
    totals.hiddenFragmentMembers !== coverage.hidden_fragment_member_count ||
    totals.maximumMembers !== coverage.maximum_members_per_definition ||
    JSON.stringify(sortedCounts(totals.definitionClassifications)) !==
      JSON.stringify(coverage.definition_classification_counts) ||
    JSON.stringify(sortedCounts(totals.memberClassifications)) !==
      JSON.stringify(coverage.member_classification_counts)
  ) {
    invalidProjection("definition/member/provider totals do not match the seal");
  }
}

export async function scanStandardMembersProjectionAt(
  assetUrl: URL,
  seal: StreamableJsonlProjectionSeal,
  visit: (definition: StandardDefinitionProjection, line: number) => void,
): Promise<void> {
  const totals = newTotals();
  const seenDefinitionIds = new Set<string>();
  const seenMemberIds = new Set<string>();
  const seenDetailIds = new Set<string>();
  let previousDefinitionId = "";
  await scanSealedJsonl<unknown>(
    assetUrl,
    seal,
    (raw, line) => {
      const definition = validateDefinition(
        raw,
        line,
        previousDefinitionId,
        seenDefinitionIds,
        seenMemberIds,
        seenDetailIds,
        totals,
      );
      previousDefinitionId = definition.definition_id;
      visit(definition, line);
    },
  );
  finalizeTotals(totals);
}

export async function scanStandardMembersProjection(
  visit: (definition: StandardDefinitionProjection, line: number) => void,
): Promise<void> {
  await scanStandardMembersProjectionAt(
    RUNTIME_ASSET_URL,
    standardMembersRuntimeSeal.runtime_projection,
    visit,
  );
}

function definitionSearchText(definition: StandardDefinitionProjection): string {
  return normalize(
    [
      definition.definition_id,
      definition.data_go_kr_standard_id,
      definition.title,
      definition.description,
      definition.classification,
      definition.member_count_source,
      ...definition.member_files.flatMap((member) => [
        member.member_id,
        member.member_detail_id,
        member.title,
        member.provider_name,
        member.source_modified_at ?? "",
      ]),
    ].join(" "),
  );
}

function memberSearchText(member: StandardMemberFileProjection): string {
  return normalize(
    [
      member.member_id,
      member.member_detail_id,
      member.title,
      member.provider_name,
      member.source_modified_at ?? "",
    ].join(" "),
  );
}

function publicDefinitionSummary(
  definition: StandardDefinitionProjection,
): Record<string, JsonValue> {
  return {
    dataset_id: definition.definition_id,
    data_go_kr_standard_id: definition.data_go_kr_standard_id,
    kind: "dataset",
    title: definition.title,
    description: definition.description,
    classification: definition.classification,
    landing_url: definition.landing_url,
    member_file_count: definition.member_files.length,
    reported_member_count: definition.reported_member_count,
    member_count_source: definition.member_count_source,
    zero_member_detail_layout: definition.zero_member_detail_layout,
    catalog_metadata_embedded: true,
    file_bodies_embedded: false,
    member_files_callable: false,
    navigation_callable: false,
    operation_ids: [],
  };
}

function publicMemberFile(
  member: StandardMemberFileProjection,
): Record<string, JsonValue> {
  return {
    member_id: member.member_id,
    member_detail_id: member.member_detail_id,
    parent_definition_id: member.parent_definition_id,
    record_type: member.record_type,
    title: member.title,
    provider_name: member.provider_name,
    landing_url: member.landing_url,
    source_modified_at: member.source_modified_at,
    payload_sha256: member.payload_sha256,
    checklist_status: member.checklist_status,
    callable: false,
    operation_id: null,
    operation_arguments: null,
    file_body_embedded: false,
    file_access_callable: false,
    navigation_callable: false,
  };
}

function coverageScope(): Record<string, JsonValue> {
  const coverage = standardMembersRuntimeSeal.coverage;
  return {
    catalog_enumeration_status: coverage.catalog_enumeration_status,
    runtime_status: coverage.runtime_status,
    definition_count: coverage.definition_count,
    definition_with_members_count: coverage.definition_with_members_count,
    zero_member_definition_count: coverage.zero_member_definition_count,
    member_relationship_count: coverage.member_relationship_count,
    unique_provider_name_count: coverage.unique_provider_name_count,
    official_reported_global_member_count:
      coverage.official_reported_global_member_count,
    exhaustively_enumerated_member_count:
      coverage.exhaustively_enumerated_member_count,
    accepted_global_counter_delta: coverage.accepted_global_counter_delta,
    reconciliation_status: coverage.reconciliation_status,
    reconciliation_consecutive_runs:
      coverage.reconciliation_consecutive_runs,
    executable_remote_operation_count:
      coverage.executable_remote_operation_count,
    callable_member_file_count: coverage.callable_member_file_count,
    nationwide_public_data_coverage:
      coverage.nationwide_public_data_coverage,
    standard_definition_member_list_scope_only:
      coverage.standard_definition_member_list_scope_only,
    files_or_navigation_callable: coverage.files_or_navigation_callable,
    scope_statement: coverage.scope_statement,
  };
}

function runtimePolicy(): Record<string, JsonValue> {
  const policy = standardMembersRuntimeSeal.runtime_policy;
  return {
    catalog_only: policy.catalog_only,
    operations: [],
    credentials: [],
    all_definitions_callable: policy.all_definitions_callable,
    all_member_files_callable: policy.all_member_files_callable,
    file_body_access_supported: policy.file_body_access_supported,
    navigation_supported: policy.navigation_supported,
    network_used_for_local_catalog_tools:
      policy.network_used_for_local_catalog_tools,
    unknown_operation_rejected_before_network:
      policy.unknown_operation_rejected_before_network,
  };
}

function asJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

export const dataGoKrStandardMembersAdapter: SourceAdapter = {
  manifest: dataGoKrStandardMembersManifest,

  async searchDatasets(
    input: SearchDatasetsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    const query = normalize(input.query ?? "");
    let matchedTotal = 0;
    const items: Record<string, JsonValue>[] = [];
    await scanStandardMembersProjection((definition) => {
      if (
        query !== "" &&
        !definitionSearchText(definition).includes(query)
      ) {
        return;
      }
      if (matchedTotal >= input.cursor && items.length < input.limit) {
        items.push(publicDefinitionSummary(definition));
      }
      matchedTotal += 1;
    });
    const nextCursor = input.cursor + items.length;
    return asJsonValue({
      source_id: dataGoKrStandardMembersManifest.sourceId,
      contract_version: standardMembersRuntimeSeal.contract_version,
      runtime_projection_sha256:
        standardMembersRuntimeSeal.runtime_projection.sha256,
      source_run_id: standardMembersRuntimeSeal.provenance.run_id,
      preceding_identical_run_id:
        standardMembersRuntimeSeal.provenance.preceding_identical_run_id,
      coverage_scope: coverageScope(),
      runtime_policy: runtimePolicy(),
      query: input.query ?? null,
      cursor: input.cursor,
      limit: input.limit,
      include_packages_requested: input.includePackages,
      packages_supported: false,
      matched_total: matchedTotal,
      next_cursor: nextCursor < matchedTotal ? nextCursor : null,
      items,
    });
  },

  async getDatasetDetails(
    input: GetDatasetDetailsInput,
    _context: SourceRuntimeContext,
  ): Promise<JsonValue> {
    if (input.kind !== "dataset") {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "Standard-members exposes standard definitions only; use kind=dataset.",
      );
    }
    if (!DEFINITION_ID.test(input.datasetId)) {
      throw new SourceMcpError(
        "INVALID_ARGUMENT",
        "dataset_id must be an exact standard-definition identifier returned by search_datasets.",
      );
    }
    let selected: StandardDefinitionProjection | null = null;
    await scanStandardMembersProjection((definition) => {
      if (definition.definition_id === input.datasetId) selected = definition;
    });
    if (selected === null) {
      throw new SourceMcpError(
        "DATASET_NOT_FOUND",
        `The sealed standard-members catalog does not contain dataset_id '${input.datasetId}'.`,
      );
    }
    const definition: StandardDefinitionProjection = selected;
    const memberQuery = normalize(input.fileQuery ?? "");
    const matchedMembers = definition.member_files.filter(
      (member) =>
        memberQuery === "" || memberSearchText(member).includes(memberQuery),
    );
    const page = matchedMembers.slice(
      input.cursor,
      input.cursor + input.limit,
    );
    const nextCursor = input.cursor + page.length;
    return asJsonValue({
      source_id: dataGoKrStandardMembersManifest.sourceId,
      contract_version: standardMembersRuntimeSeal.contract_version,
      runtime_projection_sha256:
        standardMembersRuntimeSeal.runtime_projection.sha256,
      source_run_id: standardMembersRuntimeSeal.provenance.run_id,
      definition: {
        ...publicDefinitionSummary(definition),
        callable: false,
        operation_id: null,
        operation_arguments: null,
      },
      member_file_total: definition.member_files.length,
      member_file_query: input.fileQuery ?? null,
      matched_member_file_total: matchedMembers.length,
      member_file_cursor: input.cursor,
      member_file_limit: input.limit,
      next_member_file_cursor:
        nextCursor < matchedMembers.length ? nextCursor : null,
      member_files: page.map(publicMemberFile),
      operations: [],
      credentials: [],
      coverage_scope: coverageScope(),
      runtime_policy: runtimePolicy(),
      caveat:
        "This response contains standard-definition and per-provider file landing metadata only. It does not fetch file bodies, download resources, call APIs, or navigate upstream pages.",
    });
  },
};
