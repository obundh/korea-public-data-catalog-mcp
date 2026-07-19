PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS census_epoch (
  epoch_id TEXT PRIMARY KEY,
  cutoff_at TEXT NOT NULL,
  scope_policy_version TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'CONVERGING', 'SEALED', 'SUPERSEDED')),
  created_at TEXT NOT NULL,
  sealed_at TEXT,
  completion_report_hash TEXT
);

CREATE TABLE IF NOT EXISTS source_registry (
  source_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  official_owner TEXT NOT NULL,
  base_url TEXT NOT NULL,
  authority_level TEXT NOT NULL CHECK (authority_level IN ('OWNER', 'NATIONAL_CATALOG', 'AGGREGATOR')),
  collector_type TEXT NOT NULL CHECK (collector_type IN ('MANIFEST', 'PAGE', 'CURSOR', 'TREE', 'DELTA', 'SITEMAP', 'MANUAL_REVIEW')),
  enumeration_url TEXT,
  auth_env_var TEXT,
  review_state TEXT NOT NULL CHECK (review_state IN ('CANDIDATE', 'OFFICIAL_URL_VERIFIED', 'ENUMERATION_VERIFIED', 'CONVERGED', 'REJECTED')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  discovered_from TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  last_checked_at TEXT
);

CREATE TABLE IF NOT EXISTS crawl_run (
  run_id TEXT PRIMARY KEY,
  epoch_id TEXT NOT NULL REFERENCES census_epoch(epoch_id),
  source_id TEXT NOT NULL REFERENCES source_registry(source_id),
  mode TEXT NOT NULL CHECK (mode IN ('FULL', 'INCREMENTAL', 'REVIEW', 'IMPORT')),
  collector_version TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'COMPLETE', 'FAILED', 'PARTIAL')),
  reported_total INTEGER,
  fetched_count INTEGER NOT NULL DEFAULT 0,
  unique_count INTEGER NOT NULL DEFAULT 0,
  new_count INTEGER NOT NULL DEFAULT 0,
  changed_count INTEGER NOT NULL DEFAULT 0,
  missing_count INTEGER NOT NULL DEFAULT 0,
  fatal_error_count INTEGER NOT NULL DEFAULT 0,
  artifact_sha256 TEXT,
  notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS raw_artifact (
  artifact_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  source_id TEXT NOT NULL REFERENCES source_registry(source_id),
  official_url TEXT NOT NULL,
  local_path TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  row_count INTEGER,
  UNIQUE (source_id, sha256)
);

-- A content artifact can be observed in more than one crawl run. Keep the
-- immutable content row above and record every run-local occurrence here so
-- repeated zero-delta passes retain complete evidence instead of losing the
-- link through INSERT OR IGNORE on identical content.
CREATE TABLE IF NOT EXISTS raw_artifact_occurrence (
  occurrence_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  source_id TEXT NOT NULL REFERENCES source_registry(source_id),
  artifact_sha256 TEXT NOT NULL,
  official_url TEXT NOT NULL,
  local_path TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  row_count INTEGER,
  UNIQUE (run_id, official_url, local_path),
  FOREIGN KEY (source_id, artifact_sha256)
    REFERENCES raw_artifact(source_id, sha256)
);

CREATE TABLE IF NOT EXISTS source_observation (
  observation_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES source_registry(source_id),
  external_id TEXT NOT NULL,
  record_type TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  classification TEXT NOT NULL DEFAULT '',
  provider_code TEXT NOT NULL DEFAULT '',
  provider_name TEXT NOT NULL DEFAULT '',
  landing_url TEXT NOT NULL DEFAULT '',
  source_modified_at TEXT,
  payload_json TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  active_in_source INTEGER NOT NULL DEFAULT 1 CHECK (active_in_source IN (0, 1)),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  first_run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  last_run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  UNIQUE (source_id, external_id, record_type)
);

CREATE TABLE IF NOT EXISTS source_snapshot_member (
  run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  observation_id TEXT NOT NULL REFERENCES source_observation(observation_id),
  PRIMARY KEY (run_id, observation_id)
);

