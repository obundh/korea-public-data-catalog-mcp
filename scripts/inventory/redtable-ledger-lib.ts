import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type {
  RedtableCollectionCapture,
  RedtableOperation,
  RedtablePortalBundle,
  RedtableRunReport,
  RedtableSourceCapture,
} from "./redtable-collector-lib.js";
import {
  REDTABLE_EXPECTED_TOTAL_OPERATIONS,
  REDTABLE_PORTAL_CONTRACTS,
  type RedtablePortalContract,
  type RedtableSourceId,
} from "./redtable-static-contracts.js";

export const REDTABLE_LEDGER_COLLECTOR_VERSION =
  "redtable-static-metadata-ledger-v2" as const;
export const REDTABLE_LEDGER_PARSER_VERSION =
  "redtable-dataset-operation-observation-v2" as const;
export const REDTABLE_OPERATION_RECORD_TYPE =
  "REDTABLE_API_OPERATION" as const;
export const REDTABLE_DATASET_RECORD_TYPE =
  "REDTABLE_API_DATASET" as const;
export const REDTABLE_EXPECTED_TOTAL_DATASETS = 8 as const;
export const REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS =
  (REDTABLE_EXPECTED_TOTAL_OPERATIONS + REDTABLE_EXPECTED_TOTAL_DATASETS) as 121;
export const REDTABLE_COUNT_METRIC =
  "landing_operation_count_vs_observed_operations" as const;

type RedtableLedgerRecordType =
  | typeof REDTABLE_OPERATION_RECORD_TYPE
  | typeof REDTABLE_DATASET_RECORD_TYPE;
type RedtableLedgerCountScope =
  | "OFFICIAL_OPERATION"
  | "SUPPORTING_DATASET";

export type RedtableLedgerRunStatus = "COMPLETE" | "PARTIAL" | "FAILED";
export type RedtableUnpublishableDisposition =
  | "CONTRACT_DRIFT_FAILED_CLOSED"
  | "OPERATIONAL_PARTIAL";

export interface RedtableLedgerArtifactPlan {
  kind: "LANDING_HTML" | "DOCUMENTATION_PDF";
  artifact_id: string;
  occurrence_id: string;
  source_id: RedtableSourceId;
  run_id: string;
  official_url: string;
  local_path: string;
  fetched_at: string;
  mime_type: string;
  byte_length: number;
  sha256: string;
  row_count: number;
}

export interface RedtableLedgerObservationPlan {
  observation_id: string;
  source_id: RedtableSourceId;
  external_id: string;
  record_type: RedtableLedgerRecordType;
  count_scope: RedtableLedgerCountScope;
  title: string;
  description: string;
  classification:
    | "TOURISM_OPEN_API_OPERATION"
    | "TOURISM_OPEN_API_DATASET";
  provider_code: "";
  provider_name: string;
  landing_url: string;
  source_modified_at: null;
  payload_json: string;
  payload_sha256: string;
  checklist_status: "BLOCKED_AUTH";
  checklist_evidence_json: string;
}

export interface RedtableLedgerRunPlan {
  run_id: string;
  epoch_id: string;
  source_id: RedtableSourceId;
  status: RedtableLedgerRunStatus;
  started_at: string;
  finished_at: string;
  expected_operation_count: number;
  validated_operation_count: number;
  artifact_sha256: string | null;
  notes_json: string;
  artifacts: RedtableLedgerArtifactPlan[];
  observations: RedtableLedgerObservationPlan[];
}

export interface RedtableLedgerBatchPlan {
  plan_version: "redtable-ledger-batch-plan-v2";
  epoch_id: string;
  run_group_id: string;
  all_sources_complete: boolean;
  unpublishable_disposition: RedtableUnpublishableDisposition;
  expected_source_count: 8;
  expected_operation_count: typeof REDTABLE_EXPECTED_TOTAL_OPERATIONS;
  runs: RedtableLedgerRunPlan[];
  plan_sha256: string;
}

export interface RedtableLedgerPersistedRun {
  run_id: string;
  source_id: RedtableSourceId;
  status: RedtableLedgerRunStatus;
  new_count: number;
  changed_count: number;
  missing_count: number;
  artifact_count: number;
  observation_count: number;
  official_operation_observation_count: number;
  supporting_dataset_observation_count: number;
  supporting_dataset_new_count: number;
  supporting_dataset_changed_count: number;
  supporting_dataset_missing_count: number;
}

export interface RedtableLedgerPersistResult {
  plan_sha256: string;
  all_sources_complete: boolean;
  runs: RedtableLedgerPersistedRun[];
}

export interface RedtableLedgerPlanInput {
  capture: RedtableCollectionCapture;
  epoch_id: string;
  run_group_id: string;
  fetched_at?: string;
  contracts?: readonly RedtablePortalContract[];
  unpublishable_disposition?: RedtableUnpublishableDisposition;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function canonicalRedtableLedgerJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item === null || typeof item !== "object") return item;
    const record = item as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort(compareStrings)
        .map((key) => [key, normalize(record[key])]),
    );
  };
  return JSON.stringify(normalize(value));
}

export function sha256RedtableLedger(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function requiredSafeId(value: string, name: string, maximum = 160): string {
  if (
    value.length < 1 ||
    value.length > maximum ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)
  ) {
    throw new Error(`${name} is not a safe stable identifier`);
  }
  return value;
}

function requiredIsoDate(value: string, name: string): string {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString() !== value) {
    throw new Error(`${name} must be a canonical ISO timestamp`);
  }
  return value;
}

function contractMap(
  contracts: readonly RedtablePortalContract[],
): Map<RedtableSourceId, RedtablePortalContract> {
  if (contracts.length !== 8) {
    throw new Error(`Redtable ledger requires 8 source contracts, got ${contracts.length}`);
  }
  const map = new Map(
    contracts.map((contract) => [contract.source_id, contract] as const),
  );
  if (map.size !== 8) throw new Error("Redtable ledger source contracts are duplicated");
  const total = contracts.reduce(
    (sum, contract) => sum + contract.expected_operation_count,
    0,
  );
  if (total !== REDTABLE_EXPECTED_TOTAL_OPERATIONS) {
    throw new Error(`Redtable ledger contract total changed from 113 to ${total}`);
  }
  return map;
}

