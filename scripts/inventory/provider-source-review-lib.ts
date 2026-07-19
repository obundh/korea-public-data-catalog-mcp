import { normalizeDiscoveryUrl } from "./source-universe-lib.js";

export const terminalProviderReviewStatuses = [
  "SEPARATE_SOURCE_REGISTERED",
  "NATIONAL_CATALOG_ONLY_EVIDENCED",
  "PROVIDER_ALIAS",
  "OUT_OF_SCOPE",
] as const;

export type TerminalProviderReviewStatus =
  (typeof terminalProviderReviewStatuses)[number];

export interface ProviderReviewEvidence {
  official_url: string;
  rationale: string;
}

export interface ProviderReviewDecision {
  provider_code: string;
  review_status: TerminalProviderReviewStatus;
  canonical_source_ids: string[];
  evidence: ProviderReviewEvidence[];
}

export interface ProviderReviewDecisionFile {
  version: "provider-source-review-decisions-v1";
  epoch_id: string;
  basis_run_id: string;
  decisions: ProviderReviewDecision[];
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

export function parseProviderReviewDecisionFile(
  value: unknown,
): ProviderReviewDecisionFile {
  const root = record(value, "decision file");
  if (root.version !== "provider-source-review-decisions-v1") {
    throw new Error("Unsupported provider review decision-file version");
  }
  if (!Array.isArray(root.decisions)) {
    throw new Error("decisions must be an array");
  }
  const providerCodes = new Set<string>();
  const decisions = root.decisions.map((rawDecision, index) => {
    const decision = record(rawDecision, `decisions[${index}]`);
    const providerCode = text(
      decision.provider_code,
      `decisions[${index}].provider_code`,
    );
    if (providerCodes.has(providerCode)) {
      throw new Error(`Duplicate provider_code decision: ${providerCode}`);
    }
    providerCodes.add(providerCode);
    const reviewStatus = text(
      decision.review_status,
      `decisions[${index}].review_status`,
    );
    if (
      !terminalProviderReviewStatuses.includes(
        reviewStatus as TerminalProviderReviewStatus,
      )
    ) {
      throw new Error(`Unsupported terminal review status: ${reviewStatus}`);
    }
    if (!Array.isArray(decision.canonical_source_ids)) {
      throw new Error(
        `decisions[${index}].canonical_source_ids must be an array`,
      );
    }
    const canonicalSourceIds = [
      ...new Set(
        decision.canonical_source_ids.map((sourceId, sourceIndex) =>
          text(
            sourceId,
            `decisions[${index}].canonical_source_ids[${sourceIndex}]`,
          ),
        ),
      ),
    ].sort();
    if (
      reviewStatus === "SEPARATE_SOURCE_REGISTERED" &&
      canonicalSourceIds.length === 0
    ) {
      throw new Error(
        `Provider ${providerCode} needs a canonical source for SEPARATE_SOURCE_REGISTERED`,
      );
    }
    if (!Array.isArray(decision.evidence) || decision.evidence.length === 0) {
      throw new Error(`Provider ${providerCode} needs official evidence`);
    }
    const evidence = decision.evidence.map((rawEvidence, evidenceIndex) => {
      const item = record(
        rawEvidence,
        `decisions[${index}].evidence[${evidenceIndex}]`,
      );
      return {
        official_url: normalizeDiscoveryUrl(
          text(
            item.official_url,
            `decisions[${index}].evidence[${evidenceIndex}].official_url`,
          ),
        ),
        rationale: text(
          item.rationale,
          `decisions[${index}].evidence[${evidenceIndex}].rationale`,
        ),
      };
    });
    return {
      provider_code: providerCode,
      review_status: reviewStatus as TerminalProviderReviewStatus,
      canonical_source_ids: canonicalSourceIds,
      evidence,
    };
  });
  return {
    version: "provider-source-review-decisions-v1",
    epoch_id: text(root.epoch_id, "epoch_id"),
    basis_run_id: text(root.basis_run_id, "basis_run_id"),
    decisions,
  };
}