CREATE TABLE IF NOT EXISTS mcp_checklist (
  observation_id TEXT PRIMARY KEY REFERENCES source_observation(observation_id),
  status TEXT NOT NULL CHECK (status IN (
    'UNASSESSED',
    'ACCESS_EVIDENCE_READY',
    'MAPPED_TO_PACKAGE',
    'SPEC_READY',
    'IMPLEMENTING',
    'FIXTURE_VERIFIED',
    'LIVE_VERIFIED',
    'SECURITY_VERIFIED',
    'RELEASED',
    'PERIODICALLY_VERIFIED',
    'STALE',
    'BLOCKED_AUTH',
    'BLOCKED_LEGAL',
    'BLOCKED_UPSTREAM',
    'IMPLEMENTATION_FAILED',
    'EXACT_ALIAS_COVERED',
    'NON_DATA_RECORD_CONFIRMED',
    'WITHDRAWN_CONFIRMED'
  )),
  package_id TEXT,
  tool_name TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

-- The data.go.kr API-contract collector can run for hours.  Keep its
-- per-API progress outside the canonical MCP-facing tables until the run has
-- reached its explicit finish boundary.  A process crash therefore leaves
-- durable resumable work here without exposing a half-written contract
-- snapshot through source_observation/mcp_checklist/source_snapshot_member.
CREATE TABLE IF NOT EXISTS data_go_api_contract_run_staging (
  run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  observation_id TEXT NOT NULL,
  api_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  record_type TEXT NOT NULL CHECK (record_type IN (
    'DATA_GO_KR_API_CONTRACT',
    'DATA_GO_KR_API_OPERATION',
    'DATA_GO_KR_API_LINK',
    'DATA_GO_KR_API_CONTRACT_BLOCKER'
  )),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  classification TEXT NOT NULL DEFAULT '',
  provider_code TEXT NOT NULL DEFAULT '',
  provider_name TEXT NOT NULL DEFAULT '',
  landing_url TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  observation_sha256 TEXT NOT NULL,
  checklist_status TEXT NOT NULL CHECK (checklist_status IN (
    'UNASSESSED',
    'ACCESS_EVIDENCE_READY',
    'MAPPED_TO_PACKAGE',
    'SPEC_READY',
    'IMPLEMENTING',
    'FIXTURE_VERIFIED',
    'LIVE_VERIFIED',
    'SECURITY_VERIFIED',
    'RELEASED',
    'PERIODICALLY_VERIFIED',
    'STALE',
    'BLOCKED_AUTH',
    'BLOCKED_LEGAL',
    'BLOCKED_UPSTREAM',
    'IMPLEMENTATION_FAILED',
    'EXACT_ALIAS_COVERED',
    'NON_DATA_RECORD_CONFIRMED',
    'WITHDRAWN_CONFIRMED'
  )),
  checklist_evidence_json TEXT NOT NULL,
  staged_at TEXT NOT NULL,
  PRIMARY KEY (run_id, record_type, external_id),
  UNIQUE (run_id, observation_id)
);

-- Terminal API IDs are staged separately because a terminal item can in
-- principle contain no canonical records.  PARTIAL deactivation must be
-- based on the item result, not inferred from whichever records it emitted.
CREATE TABLE IF NOT EXISTS data_go_api_contract_terminal_api_staging (
  run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  api_id TEXT NOT NULL,
  staged_at TEXT NOT NULL,
  PRIMARY KEY (run_id, api_id)
);

CREATE TABLE IF NOT EXISTS source_discovery_candidate (
  candidate_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  discovered_from TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('NEW', 'VERIFYING', 'ACCEPTED', 'REJECTED', 'DUPLICATE')),
  reason TEXT NOT NULL DEFAULT '',
  first_seen_at TEXT NOT NULL,
  last_reviewed_at TEXT
);