function assertReportUniverse(
  report: RedtableRunReport,
  contracts: readonly RedtablePortalContract[],
): void {
  if (
    report.expected_source_count !== 8 ||
    report.expected_operation_count !== REDTABLE_EXPECTED_TOTAL_OPERATIONS ||
    report.source_audits.length !== 8
  ) {
    throw new Error("Redtable report universe is not exactly 8 sources / 113 operations");
  }
  const expectedIds = contracts.map((contract) => contract.source_id).sort(compareStrings);
  const auditedIds = report.source_audits
    .map((audit) => audit.source_id)
    .sort(compareStrings);
  if (canonicalRedtableLedgerJson(expectedIds) !== canonicalRedtableLedgerJson(auditedIds)) {
    throw new Error("Redtable report source IDs do not match the frozen contracts");
  }
  const complete = report.status === "COMPLETE" && report.publishable;
  if (
    complete &&
    (report.portals.length !== 8 ||
      report.operations.length !== REDTABLE_EXPECTED_TOTAL_OPERATIONS ||
      report.validated_operation_count !== REDTABLE_EXPECTED_TOTAL_OPERATIONS ||
      report.unique_operation_count !== REDTABLE_EXPECTED_TOTAL_OPERATIONS ||
      report.failures.length !== 0)
  ) {
    throw new Error("publishable Redtable report failed its 8/113 terminal invariants");
  }
  if (
    !complete &&
    (report.publishable || report.portals.length !== 0 || report.operations.length !== 0)
  ) {
    throw new Error("unpublishable Redtable report exposed canonical records");
  }
}

function validateCapturedArtifact(
  sourceId: RedtableSourceId,
  contract: RedtablePortalContract,
  capture: RedtableSourceCapture,
  complete: boolean,
): void {
  const pairs = [
    [capture.landing, "LANDING_HTML", contract.landing_url],
    [capture.documentation, "DOCUMENTATION_PDF", contract.documentation_url],
  ] as const;
  for (const [artifact, kind, officialUrl] of pairs) {
    if (
      artifact.kind !== kind ||
      artifact.requested_url !== officialUrl ||
      artifact.final_url !== officialUrl ||
      artifact.sha256 !== sha256RedtableLedger(artifact.body) ||
      artifact.body.byteLength < 1
    ) {
      throw new Error(`${sourceId} ${kind} capture provenance is invalid`);
    }
  }
  if (
    complete &&
    capture.documentation.sha256 !== contract.documentation_sha256
  ) {
    throw new Error(`${sourceId} publishable PDF hash differs from its contract`);
  }
}

function sourceArtifactAggregate(
  artifacts: readonly RedtableLedgerArtifactPlan[],
): string | null {
  if (artifacts.length === 0) return null;
  return sha256RedtableLedger(
    canonicalRedtableLedgerJson(
      artifacts
        .map((artifact) => ({
          kind: artifact.kind,
          official_url: artifact.official_url,
          sha256: artifact.sha256,
        }))
        .sort((left, right) => compareStrings(left.kind, right.kind)),
    ),
  );
}

function artifactPlans(
  contract: RedtablePortalContract,
  capture: RedtableSourceCapture | undefined,
  runId: string,
  runGroupId: string,
  fetchedAt: string,
): RedtableLedgerArtifactPlan[] {
  if (capture === undefined) return [];
  const artifacts = [capture.landing, capture.documentation];
  return artifacts.map((artifact) => {
    const filename =
      artifact.kind === "LANDING_HTML" ? "landing.html" : "definition.pdf";
    const localPath =
      `inventory/raw/redtable/${runGroupId}/${contract.source_id}/${filename}`;
    return {
      kind: artifact.kind,
      artifact_id: sha256RedtableLedger(
        `${contract.source_id}\0${artifact.sha256}`,
      ),
      occurrence_id: sha256RedtableLedger(
        `${runId}\0${artifact.requested_url}\0${localPath}\0${artifact.sha256}`,
      ),
      source_id: contract.source_id,
      run_id: runId,
      official_url: artifact.requested_url,
      local_path: localPath,
      fetched_at: fetchedAt,
      mime_type: artifact.content_type,
      byte_length: artifact.body.byteLength,
      sha256: artifact.sha256,
      row_count: contract.expected_operation_count,
    };
  });
}

function anomalyForOperation(
  portal: RedtablePortalBundle,
  operation: RedtableOperation,
): RedtablePortalBundle["documentation_anomalies"] {
  return portal.documentation_anomalies.filter((anomaly) =>
    anomaly.affected_operation_ids.includes(operation.operation_id),
  );
}

function observationId(
  sourceId: RedtableSourceId,
  recordType: RedtableLedgerRecordType,
  externalId: string,
): string {
  return sha256RedtableLedger(`${sourceId}\0${recordType}\0${externalId}`);
}

function datasetExternalId(portal: RedtablePortalBundle): string {
  return `dataset:${portal.alias_evidence.public_data_id}`;
}