-- Independent source-universe discovery passes are preserved separately from
-- the mutable registry.  A pass may find unresolved candidates, but only
-- adjudicated IN_SCOPE findings participate in symmetric-difference audits.
CREATE TABLE IF NOT EXISTS source_discovery_pass (
  pass_id TEXT PRIMARY KEY,
  epoch_id TEXT NOT NULL REFERENCES census_epoch(epoch_id),
  pass_name TEXT NOT NULL,
  method_family TEXT NOT NULL,
  independence_basis TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'PARTIAL', 'COMPLETE', 'FAILED')),
  raw_evidence_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS source_discovery_finding (
  pass_id TEXT NOT NULL REFERENCES source_discovery_pass(pass_id),
  finding_id TEXT NOT NULL,
  canonical_source_id TEXT,
  name TEXT NOT NULL,
  normalized_url TEXT NOT NULL,
  registrable_domain TEXT NOT NULL,
  evidence_url TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (disposition IN (
    'IN_SCOPE', 'OUT_OF_SCOPE', 'DUPLICATE', 'UNRESOLVED'
  )),
  rationale TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (pass_id, finding_id),
  CHECK (
    (disposition IN ('IN_SCOPE', 'DUPLICATE') AND canonical_source_id IS NOT NULL)
    OR disposition IN ('OUT_OF_SCOPE', 'UNRESOLVED')
  )
);

CREATE TABLE IF NOT EXISTS source_universe_comparison (
  comparison_id TEXT PRIMARY KEY,
  epoch_id TEXT NOT NULL REFERENCES census_epoch(epoch_id),
  left_pass_id TEXT NOT NULL REFERENCES source_discovery_pass(pass_id),
  right_pass_id TEXT NOT NULL REFERENCES source_discovery_pass(pass_id),
  shared_count INTEGER NOT NULL,
  left_only_count INTEGER NOT NULL,
  right_only_count INTEGER NOT NULL,
  unresolved_finding_count INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'RESOLVED')),
  evidence_json TEXT NOT NULL,
  compared_at TEXT NOT NULL,
  UNIQUE (epoch_id, left_pass_id, right_pass_id),
  CHECK (left_pass_id < right_pass_id)
);

CREATE TABLE IF NOT EXISTS source_discovery_repeat_comparison (
  comparison_id TEXT PRIMARY KEY,
  epoch_id TEXT NOT NULL REFERENCES census_epoch(epoch_id),
  method_family TEXT NOT NULL,
  older_pass_id TEXT NOT NULL REFERENCES source_discovery_pass(pass_id),
  newer_pass_id TEXT NOT NULL REFERENCES source_discovery_pass(pass_id),
  shared_unchanged_count INTEGER NOT NULL,
  older_only_count INTEGER NOT NULL,
  newer_only_count INTEGER NOT NULL,
  changed_count INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('STABLE', 'CHANGED')),
  evidence_json TEXT NOT NULL,
  compared_at TEXT NOT NULL,
  UNIQUE (epoch_id, method_family, older_pass_id, newer_pass_id)
);

-- The national catalog names every provider, but a provider can also operate
-- a separate catalog or API portal that the national catalog does not fully
-- enumerate.  Keep a run-bound review row for every provider so source
-- discovery cannot be declared complete by reviewing only well-known portals.
CREATE TABLE IF NOT EXISTS provider_source_review (
  epoch_id TEXT NOT NULL REFERENCES census_epoch(epoch_id),
  provider_code TEXT NOT NULL,
  provider_name TEXT NOT NULL,
  source_run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  record_count INTEGER NOT NULL CHECK (record_count >= 0),
  file_count INTEGER NOT NULL CHECK (file_count >= 0),
  api_count INTEGER NOT NULL CHECK (api_count >= 0),
  standard_count INTEGER NOT NULL CHECK (standard_count >= 0),
  external_file_count INTEGER NOT NULL DEFAULT 0 CHECK (external_file_count >= 0),
  external_host_count INTEGER NOT NULL DEFAULT 0 CHECK (external_host_count >= 0),
  review_status TEXT NOT NULL DEFAULT 'UNREVIEWED' CHECK (review_status IN (
    'UNREVIEWED',
    'REVIEWING',
    'SEPARATE_SOURCE_REGISTERED',
    'NATIONAL_CATALOG_ONLY_EVIDENCED',
    'PROVIDER_ALIAS',
    'OUT_OF_SCOPE'
  )),
  canonical_source_ids_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  reviewed_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (epoch_id, provider_code)
);