function datasetObservationPlan(
  portal: RedtablePortalBundle,
): RedtableLedgerObservationPlan {
  const externalId = datasetExternalId(portal);
  const datasetObservationId = observationId(
    portal.source_id,
    REDTABLE_DATASET_RECORD_TYPE,
    externalId,
  );
  const operationRelationships = portal.operations.map((operation) => {
    const childExternalId = `GET:${operation.path}`;
    return {
      relationship: "HAS_OPERATION",
      child_record_type: REDTABLE_OPERATION_RECORD_TYPE,
      child_external_id: childExternalId,
      child_observation_id: observationId(
        portal.source_id,
        REDTABLE_OPERATION_RECORD_TYPE,
        childExternalId,
      ),
      operation_id: operation.operation_id,
      evidence: {
        landing_url: portal.landing_url,
        documentation_url: portal.documentation_url,
        documentation_sha256: portal.artifacts.documentation_sha256,
      },
    };
  });
  const payload = {
    schema_version: "redtable-api-dataset-observation-v1",
    record_role: "DATASET",
    hierarchy_level: "DATASET",
    count_scope: "SUPPORTING_DATASET",
    non_data: false,
    source_id: portal.source_id,
    provider: portal.provider,
    service_title: portal.service_title,
    service_description: portal.service_description,
    landing_url: portal.landing_url,
    documentation_url: portal.documentation_url,
    documentation_sha256: portal.artifacts.documentation_sha256,
    expected_operation_count: portal.operation_count,
    operation_count: portal.operation_count,
    authentication: portal.authentication,
    license: portal.license,
    blocker_reasons: portal.blocker_reasons,
    alias_evidence: portal.alias_evidence,
    operation_relationships: operationRelationships,
    join_key_candidates: portal.join_key_candidates,
    documentation_anomalies: portal.documentation_anomalies,
  };
  const payloadJson = canonicalRedtableLedgerJson(payload);
  const evidenceJson = canonicalRedtableLedgerJson([
    {
      kind: "REDTABLE_STATIC_DATASET_CONTRACT",
      source_id: portal.source_id,
      landing_url: portal.landing_url,
      documentation_url: portal.documentation_url,
      documentation_sha256: portal.artifacts.documentation_sha256,
      data_go_alias: portal.alias_evidence,
      operation_count: portal.operation_count,
      runtime_token_policy: portal.authentication.runtime_policy,
      blocker_reasons: portal.blocker_reasons,
      no_data_value_api_called: true,
    },
  ]);
  return {
    observation_id: datasetObservationId,
    source_id: portal.source_id,
    external_id: externalId,
    record_type: REDTABLE_DATASET_RECORD_TYPE,
    count_scope: "SUPPORTING_DATASET",
    title: portal.service_title,
    description: portal.service_description,
    classification: "TOURISM_OPEN_API_DATASET",
    provider_code: "",
    provider_name: portal.provider,
    landing_url: portal.landing_url,
    source_modified_at: null,
    payload_json: payloadJson,
    payload_sha256: sha256RedtableLedger(payloadJson),
    checklist_status: "BLOCKED_AUTH",
    checklist_evidence_json: evidenceJson,
  };
}

function observationPlan(
  portal: RedtablePortalBundle,
  operation: RedtableOperation,
): RedtableLedgerObservationPlan {
  const externalId = `GET:${operation.path}`;
  const parentExternalId = datasetExternalId(portal);
  const parentObservationId = observationId(
    portal.source_id,
    REDTABLE_DATASET_RECORD_TYPE,
    parentExternalId,
  );
  const payload = {
    schema_version: "redtable-api-operation-observation-v2",
    record_role: "DATA_OPERATION",
    hierarchy_level: "OPENAPI_OPERATION",
    count_scope: "OFFICIAL_OPERATION",
    non_data: false,
    source_id: portal.source_id,
    provider: portal.provider,
    service_title: portal.service_title,
    service_description: portal.service_description,
    landing_url: portal.landing_url,
    documentation_url: portal.documentation_url,
    documentation_sha256: portal.artifacts.documentation_sha256,
    operation: {
      operation_id: operation.operation_id,
      official_operation_id: operation.official_operation_id,
      ordinal: operation.ordinal,
      title: operation.title,
      description: operation.description,
      method: operation.method,
      path: operation.path,
      format: operation.format,
      callable: operation.callable,
      documentation_operation_number:
        operation.documentation_operation_number,
      documentation_callback_url: operation.documentation_callback_url,
      documentation_callback_matches_catalog:
        operation.documentation_callback_matches_catalog,
      request_fields: operation.request_fields,
      response_fields: operation.response_fields,
    },
    authentication: portal.authentication,
    license: portal.license,
    blocker_reasons: portal.blocker_reasons,
    alias_evidence: portal.alias_evidence,
    parent_dataset_record_type: REDTABLE_DATASET_RECORD_TYPE,
    parent_dataset_external_id: parentExternalId,
    parent_dataset_observation_id: parentObservationId,
    relationship_to_parent: "OPERATION_OF_DATASET",
    relationship_evidence: {
      landing_url: portal.landing_url,
      documentation_url: portal.documentation_url,
      documentation_sha256: portal.artifacts.documentation_sha256,
      operation_id: operation.operation_id,
    },
    join_key_candidates: portal.join_key_candidates.filter((candidate) =>
      candidate.operation_ids.includes(operation.operation_id),
    ),
    documentation_anomalies: anomalyForOperation(portal, operation),
  };
  const payloadJson = canonicalRedtableLedgerJson(payload);
  const evidenceJson = canonicalRedtableLedgerJson([
    {
      kind: "REDTABLE_STATIC_DEFINITION_CONTRACT",
      source_id: portal.source_id,
      landing_url: portal.landing_url,
      documentation_url: portal.documentation_url,
      documentation_sha256: portal.artifacts.documentation_sha256,
      operation_id: operation.operation_id,
      runtime_token_policy: portal.authentication.runtime_policy,
      blocker_reasons: operation.blocker_reasons,
      no_data_value_api_called: true,
    },
  ]);
  return {
    observation_id: observationId(
      portal.source_id,
      REDTABLE_OPERATION_RECORD_TYPE,
      externalId,
    ),
    source_id: portal.source_id,
    external_id: externalId,
    record_type: REDTABLE_OPERATION_RECORD_TYPE,
    count_scope: "OFFICIAL_OPERATION",
    title: operation.title,
    description: operation.description,
    classification: "TOURISM_OPEN_API_OPERATION",
    provider_code: "",
    provider_name: portal.provider,
    landing_url: new URL(operation.path, portal.landing_url).toString(),
    source_modified_at: null,
    payload_json: payloadJson,
    payload_sha256: sha256RedtableLedger(payloadJson),
    checklist_status: "BLOCKED_AUTH",
    checklist_evidence_json: evidenceJson,
  };
}

function terminalStatus(
  complete: boolean,
  disposition: RedtableUnpublishableDisposition,
): RedtableLedgerRunStatus {
  if (complete) return "COMPLETE";
  return disposition === "OPERATIONAL_PARTIAL" ? "PARTIAL" : "FAILED";
}