CREATE TABLE IF NOT EXISTS count_reconciliation (
  reconciliation_id TEXT PRIMARY KEY,
  epoch_id TEXT NOT NULL REFERENCES census_epoch(epoch_id),
  source_id TEXT NOT NULL REFERENCES source_registry(source_id),
  metric_name TEXT NOT NULL,
  reported_value INTEGER NOT NULL,
  observed_value INTEGER NOT NULL,
  delta INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'EVIDENCE_ACCEPTED', 'RESOLVED')),
  consecutive_identical_full_runs INTEGER NOT NULL DEFAULT 1,
  reason TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  first_run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  last_run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (epoch_id, source_id, metric_name)
);

CREATE TABLE IF NOT EXISTS snapshot_difference_review (
  difference_id TEXT PRIMARY KEY,
  epoch_id TEXT NOT NULL REFERENCES census_epoch(epoch_id),
  left_run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  right_run_id TEXT NOT NULL REFERENCES crawl_run(run_id),
  external_id TEXT NOT NULL,
  record_type TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('LEFT_ONLY', 'RIGHT_ONLY')),
  classification TEXT NOT NULL CHECK (classification IN (
    'ABSENT_FROM_CURRENT_LIVE_INDEX',
    'PRESENT_ONLY_IN_CURRENT_LIVE_INDEX',
    'TYPE_CHANGED_FROM',
    'TYPE_CHANGED_TO'
  )),
  counterpart_record_type TEXT,
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'EXPLAINED')),
  evidence_json TEXT NOT NULL,
  reviewer_method TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  UNIQUE (left_run_id, right_run_id, external_id, record_type, side)
);

-- Rights and privacy decisions are intentionally sidecars.  Source observations
-- remain immutable evidence, while a decision is valid only for the exact
-- payload hash that was reviewed.  A changed payload therefore fails closed
-- instead of inheriting a stale licence decision.
CREATE TABLE IF NOT EXISTS source_rights_policy (
  policy_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES source_registry(source_id),
  record_type TEXT NOT NULL,
  raw_license_sha256 TEXT NOT NULL CHECK (length(raw_license_sha256) = 64),
  rights_status TEXT NOT NULL CHECK (rights_status IN (
    'UNKNOWN', 'VERIFIED_OPEN', 'VERIFIED_CONDITIONAL', 'RESTRICTED', 'WITHDRAWN'
  )),
  license_code TEXT NOT NULL CHECK (license_code IN (
    'UNKNOWN', 'KOGL_0', 'KOGL_1', 'KOGL_2', 'KOGL_3', 'KOGL_4',
    'CUSTOM', 'THIRD_PARTY_OR_MIXED', 'NOT_APPLICABLE'
  )),
  redistribution_scope TEXT NOT NULL CHECK (redistribution_scope IN (
    'UNKNOWN', 'NONE', 'LINK_ONLY', 'METADATA_ONLY',
    'METADATA_AND_SCHEMA', 'DATA_AND_DERIVATIVES'
  )),
  personal_data_status TEXT NOT NULL CHECK (personal_data_status IN (
    'UNKNOWN', 'NONE_EVIDENCED', 'POTENTIAL', 'PRESENT', 'REDACTED', 'NOT_APPLICABLE'
  )),
  commercial_use_allowed INTEGER CHECK (commercial_use_allowed IN (0, 1)),
  modification_allowed INTEGER CHECK (modification_allowed IN (0, 1)),
  attribution_required INTEGER NOT NULL CHECK (attribution_required IN (0, 1)),
  ai_training_only INTEGER NOT NULL DEFAULT 0 CHECK (ai_training_only IN (0, 1)),
  third_party_rights_status TEXT NOT NULL CHECK (third_party_rights_status IN (
    'UNKNOWN', 'NONE_EVIDENCED', 'PRESENT'
  )),
  obligations_json TEXT NOT NULL DEFAULT '[]',
  terms_evidence_json TEXT NOT NULL DEFAULT '[]',
  assessment_basis TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  next_review_at TEXT NOT NULL,
  decision_sha256 TEXT NOT NULL CHECK (length(decision_sha256) = 64),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  UNIQUE (source_id, record_type, raw_license_sha256, decision_sha256)
);