export function createRedtableLedgerPlan(
  input: RedtableLedgerPlanInput,
): RedtableLedgerBatchPlan {
  const contracts = input.contracts ?? REDTABLE_PORTAL_CONTRACTS;
  const contractsById = contractMap(contracts);
  assertReportUniverse(input.capture.report, contracts);
  const epochId = requiredSafeId(input.epoch_id, "epoch_id");
  const runGroupId = requiredSafeId(input.run_group_id, "run_group_id", 120);
  const fetchedAt = requiredIsoDate(
    input.fetched_at ?? input.capture.report.finished_at,
    "fetched_at",
  );
  const disposition =
    input.unpublishable_disposition ?? "CONTRACT_DRIFT_FAILED_CLOSED";
  const reportComplete =
    input.capture.report.status === "COMPLETE" &&
    input.capture.report.publishable;
  const status = terminalStatus(reportComplete, disposition);
  const portalBySource = new Map(
    input.capture.report.portals.map((portal) => [portal.source_id, portal] as const),
  );
  const auditBySource = new Map(
    input.capture.report.source_audits.map((audit) => [audit.source_id, audit] as const),
  );
  const runs: RedtableLedgerRunPlan[] = [];
  for (const contract of contracts) {
    const sourceCapture = input.capture.artifacts_by_source[contract.source_id];
    if (sourceCapture !== undefined) {
      validateCapturedArtifact(
        contract.source_id,
        contract,
        sourceCapture,
        reportComplete,
      );
    } else if (reportComplete) {
      throw new Error(`${contract.source_id} complete run lacks raw artifacts`);
    }
    const runId = `${runGroupId}--${contract.source_id}`;
    const artifacts = artifactPlans(
      contract,
      sourceCapture,
      runId,
      runGroupId,
      fetchedAt,
    );
    if (reportComplete && artifacts.length !== 2) {
      throw new Error(`${contract.source_id} complete run requires two artifacts`);
    }
    const portal = portalBySource.get(contract.source_id);
    const observations =
      reportComplete && portal !== undefined
        ? [
            datasetObservationPlan(portal),
            ...portal.operations.map((operation) =>
              observationPlan(portal, operation),
            ),
          ]
        : [];
    const operationObservations = observations.filter(
      (observation) =>
        observation.count_scope === "OFFICIAL_OPERATION" &&
        observation.record_type === REDTABLE_OPERATION_RECORD_TYPE,
    );
    const datasetObservations = observations.filter(
      (observation) =>
        observation.count_scope === "SUPPORTING_DATASET" &&
        observation.record_type === REDTABLE_DATASET_RECORD_TYPE,
    );
    if (
      reportComplete &&
      (operationObservations.length !== contract.expected_operation_count ||
        datasetObservations.length !== 1 ||
        observations.length !== contract.expected_operation_count + 1)
    ) {
      throw new Error(
        `${contract.source_id} must contain its exact operations and one supporting dataset`,
      );
    }
    if (
      new Set(
        observations.map(
          (observation) =>
            `${observation.record_type}\0${observation.external_id}`,
        ),
      ).size !==
      observations.length
    ) {
      throw new Error(`${contract.source_id} observation IDs are duplicated`);
    }
    const sourceAudit = auditBySource.get(contract.source_id);
    if (sourceAudit === undefined) {
      throw new Error(`${contract.source_id} lacks a source audit`);
    }
    const notes = {
      schema_version: "redtable-ledger-run-notes-v2",
      run_group_id: runGroupId,
      global_publishable_gate: reportComplete,
      unpublishable_disposition: disposition,
      source_audit: sourceAudit,
      global_failures: input.capture.report.failures,
      landing_url: contract.landing_url,
      documentation_url: contract.documentation_url,
      data_go_alias: contract.data_go_alias,
      artifact_count: artifacts.length,
      official_operation_observation_count: operationObservations.length,
      supporting_dataset_observation_count: datasetObservations.length,
      supporting_non_data_observation_count: 0,
      supporting_evidence_location:
        "crawl_run.notes + raw_artifact + dataset/operation payload relationship evidence",
      existing_observation_deactivation_allowed: reportComplete,
    };
    runs.push({
      run_id: runId,
      epoch_id: epochId,
      source_id: contract.source_id,
      status,
      started_at: input.capture.report.started_at,
      finished_at: input.capture.report.finished_at,
      expected_operation_count: contract.expected_operation_count,
      validated_operation_count: sourceAudit.validated_operation_count,
      artifact_sha256: sourceArtifactAggregate(artifacts),
      notes_json: canonicalRedtableLedgerJson(notes),
      artifacts,
      observations,
    });
  }
  if (
    reportComplete &&
    (runs.reduce(
      (sum, run) =>
        sum +
        run.observations.filter(
          (observation) =>
            observation.count_scope === "OFFICIAL_OPERATION" &&
            observation.record_type === REDTABLE_OPERATION_RECORD_TYPE,
        ).length,
      0,
    ) !== REDTABLE_EXPECTED_TOTAL_OPERATIONS ||
      runs.reduce(
        (sum, run) =>
          sum +
          run.observations.filter(
            (observation) =>
              observation.count_scope === "SUPPORTING_DATASET" &&
              observation.record_type === REDTABLE_DATASET_RECORD_TYPE,
          ).length,
        0,
      ) !== REDTABLE_EXPECTED_TOTAL_DATASETS ||
      runs.reduce((sum, run) => sum + run.observations.length, 0) !==
        REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS)
  ) {
    throw new Error(
      "Redtable complete plan does not contain 113 operations and 8 supporting datasets",
    );
  }
  if (!reportComplete && runs.some((run) => run.observations.length !== 0)) {
    throw new Error("Redtable unpublishable plan cannot contain observations");
  }
  const unsigned = {
    plan_version: "redtable-ledger-batch-plan-v2" as const,
    epoch_id: epochId,
    run_group_id: runGroupId,
    all_sources_complete: reportComplete,
    unpublishable_disposition: disposition,
    expected_source_count: 8 as const,
    expected_operation_count: REDTABLE_EXPECTED_TOTAL_OPERATIONS,
    runs,
  };
  return {
    ...unsigned,
    plan_sha256: sha256RedtableLedger(canonicalRedtableLedgerJson(unsigned)),
  };
}