CREATE TABLE IF NOT EXISTS observation_rights_assessment (
  observation_id TEXT NOT NULL REFERENCES source_observation(observation_id),
  assessed_payload_sha256 TEXT NOT NULL CHECK (length(assessed_payload_sha256) = 64),
  policy_id TEXT REFERENCES source_rights_policy(policy_id),
  rights_status TEXT NOT NULL CHECK (rights_status IN (
    'UNKNOWN', 'VERIFIED_OPEN', 'VERIFIED_CONDITIONAL', 'RESTRICTED', 'WITHDRAWN'
  )),
  license_code TEXT NOT NULL CHECK (license_code IN (
    'UNKNOWN', 'KOGL_0', 'KOGL_1', 'KOGL_2', 'KOGL_3', 'KOGL_4',
    'CUSTOM', 'THIRD_PARTY_OR_MIXED', 'NOT_APPLICABLE'
  )),
  redistribution_scope TEXT NOT NULL CHECK (redistribution_scope IN (
    'UNKNOWN', 'NONE', 'LINK_ONLY', 'METADATA_ONLY',
    'METADATA_AND_SCHEMA', 'DATA_AND_DERIVATIVES'
  )),
  personal_data_status TEXT NOT NULL CHECK (personal_data_status IN (
    'UNKNOWN', 'NONE_EVIDENCED', 'POTENTIAL', 'PRESENT', 'REDACTED', 'NOT_APPLICABLE'
  )),
  third_party_rights_status TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (
    third_party_rights_status IN ('UNKNOWN', 'NONE_EVIDENCED', 'PRESENT')
  ),
  obligations_json TEXT NOT NULL DEFAULT '[]',
  terms_evidence_json TEXT NOT NULL DEFAULT '[]',
  assessment_basis TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  next_review_at TEXT NOT NULL,
  decision_sha256 TEXT NOT NULL CHECK (length(decision_sha256) = 64),
  recommendation_eligible INTEGER NOT NULL DEFAULT 0
    CHECK (recommendation_eligible IN (0, 1)),
  PRIMARY KEY (observation_id, assessed_payload_sha256)
);

-- Human approvals are signed sidecars bound to the canonical decision digest.
-- Public-key trust is deliberately not stored here: projection must receive an
-- operator-controlled external keyring and validate every envelope against it.
CREATE TABLE IF NOT EXISTS legal_rights_approval (
  approval_id TEXT PRIMARY KEY,
  decision_sha256 TEXT NOT NULL CHECK (length(decision_sha256) = 64),
  envelope_sha256 TEXT NOT NULL CHECK (length(envelope_sha256) = 64),
  envelope_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE (decision_sha256, envelope_sha256)
);

-- Collection and reconstructed-metadata publication are separate from the
-- copyright/licence decision for an individual observation.  A public web
-- page or a government domain never implies either permission.  The decision
-- is valid only for the exact source, scopes, evidence, and review window
-- committed by decision_sha256.  Trust anchors remain outside this database.
CREATE TABLE IF NOT EXISTS source_collection_authorization (
  authorization_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES source_registry(source_id),
  source_registry_sha256 TEXT NOT NULL CHECK (length(source_registry_sha256) = 64),
  authorization_status TEXT NOT NULL CHECK (authorization_status IN (
    'UNKNOWN', 'AUTHORIZED', 'CONDITIONAL', 'PROHIBITED'
  )),
  authorized_scopes_json TEXT NOT NULL DEFAULT '[]',
  automated_access_allowed INTEGER NOT NULL CHECK (automated_access_allowed IN (0, 1)),
  metadata_publication_allowed INTEGER NOT NULL CHECK (metadata_publication_allowed IN (0, 1)),
  automation_access_mode TEXT NOT NULL CHECK (automation_access_mode IN (
    'WEB_PAGE_CRAWL', 'OFFICIAL_API', 'OFFICIAL_BULK_DOWNLOAD'
  )),
  robots_access_status TEXT NOT NULL CHECK (robots_access_status IN (
    'UNKNOWN', 'ALLOWED', 'DISALLOWED', 'NOT_APPLICABLE_EVIDENCED'
  )),
  terms_evidence_json TEXT NOT NULL DEFAULT '[]',
  -- For WEB_PAGE_CRAWL this is exact /robots.txt evidence. For an explicitly
  -- reviewed official API/bulk mode it is the official automation-policy
  -- evidence supporting NOT_APPLICABLE_EVIDENCED, never a legal permission.
  robots_evidence_json TEXT NOT NULL DEFAULT '[]',
  assessment_basis TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  next_review_at TEXT NOT NULL,
  decision_sha256 TEXT NOT NULL CHECK (length(decision_sha256) = 64),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  UNIQUE (source_id, decision_sha256)
);

-- These signatures use a source-collection-specific signature domain.  A
-- rights-decision signature cannot be replayed as a collection authorization.
CREATE TABLE IF NOT EXISTS source_collection_authorization_approval (
  approval_id TEXT PRIMARY KEY,
  decision_sha256 TEXT NOT NULL CHECK (length(decision_sha256) = 64),
  envelope_sha256 TEXT NOT NULL CHECK (length(envelope_sha256) = 64),
  envelope_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE (decision_sha256, envelope_sha256)
);

CREATE TABLE IF NOT EXISTS raw_artifact_governance (
  artifact_id TEXT PRIMARY KEY REFERENCES raw_artifact(artifact_id),
  artifact_class TEXT NOT NULL DEFAULT 'QUARANTINED' CHECK (artifact_class IN (
    'QUARANTINED', 'INTERNAL_EVIDENCE', 'LEGAL_ONLY', 'PURGE_APPROVED'
  )),
  retention_class TEXT NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (retention_class IN (
    'PENDING_REVIEW', 'TRANSIENT', 'EVIDENCE', 'LEGAL_HOLD', 'PURGE'
  )),
  retain_until TEXT,
  access_scope TEXT NOT NULL DEFAULT 'INTERNAL' CHECK (access_scope IN (
    'INTERNAL', 'LEGAL_ONLY', 'NONE'
  )),
  pii_scan_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (pii_scan_status IN (
    'PENDING', 'PASS', 'REDACTED', 'FAIL'
  )),
  secret_scan_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (secret_scan_status IN (
    'PENDING', 'PASS', 'REDACTED', 'FAIL'
  )),
  redaction_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (redaction_status IN (
    'PENDING', 'NOT_REQUIRED', 'COMPLETE', 'FAILED'
  )),
  legal_hold INTEGER NOT NULL DEFAULT 0 CHECK (legal_hold IN (0, 1)),
  takedown_status TEXT NOT NULL DEFAULT 'NONE' CHECK (takedown_status IN (
    'NONE', 'REQUESTED', 'SUPPRESSED', 'PURGE_APPROVED', 'PURGED'
  )),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS quarantine_new_raw_artifact
AFTER INSERT ON raw_artifact
BEGIN
  INSERT OR IGNORE INTO raw_artifact_governance (
    artifact_id, artifact_class, retention_class, access_scope,
    pii_scan_status, secret_scan_status, redaction_status,
    legal_hold, takedown_status, created_at, updated_at
  ) VALUES (
    NEW.artifact_id, 'QUARANTINED', 'PENDING_REVIEW', 'INTERNAL',
    'PENDING', 'PENDING', 'PENDING', 0, 'NONE', NEW.fetched_at, NEW.fetched_at
  );
END;

CREATE TABLE IF NOT EXISTS legal_suppression (
  suppression_id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('SOURCE', 'OBSERVATION', 'ARTIFACT')),
  source_id TEXT REFERENCES source_registry(source_id),
  observation_id TEXT REFERENCES source_observation(observation_id),
  artifact_id TEXT REFERENCES raw_artifact(artifact_id),
  action TEXT NOT NULL CHECK (action IN (
    'SUPPRESS_PUBLIC', 'QUARANTINE_RAW', 'PURGE_REQUESTED'
  )),
  reason TEXT NOT NULL,
  contact_ref TEXT NOT NULL DEFAULT '',
  effective_at TEXT NOT NULL,
  expires_at TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (target_type = 'SOURCE' AND source_id IS NOT NULL AND observation_id IS NULL AND artifact_id IS NULL)
    OR (target_type = 'OBSERVATION' AND source_id IS NULL AND observation_id IS NOT NULL AND artifact_id IS NULL)
    OR (target_type = 'ARTIFACT' AND source_id IS NULL AND observation_id IS NULL AND artifact_id IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS rights_migration_run (
  migration_run_id TEXT PRIMARY KEY,
  policy_version TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'PARTIAL', 'COMPLETE', 'FAILED')),
  cursor_observation_id TEXT,
  examined_count INTEGER NOT NULL DEFAULT 0 CHECK (examined_count >= 0),
  assessed_count INTEGER NOT NULL DEFAULT 0 CHECK (assessed_count >= 0),
  unknown_count INTEGER NOT NULL DEFAULT 0 CHECK (unknown_count >= 0),
  suppressed_count INTEGER NOT NULL DEFAULT 0 CHECK (suppressed_count >= 0),
  notes TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_observation_source ON source_observation(source_id);
CREATE INDEX IF NOT EXISTS idx_observation_provider ON source_observation(provider_code, provider_name);
CREATE INDEX IF NOT EXISTS idx_observation_classification ON source_observation(classification);
CREATE INDEX IF NOT EXISTS idx_observation_active ON source_observation(active_in_source);
CREATE INDEX IF NOT EXISTS idx_checklist_status ON mcp_checklist(status);
CREATE INDEX IF NOT EXISTS idx_data_go_contract_staging_run
  ON data_go_api_contract_run_staging(run_id);
CREATE INDEX IF NOT EXISTS idx_data_go_contract_staging_run_api
  ON data_go_api_contract_run_staging(run_id, api_id);
CREATE INDEX IF NOT EXISTS idx_crawl_run_source ON crawl_run(source_id, started_at);
CREATE INDEX IF NOT EXISTS idx_artifact_occurrence_run
  ON raw_artifact_occurrence(run_id);
CREATE INDEX IF NOT EXISTS idx_count_reconciliation_source
  ON count_reconciliation(epoch_id, source_id, status);
CREATE INDEX IF NOT EXISTS idx_snapshot_difference_pair
  ON snapshot_difference_review(left_run_id, right_run_id, status);
CREATE INDEX IF NOT EXISTS idx_source_discovery_pass_epoch
  ON source_discovery_pass(epoch_id, method_family, finished_at);
CREATE INDEX IF NOT EXISTS idx_source_discovery_finding_source
  ON source_discovery_finding(canonical_source_id, disposition);
CREATE INDEX IF NOT EXISTS idx_source_universe_comparison_epoch
  ON source_universe_comparison(epoch_id, status, compared_at);
CREATE INDEX IF NOT EXISTS idx_source_discovery_repeat_epoch
  ON source_discovery_repeat_comparison(epoch_id, method_family, compared_at);
CREATE INDEX IF NOT EXISTS idx_provider_source_review_status
  ON provider_source_review(epoch_id, review_status, provider_code);
CREATE INDEX IF NOT EXISTS idx_source_rights_policy_lookup
  ON source_rights_policy(source_id, record_type, raw_license_sha256, enabled);
CREATE INDEX IF NOT EXISTS idx_observation_rights_status
  ON observation_rights_assessment(rights_status, recommendation_eligible, next_review_at);
CREATE INDEX IF NOT EXISTS idx_legal_rights_approval_decision
  ON legal_rights_approval(decision_sha256, approval_id);
CREATE INDEX IF NOT EXISTS idx_source_collection_authorization_lookup
  ON source_collection_authorization(source_id, enabled, next_review_at);
CREATE INDEX IF NOT EXISTS idx_source_collection_authorization_approval
  ON source_collection_authorization_approval(decision_sha256, approval_id);
CREATE INDEX IF NOT EXISTS idx_raw_artifact_governance_queue
  ON raw_artifact_governance(pii_scan_status, secret_scan_status, takedown_status);
CREATE INDEX IF NOT EXISTS idx_legal_suppression_active
  ON legal_suppression(active, target_type, effective_at);