function assertPlanIntegrity(plan: RedtableLedgerBatchPlan): void {
  const { plan_sha256: _ignored, ...unsigned } = plan;
  const expectedSha = sha256RedtableLedger(canonicalRedtableLedgerJson(unsigned));
  if (expectedSha !== plan.plan_sha256) {
    throw new Error("Redtable ledger plan SHA-256 is invalid");
  }
  if (
    plan.plan_version !== "redtable-ledger-batch-plan-v2" ||
    plan.expected_source_count !== REDTABLE_EXPECTED_TOTAL_DATASETS ||
    plan.expected_operation_count !== REDTABLE_EXPECTED_TOTAL_OPERATIONS ||
    plan.runs.length !== 8 ||
    new Set(plan.runs.map((run) => run.source_id)).size !== 8 ||
    new Set(plan.runs.map((run) => run.run_id)).size !== 8
  ) {
    throw new Error("Redtable ledger plan must have 8 unique runs");
  }
  if (plan.runs.some((run) => run.epoch_id !== plan.epoch_id)) {
    throw new Error("Redtable ledger run epoch mismatch");
  }
  for (const run of plan.runs) {
    const compositeIds = new Set<string>();
    for (const observation of run.observations) {
      const compositeId = `${observation.record_type}\0${observation.external_id}`;
      if (
        observation.source_id !== run.source_id ||
        compositeIds.has(compositeId) ||
        observation.observation_id !==
          observationId(
            observation.source_id,
            observation.record_type,
            observation.external_id,
          ) ||
        observation.payload_sha256 !==
          sha256RedtableLedger(observation.payload_json)
      ) {
        throw new Error(`${run.source_id} observation identity is invalid`);
      }
      compositeIds.add(compositeId);
      const expectedScope =
        observation.record_type === REDTABLE_OPERATION_RECORD_TYPE
          ? "OFFICIAL_OPERATION"
          : "SUPPORTING_DATASET";
      if (observation.count_scope !== expectedScope) {
        throw new Error(`${run.source_id} observation count scope is invalid`);
      }
    }
    const operations = run.observations.filter(
      (observation) =>
        observation.record_type === REDTABLE_OPERATION_RECORD_TYPE,
    );
    const datasets = run.observations.filter(
      (observation) =>
        observation.record_type === REDTABLE_DATASET_RECORD_TYPE,
    );
    if (run.status === "COMPLETE") {
      if (
        operations.length !== run.expected_operation_count ||
        datasets.length !== 1 ||
        run.observations.length !== run.expected_operation_count + 1
      ) {
        throw new Error(
          `${run.source_id} complete run lacks its operation/dataset hierarchy`,
        );
      }
      const dataset = datasets[0]!;
      let datasetPayload: Record<string, unknown>;
      try {
        datasetPayload = JSON.parse(dataset.payload_json) as Record<
          string,
          unknown
        >;
      } catch {
        throw new Error(`${run.source_id} dataset payload is not JSON`);
      }
      const aliasEvidence = datasetPayload.alias_evidence as
        | Record<string, unknown>
        | undefined;
      const relationships = datasetPayload.operation_relationships;
      if (
        datasetPayload.record_role !== "DATASET" ||
        datasetPayload.hierarchy_level !== "DATASET" ||
        datasetPayload.count_scope !== "SUPPORTING_DATASET" ||
        datasetPayload.non_data !== false ||
        datasetPayload.service_title !== dataset.title ||
        datasetPayload.service_description !== dataset.description ||
        datasetPayload.provider !== dataset.provider_name ||
        datasetPayload.landing_url !== dataset.landing_url ||
        typeof aliasEvidence?.public_data_id !== "string" ||
        dataset.external_id !== `dataset:${aliasEvidence.public_data_id}` ||
        !Array.isArray(relationships) ||
        relationships.length !== operations.length
      ) {
        throw new Error(`${run.source_id} dataset payload contract is invalid`);
      }
      const operationIds = new Set(
        operations.map((operation) => operation.observation_id),
      );
      const relatedOperationIds = new Set<string>();
      for (const relationshipValue of relationships) {
        if (
          relationshipValue === null ||
          typeof relationshipValue !== "object"
        ) {
          throw new Error(`${run.source_id} dataset relationship is invalid`);
        }
        const relationship = relationshipValue as Record<string, unknown>;
        const childObservationId = relationship.child_observation_id;
        if (
          relationship.relationship !== "HAS_OPERATION" ||
          relationship.child_record_type !== REDTABLE_OPERATION_RECORD_TYPE ||
          typeof childObservationId !== "string" ||
          !operationIds.has(childObservationId) ||
          relatedOperationIds.has(childObservationId) ||
          relationship.evidence === null ||
          typeof relationship.evidence !== "object"
        ) {
          throw new Error(`${run.source_id} dataset relationship is invalid`);
        }
        relatedOperationIds.add(childObservationId);
      }
      for (const operation of operations) {
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(operation.payload_json) as Record<string, unknown>;
        } catch {
          throw new Error(`${run.source_id} operation payload is not JSON`);
        }
        const relationshipEvidence = payload.relationship_evidence;
        if (
          payload.parent_dataset_record_type !== REDTABLE_DATASET_RECORD_TYPE ||
          payload.parent_dataset_external_id !== dataset.external_id ||
          payload.parent_dataset_observation_id !== dataset.observation_id ||
          payload.relationship_to_parent !== "OPERATION_OF_DATASET" ||
          relationshipEvidence === null ||
          typeof relationshipEvidence !== "object" ||
          (relationshipEvidence as Record<string, unknown>).landing_url !==
            dataset.landing_url ||
          typeof (relationshipEvidence as Record<string, unknown>)
            .documentation_url !== "string" ||
          typeof (relationshipEvidence as Record<string, unknown>)
            .documentation_sha256 !== "string" ||
          typeof (relationshipEvidence as Record<string, unknown>)
            .operation_id !== "string"
        ) {
          throw new Error(
            `${run.source_id} operation lacks its explicit dataset parent`,
          );
        }
      }
    }
  }
  if (plan.all_sources_complete) {
    const operationCount = plan.runs.reduce(
      (sum, run) =>
        sum +
        run.observations.filter(
          (observation) =>
            observation.record_type === REDTABLE_OPERATION_RECORD_TYPE,
        ).length,
      0,
    );
    const datasetCount = plan.runs.reduce(
      (sum, run) =>
        sum +
        run.observations.filter(
          (observation) =>
            observation.record_type === REDTABLE_DATASET_RECORD_TYPE,
        ).length,
      0,
    );
    if (
      plan.runs.some((run) => run.status !== "COMPLETE") ||
      operationCount !== REDTABLE_EXPECTED_TOTAL_OPERATIONS ||
      datasetCount !== REDTABLE_EXPECTED_TOTAL_DATASETS ||
      operationCount + datasetCount !==
        REDTABLE_EXPECTED_TOTAL_LEDGER_OBSERVATIONS
    ) {
      throw new Error("Redtable complete plan terminal invariant failed");
    }
  } else if (
    plan.runs.some(
      (run) =>
        run.status === "COMPLETE" ||
        run.observations.length !== 0 ||
        (plan.unpublishable_disposition === "OPERATIONAL_PARTIAL"
          ? run.status !== "PARTIAL"
          : run.status !== "FAILED"),
    )
  ) {
    throw new Error("Redtable incomplete plan exposed canonical observations");
  }
}

function requireForeignKeys(database: DatabaseSync): void {
  const row = database.prepare("PRAGMA foreign_keys").get() as
    | { foreign_keys: number }
    | undefined;
  if (row?.foreign_keys !== 1) {
    throw new Error("Redtable ledger requires PRAGMA foreign_keys = ON");
  }
}

function validateLedgerParents(
  database: DatabaseSync,
  plan: RedtableLedgerBatchPlan,
  contracts: readonly RedtablePortalContract[],
): void {
  const epoch = database
    .prepare("SELECT epoch_id, state FROM census_epoch WHERE epoch_id = ?")
    .get(plan.epoch_id) as { epoch_id: string; state: string } | undefined;
  if (epoch === undefined || !["OPEN", "CONVERGING"].includes(epoch.state)) {
    throw new Error(`${plan.epoch_id} must be an OPEN or CONVERGING census epoch`);
  }
  const getSource = database.prepare(
    `SELECT source_id, official_owner, base_url, collector_type,
            enumeration_url, enabled
     FROM source_registry WHERE source_id = ?`,
  );
  for (const contract of contracts) {
    const row = getSource.get(contract.source_id) as
      | {
          source_id: string;
          official_owner: string;
          base_url: string;
          collector_type: string;
          enumeration_url: string | null;
          enabled: number;
        }
      | undefined;
    if (
      row === undefined ||
      row.enabled !== 1 ||
      row.official_owner !== contract.provider ||
      row.base_url !== contract.landing_url ||
      row.collector_type !== "MANUAL_REVIEW" ||
      row.enumeration_url !== contract.landing_url
    ) {
      throw new Error(
        `${contract.source_id} registry row is absent, disabled, or outside the Redtable source contract`,
      );
    }
  }
}

function persistArtifacts(
  database: DatabaseSync,
  run: RedtableLedgerRunPlan,
): void {
  const insertArtifact = database.prepare(
    `INSERT OR IGNORE INTO raw_artifact (
      artifact_id, run_id, source_id, official_url, local_path, fetched_at,
      mime_type, byte_length, sha256, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertOccurrence = database.prepare(
    `INSERT INTO raw_artifact_occurrence (
      occurrence_id, run_id, source_id, artifact_sha256, official_url,
      local_path, fetched_at, mime_type, byte_length, row_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const artifact of run.artifacts) {
    insertArtifact.run(
      artifact.artifact_id,
      run.run_id,
      run.source_id,
      artifact.official_url,
      artifact.local_path,
      artifact.fetched_at,
      artifact.mime_type,
      artifact.byte_length,
      artifact.sha256,
      artifact.row_count,
    );
    insertOccurrence.run(
      artifact.occurrence_id,
      run.run_id,
      run.source_id,
      artifact.sha256,
      artifact.official_url,
      artifact.local_path,
      artifact.fetched_at,
      artifact.mime_type,
      artifact.byte_length,
      artifact.row_count,
    );
  }
}

interface RedtableLedgerDeltaCounts {
  newCount: number;
  changedCount: number;
  missingCount: number;
}

interface RedtableCompleteObservationCounts {
  officialOperation: RedtableLedgerDeltaCounts;
  supportingDataset: RedtableLedgerDeltaCounts;
}

function emptyDeltaCounts(): RedtableLedgerDeltaCounts {
  return { newCount: 0, changedCount: 0, missingCount: 0 };
}

function observationCompositeKey(
  recordType: RedtableLedgerRecordType,
  externalId: string,
): string {
  return `${recordType}\0${externalId}`;
}

function persistCompleteObservations(
  database: DatabaseSync,
  run: RedtableLedgerRunPlan,
): RedtableCompleteObservationCounts {
  const existingRows = database
    .prepare(
      `SELECT external_id, record_type, payload_sha256, active_in_source
       FROM source_observation
       WHERE source_id = ? AND record_type IN (?, ?)`,
    )
    .all(
      run.source_id,
      REDTABLE_OPERATION_RECORD_TYPE,
      REDTABLE_DATASET_RECORD_TYPE,
    ) as Array<{
    external_id: string;
    record_type: RedtableLedgerRecordType;
    payload_sha256: string;
    active_in_source: number;
  }>;
  const existing = new Map(
    existingRows.map((row) => [
      observationCompositeKey(row.record_type, row.external_id),
      row.payload_sha256,
    ]),
  );
  const upsert = database.prepare(
    `INSERT INTO source_observation (
      observation_id, source_id, external_id, record_type, title,
      description, classification, provider_code, provider_name, landing_url,
      source_modified_at, payload_json, payload_sha256, active_in_source,
      first_seen_at, last_seen_at, first_run_id, last_run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(source_id, external_id, record_type) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      classification = excluded.classification,
      provider_code = excluded.provider_code,
      provider_name = excluded.provider_name,
      landing_url = excluded.landing_url,
      source_modified_at = excluded.source_modified_at,
      payload_json = excluded.payload_json,
      payload_sha256 = excluded.payload_sha256,
      active_in_source = 1,
      last_seen_at = excluded.last_seen_at,
      last_run_id = excluded.last_run_id`,
  );
  const insertSnapshot = database.prepare(
    `INSERT INTO source_snapshot_member (run_id, observation_id)
     VALUES (?, ?)`,
  );
  const upsertChecklist = database.prepare(
    `INSERT INTO mcp_checklist (
      observation_id, status, evidence_json, updated_at
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(observation_id) DO UPDATE SET
      status = excluded.status,
      evidence_json = excluded.evidence_json,
      updated_at = excluded.updated_at`,
  );
  const counts: RedtableCompleteObservationCounts = {
    officialOperation: emptyDeltaCounts(),
    supportingDataset: emptyDeltaCounts(),
  };
  const current = new Set<string>();
  for (const observation of run.observations) {
    const compositeKey = observationCompositeKey(
      observation.record_type,
      observation.external_id,
    );
    if (current.has(compositeKey)) {
      throw new Error(`${run.source_id} plan contains duplicate observations`);
    }
    current.add(compositeKey);
    const recordCounts =
      observation.record_type === REDTABLE_OPERATION_RECORD_TYPE
        ? counts.officialOperation
        : counts.supportingDataset;
    const previous = existing.get(compositeKey);
    if (previous === undefined) recordCounts.newCount += 1;
    else if (previous !== observation.payload_sha256) {
      recordCounts.changedCount += 1;
    }
    upsert.run(
      observation.observation_id,
      observation.source_id,
      observation.external_id,
      observation.record_type,
      observation.title,
      observation.description,
      observation.classification,
      observation.provider_code,
      observation.provider_name,
      observation.landing_url,
      observation.source_modified_at,
      observation.payload_json,
      observation.payload_sha256,
      run.finished_at,
      run.finished_at,
      run.run_id,
      run.run_id,
    );
    insertSnapshot.run(run.run_id, observation.observation_id);
    upsertChecklist.run(
      observation.observation_id,
      observation.checklist_status,
      observation.checklist_evidence_json,
      run.finished_at,
    );
  }
  for (const row of existingRows) {
    if (
      row.active_in_source === 1 &&
      !current.has(observationCompositeKey(row.record_type, row.external_id))
    ) {
      const recordCounts =
        row.record_type === REDTABLE_OPERATION_RECORD_TYPE
          ? counts.officialOperation
          : counts.supportingDataset;
      recordCounts.missingCount += 1;
    }
  }
  const deactivateMissing = database.prepare(
    `UPDATE source_observation
     SET active_in_source = 0
     WHERE source_id = ? AND record_type = ?
       AND observation_id NOT IN (
         SELECT observation_id FROM source_snapshot_member WHERE run_id = ?
       )`,
  );
  deactivateMissing.run(
    run.source_id,
    REDTABLE_OPERATION_RECORD_TYPE,
    run.run_id,
  );
  deactivateMissing.run(
    run.source_id,
    REDTABLE_DATASET_RECORD_TYPE,
    run.run_id,
  );
  return counts;
}

function upsertCountReconciliation(
  database: DatabaseSync,
  run: RedtableLedgerRunPlan,
): void {
  const operationObservations = run.observations.filter(
    (observation) =>
      observation.count_scope === "OFFICIAL_OPERATION" &&
      observation.record_type === REDTABLE_OPERATION_RECORD_TYPE,
  );
  const datasetObservations = run.observations.filter(
    (observation) =>
      observation.count_scope === "SUPPORTING_DATASET" &&
      observation.record_type === REDTABLE_DATASET_RECORD_TYPE,
  );
  const previous = database
    .prepare(
      `SELECT reported_value, observed_value, delta,
              consecutive_identical_full_runs
       FROM count_reconciliation
       WHERE epoch_id = ? AND source_id = ? AND metric_name = ?`,
    )
    .get(run.epoch_id, run.source_id, REDTABLE_COUNT_METRIC) as
    | {
        reported_value: number;
        observed_value: number;
        delta: number;
        consecutive_identical_full_runs: number;
      }
    | undefined;
  const observed = operationObservations.length;
  const delta = observed - run.expected_operation_count;
  if (delta !== 0) {
    throw new Error(`${run.source_id} complete count reconciliation is nonzero`);
  }
  const consecutive =
    previous !== undefined &&
    previous.reported_value === run.expected_operation_count &&
    previous.observed_value === observed &&
    previous.delta === delta
      ? previous.consecutive_identical_full_runs + 1
      : 1;
  const evidence = {
    run_id: run.run_id,
    source_id: run.source_id,
    count_scope: "OFFICIAL_OPERATION",
    supporting_dataset_count: datasetObservations.length,
    supporting_dataset_external_ids: datasetObservations
      .map((observation) => observation.external_id)
      .sort(compareStrings),
    operation_external_ids: operationObservations
      .map((observation) => observation.external_id)
      .sort(compareStrings),
    operation_id_sha256: sha256RedtableLedger(
      canonicalRedtableLedgerJson(
        operationObservations
          .map((observation) => observation.external_id)
          .sort(compareStrings),
      ),
    ),
    raw_artifacts: run.artifacts.map((artifact) => ({
      official_url: artifact.official_url,
      sha256: artifact.sha256,
      row_count: artifact.row_count,
    })),
  };
  database
    .prepare(
      `INSERT INTO count_reconciliation (
        reconciliation_id, epoch_id, source_id, metric_name,
        reported_value, observed_value, delta, status,
        consecutive_identical_full_runs, reason, evidence_json,
        first_run_id, last_run_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'RESOLVED', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(epoch_id, source_id, metric_name) DO UPDATE SET
        reported_value = excluded.reported_value,
        observed_value = excluded.observed_value,
        delta = excluded.delta,
        status = excluded.status,
        consecutive_identical_full_runs = excluded.consecutive_identical_full_runs,
        reason = excluded.reason,
        evidence_json = excluded.evidence_json,
        last_run_id = excluded.last_run_id,
        updated_at = excluded.updated_at`,
    )
    .run(
      sha256RedtableLedger(
        `${run.epoch_id}\0${run.source_id}\0${REDTABLE_COUNT_METRIC}`,
      ),
      run.epoch_id,
      run.source_id,
      REDTABLE_COUNT_METRIC,
      run.expected_operation_count,
      observed,
      delta,
      consecutive,
      "Exact landing operation rows versus unique REDTABLE_API_OPERATION observations after PDF hash validation.",
      canonicalRedtableLedgerJson(evidence),
      run.run_id,
      run.run_id,
      run.finished_at,
      run.finished_at,
    );
}

export function persistRedtableLedgerPlan(
  database: DatabaseSync,
  plan: RedtableLedgerBatchPlan,
  options: { contracts?: readonly RedtablePortalContract[] } = {},
): RedtableLedgerPersistResult {
  const contracts = options.contracts ?? REDTABLE_PORTAL_CONTRACTS;
  contractMap(contracts);
  assertPlanIntegrity(plan);
  requireForeignKeys(database);
  const insertRun = database.prepare(
    `INSERT INTO crawl_run (
      run_id, epoch_id, source_id, mode, collector_version, parser_version,
      started_at, finished_at, status, reported_total, fetched_count,
      unique_count, new_count, changed_count, missing_count,
      fatal_error_count, artifact_sha256, notes
    ) VALUES (?, ?, ?, 'FULL', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`,
  );
  const updateRunCounts = database.prepare(
    `UPDATE crawl_run
     SET new_count = ?, changed_count = ?, missing_count = ?
     WHERE run_id = ?`,
  );
  const results: RedtableLedgerPersistedRun[] = [];
  database.exec("BEGIN IMMEDIATE");
  try {
    validateLedgerParents(database, plan, contracts);
    for (const run of plan.runs) {
      const fatalErrorCount = run.status === "FAILED" ? 1 : 0;
      insertRun.run(
        run.run_id,
        run.epoch_id,
        run.source_id,
        REDTABLE_LEDGER_COLLECTOR_VERSION,
        REDTABLE_LEDGER_PARSER_VERSION,
        run.started_at,
        run.finished_at,
        run.status,
        run.expected_operation_count,
        run.validated_operation_count,
        run.validated_operation_count,
        fatalErrorCount,
        run.artifact_sha256,
        run.notes_json,
      );
      persistArtifacts(database, run);
    }
    for (const run of plan.runs) {
      let counts: RedtableCompleteObservationCounts = {
        officialOperation: emptyDeltaCounts(),
        supportingDataset: emptyDeltaCounts(),
      };
      if (plan.all_sources_complete) {
        counts = persistCompleteObservations(database, run);
        upsertCountReconciliation(database, run);
      }
      updateRunCounts.run(
        counts.officialOperation.newCount,
        counts.officialOperation.changedCount,
        counts.officialOperation.missingCount,
        run.run_id,
      );
      const officialOperationObservationCount = run.observations.filter(
        (observation) =>
          observation.count_scope === "OFFICIAL_OPERATION" &&
          observation.record_type === REDTABLE_OPERATION_RECORD_TYPE,
      ).length;
      const supportingDatasetObservationCount = run.observations.filter(
        (observation) =>
          observation.count_scope === "SUPPORTING_DATASET" &&
          observation.record_type === REDTABLE_DATASET_RECORD_TYPE,
      ).length;
      results.push({
        run_id: run.run_id,
        source_id: run.source_id,
        status: run.status,
        new_count: counts.officialOperation.newCount,
        changed_count: counts.officialOperation.changedCount,
        missing_count: counts.officialOperation.missingCount,
        artifact_count: run.artifacts.length,
        observation_count: run.observations.length,
        official_operation_observation_count:
          officialOperationObservationCount,
        supporting_dataset_observation_count:
          supportingDatasetObservationCount,
        supporting_dataset_new_count: counts.supportingDataset.newCount,
        supporting_dataset_changed_count:
          counts.supportingDataset.changedCount,
        supporting_dataset_missing_count:
          counts.supportingDataset.missingCount,
      });
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return {
    plan_sha256: plan.plan_sha256,
    all_sources_complete: plan.all_sources_complete,
    runs: results,
  };
}

function capturedArtifact(
  capture: RedtableCollectionCapture,
  artifact: RedtableLedgerArtifactPlan,
): Uint8Array {
  const sourceCapture = capture.artifacts_by_source[artifact.source_id];
  if (sourceCapture === undefined) {
    throw new Error(`${artifact.source_id} capture is unavailable for materialization`);
  }
  const candidate =
    artifact.kind === "LANDING_HTML"
      ? sourceCapture.landing
      : sourceCapture.documentation;
  if (
    candidate.sha256 !== artifact.sha256 ||
    candidate.body.byteLength !== artifact.byte_length ||
    sha256RedtableLedger(candidate.body) !== artifact.sha256
  ) {
    throw new Error(`${artifact.source_id} materialized artifact hash drifted`);
  }
  return candidate.body;
}

function safeMaterializedPath(root: string, localPath: string): string {
  if (
    !localPath.startsWith("inventory/raw/redtable/") ||
    localPath.includes("\\") ||
    localPath.split("/").includes("..")
  ) {
    throw new Error(`unsafe Redtable artifact local_path ${localPath}`);
  }
  const rootPath = resolve(root);
  const target = resolve(rootPath, ...localPath.split("/"));
  const fromRoot = relative(rootPath, target);
  if (fromRoot.startsWith("..") || resolve(rootPath, fromRoot) !== target) {
    throw new Error(`Redtable artifact escaped materialization root: ${localPath}`);
  }
  return target;
}

export function materializeRedtableLedgerArtifacts(
  root: string,
  plan: RedtableLedgerBatchPlan,
  capture: RedtableCollectionCapture,
): { created_paths: string[]; existing_paths: string[] } {
  assertPlanIntegrity(plan);
  const created: string[] = [];
  const existing: string[] = [];
  try {
    for (const run of plan.runs) {
      for (const artifact of run.artifacts) {
        const target = safeMaterializedPath(root, artifact.local_path);
        const body = capturedArtifact(capture, artifact);
        mkdirSync(dirname(target), { recursive: true });
        if (existsSync(target)) {
          if (sha256RedtableLedger(readFileSync(target)) !== artifact.sha256) {
            throw new Error(`existing Redtable artifact differs at ${target}`);
          }
          existing.push(target);
          continue;
        }
        const temporary = `${target}.${artifact.sha256.slice(0, 16)}.tmp`;
        writeFileSync(temporary, body, { flag: "wx" });
        try {
          renameSync(temporary, target);
        } catch (error) {
          if (existsSync(temporary)) unlinkSync(temporary);
          throw error;
        }
        created.push(target);
      }
    }
  } catch (error) {
    for (const path of created.reverse()) {
      if (existsSync(path)) unlinkSync(path);
    }
    throw error;
  }
  return { created_paths: created, existing_paths: existing };
}
