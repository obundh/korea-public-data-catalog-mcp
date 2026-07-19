export const LEGAL_POLICY_VERSION = "kr-public-data-legal-policy-v1";

export type PublicLicenseType =
  | "KOGL_TYPE_0"
  | "KOGL_TYPE_1"
  | "KOGL_TYPE_2"
  | "KOGL_TYPE_3"
  | "KOGL_TYPE_4"
  | "PUBLIC_DATA_UNRESTRICTED"
  | "AI_TRAINING_ONLY"
  | "SOURCE_SPECIFIC_UNREVIEWED"
  | "NOT_STATED";

export type RightsReviewStatus =
  | "VERIFIED"
  | "CONDITIONAL"
  | "THIRD_PARTY_REVIEW"
  | "MANUAL_REVIEW"
  | "NOT_STATED";

export type PublicDisclosureScope =
  | "FULL_METADATA"
  | "FACTUAL_METADATA_AND_OFFICIAL_LINK";

export interface PublicDataRightsAssessment {
  policy_version: typeof LEGAL_POLICY_VERSION;
  license_status: RightsReviewStatus;
  license_type: PublicLicenseType;
  raw_license: string | null;
  license_evidence_url: string | null;
  license_checked_at: string | null;
  attribution_required: true;
  attribution_text: string;
  commercial_use_allowed: boolean | null;
  modification_allowed: boolean | null;
  ai_training_addendum: boolean;
  ai_training_only: boolean;
  third_party_rights_status: "NOT_STATED" | "PRESENT";
  public_disclosure_scope: PublicDisclosureScope;
  provider_confirmation_required: boolean;
  verified_terms_evidence: boolean;
  recommendation_eligible: boolean;
  actual_data_values_collected: false;
}

export type SensitiveTextFinding =
  | "EMAIL"
  | "PHONE"
  | "RESIDENT_REGISTRATION_NUMBER"
  | "FOREIGN_REGISTRATION_NUMBER"
  | "PASSPORT_NUMBER"
  | "IP_ADDRESS"
  | "DEVICE_IDENTIFIER"
  | "LABELED_PERSON_NAME"
  | "CREDENTIAL";

export interface SanitizedPublicText {
  value: string;
  findings: SensitiveTextFinding[];
}

export interface PublicMetadataPrivacyAssessment {
  policy_version: typeof LEGAL_POLICY_VERSION;
  actual_data_values_collected: false;
  public_text_status: "NOT_DETECTED" | "REDACTED";
  redaction_categories: SensitiveTextFinding[];
  potential_personal_data_fields: string[];
}

function cleanNullable(value: string | null | undefined): string | null {
  const cleaned = value?.normalize("NFKC").trim();
  return cleaned ? cleaned : null;
}

function koglType(license: string): 0 | 1 | 2 | 3 | 4 | null {
  const match = license.match(/제\s*([0-4])\s*유형/u) ??
    license.match(/(?:^|[^0-9])([0-4])\s*유형/u);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return value === 0 || value === 1 || value === 2 || value === 3 || value === 4
    ? value
    : null;
}

function booleanUseConditions(type: PublicLicenseType): {
  commercial: boolean | null;
  modification: boolean | null;
} {
  switch (type) {
    case "KOGL_TYPE_0":
    case "KOGL_TYPE_1":
    case "PUBLIC_DATA_UNRESTRICTED":
      return { commercial: true, modification: true };
    case "KOGL_TYPE_2":
      return { commercial: false, modification: true };
    case "KOGL_TYPE_3":
      return { commercial: true, modification: false };
    case "KOGL_TYPE_4":
      return { commercial: false, modification: false };
    default:
      return { commercial: null, modification: null };
  }
}

function publicLicenseType(rawLicense: string | null): PublicLicenseType {
  if (rawLicense === null) return "NOT_STATED";
  const type = koglType(rawLicense);
  if (type !== null) return `KOGL_TYPE_${type}`;
  if (/이용허락범위\s*제한\s*없음/u.test(rawLicense)) {
    return "PUBLIC_DATA_UNRESTRICTED";
  }
  if (/인공지능\s*학습용/u.test(rawLicense)) return "AI_TRAINING_ONLY";
  return "SOURCE_SPECIFIC_UNREVIEWED";
}

export function assessPublicDataRights(input: {
  rawLicense: string | null | undefined;
  officialOwner: string;
  officialUrl: string | null | undefined;
  sourceBaseUrl: string;
  checkedAt?: string | null;
  verifiedTermsEvidence?: boolean;
  termsEvidenceUrl?: string | null;
  aiMcpRedistributionReviewed?: boolean;
}): PublicDataRightsAssessment {
  const rawLicense = cleanNullable(input.rawLicense);
  const type = publicLicenseType(rawLicense);
  const hasThirdPartyRights = rawLicense !== null && /제\s*3자\s*권리/u.test(rawLicense);
  const aiTrainingAddendum = rawLicense !== null && /인공지능\s*학습용/u.test(rawLicense);
  const aiMcpRedistributionReviewed = input.aiMcpRedistributionReviewed === true;
  const verifiedTermsEvidence = input.verifiedTermsEvidence === true;
  const conditions = booleanUseConditions(type);
  const verifiedBase = new Set<PublicLicenseType>([
    "KOGL_TYPE_0",
    "KOGL_TYPE_1",
    "PUBLIC_DATA_UNRESTRICTED",
  ]).has(type);
  const conditionalBase = new Set<PublicLicenseType>([
    "KOGL_TYPE_2",
    "KOGL_TYPE_3",
    "KOGL_TYPE_4",
  ]).has(type);
  const status: RightsReviewStatus = hasThirdPartyRights
    ? "THIRD_PARTY_REVIEW"
    : aiTrainingAddendum && !aiMcpRedistributionReviewed
      ? "MANUAL_REVIEW"
      : verifiedBase && verifiedTermsEvidence
        ? "VERIFIED"
        : conditionalBase && verifiedTermsEvidence
          ? "CONDITIONAL"
          : type === "NOT_STATED"
            ? "NOT_STATED"
            : "MANUAL_REVIEW";
  const officialUrl = cleanNullable(input.officialUrl) ?? cleanNullable(input.sourceBaseUrl);
  const termsEvidenceUrl = verifiedTermsEvidence
    ? cleanNullable(input.termsEvidenceUrl)
    : null;
  const owner = cleanNullable(input.officialOwner) ?? "제공기관 미확인";
  const fullMetadata = status === "VERIFIED";
  return {
    policy_version: LEGAL_POLICY_VERSION,
    license_status: status,
    license_type: type,
    raw_license: rawLicense,
    license_evidence_url: termsEvidenceUrl,
    license_checked_at: cleanNullable(input.checkedAt),
    // Project policy requires attribution even where KOGL type 0 does not.
    attribution_required: true,
    attribution_text: `출처: ${owner}${officialUrl ? ` (${officialUrl})` : ""}`,
    commercial_use_allowed: hasThirdPartyRights ? null : conditions.commercial,
    modification_allowed: hasThirdPartyRights ? null : conditions.modification,
    ai_training_addendum: aiTrainingAddendum,
    ai_training_only: type === "AI_TRAINING_ONLY",
    third_party_rights_status: hasThirdPartyRights ? "PRESENT" : "NOT_STATED",
    public_disclosure_scope: fullMetadata
      ? "FULL_METADATA"
      : "FACTUAL_METADATA_AND_OFFICIAL_LINK",
    provider_confirmation_required: !fullMetadata,
    verified_terms_evidence: verifiedTermsEvidence,
    recommendation_eligible: status === "VERIFIED",
    actual_data_values_collected: false,
  };
}

function addFinding(
  findings: Set<SensitiveTextFinding>,
  finding: SensitiveTextFinding,
): string {
  findings.add(finding);
  return `[REDACTED_${finding}]`;
}

export function sanitizePublicText(value: string): SanitizedPublicText {
  const findings = new Set<SensitiveTextFinding>();
  let sanitized = value.normalize("NFKC");
  sanitized = sanitized.replace(
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu,
    () => addFinding(findings, "EMAIL"),
  );
  sanitized = sanitized.replace(
    /\b\d{6}[- ]?[1-4]\d{6}\b/gu,
    () => addFinding(findings, "RESIDENT_REGISTRATION_NUMBER"),
  );
  sanitized = sanitized.replace(
    /\b\d{6}[- ]?[5-8]\d{6}\b/gu,
    () => addFinding(findings, "FOREIGN_REGISTRATION_NUMBER"),
  );
  sanitized = sanitized.replace(
    /\b(?:passport|passport[_ -]?no|passport[_ -]?number|여권(?:번호)?)\s*[:=]?\s*[A-Z][A-Z0-9]{7,8}\b/giu,
    () => addFinding(findings, "PASSPORT_NUMBER"),
  );
  sanitized = sanitized.replace(
    /\b(?:01[016789]|0(?:2|[3-6]\d))[- ]\d{3,4}[- ]\d{4}\b/gu,
    () => addFinding(findings, "PHONE"),
  );
  sanitized = sanitized.replace(
    /((?:담당자|책임자|작성자|저작권자|연락처명)\s*[:：]?\s*)[가-힣]{2,4}/gu,
    (_match, prefix: string) => `${prefix}${addFinding(findings, "LABELED_PERSON_NAME")}`,
  );
  sanitized = sanitized.replace(
    /\b(serviceKey|authKey|apiKey|access[_-]?token|client[_-]?secret)(\s*[=:]\s*)([^\s&"'<>]+)/giu,
    (_match, name: string, separator: string, credential: string) => {
      if (/^(?:\{credential\}|%7Bcredential%7D)$/iu.test(credential)) {
        return `${name}${separator}{credential}`;
      }
      findings.add("CREDENTIAL");
      return `${name}${separator}{credential}`;
    },
  );
  sanitized = sanitized.replace(
    /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gu,
    () => {
      findings.add("CREDENTIAL");
      return "Bearer {credential}";
    },
  );
  sanitized = sanitized.replace(
    /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/gu,
    () => addFinding(findings, "CREDENTIAL"),
  );
  sanitized = sanitized.replace(
    /\b(?:set-cookie|cookie|session(?:id)?|refresh[_-]?token)(\s*[=:]\s*)([^\s;,"'<>]+)/giu,
    (_match, separator: string, credential: string) => {
      if (/^(?:\{credential\}|%7Bcredential%7D)$/iu.test(credential)) {
        return `cookie${separator}{credential}`;
      }
      findings.add("CREDENTIAL");
      return `cookie${separator}{credential}`;
    },
  );
  sanitized = sanitized.replace(
    /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/gu,
    () => addFinding(findings, "IP_ADDRESS"),
  );
  sanitized = sanitized.replace(
    /\b(?:[0-9A-F]{2}[:-]){5}[0-9A-F]{2}\b/giu,
    () => addFinding(findings, "DEVICE_IDENTIFIER"),
  );
  sanitized = sanitized.replace(
    /\b[0-9A-F]{8}-[0-9A-F]{4}-[1-5][0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\b/giu,
    () => addFinding(findings, "DEVICE_IDENTIFIER"),
  );
  return {
    value: sanitized,
    findings: [...findings].sort(),
  };
}

const PERSONAL_DATA_FIELD =
  /(?:주민|외국인|성명|이름|전화|휴대|이메일|전자우편|주소|생년|생일|계좌|카드|여권|운전면허|차량번호|건강|질병|환자|보호자|장애|유전|생체|홍채|지문|얼굴|종교|정치|노조|성생활|성적지향|위치|좌표|위도|경도|GPS|IP주소|MAC주소|기기식별|단말식별|resident|foreigner|alien|name|phone|mobile|e-?mail|address|birth|account|card|passport|driver.?licen[cs]e|vehicle.?plate|health|patient|disability|genetic|biometric|fingerprint|face.?id|religion|politic|union|sexual|geolocation|location|latitude|longitude|coordinates?|gps|ip.?address|mac.?address|device.?id|advertising.?id|imei|imsi)/iu;

export function potentialPersonalDataFields(fieldNames: readonly string[]): string[] {
  return [...new Set(fieldNames.filter((name) => PERSONAL_DATA_FIELD.test(name.normalize("NFKC"))))]
    .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}

export function legalReviewBlockers(
  rights: PublicDataRightsAssessment,
): string[] {
  const blockers: string[] = [];
  if (rights.license_status === "NOT_STATED") blockers.push("LICENSE_NOT_STATED");
  if (rights.license_status === "MANUAL_REVIEW") blockers.push("LICENSE_MANUAL_REVIEW_REQUIRED");
  if (rights.license_status === "CONDITIONAL") blockers.push("LICENSE_CONDITION_REVIEW_REQUIRED");
  if (rights.license_status === "THIRD_PARTY_REVIEW") {
    blockers.push("THIRD_PARTY_RIGHTS_REVIEW_REQUIRED");
  }
  if (rights.ai_training_addendum && rights.license_status !== "VERIFIED") {
    blockers.push("AI_TRAINING_LICENSE_NOT_MCP_REDISTRIBUTION_LICENSE");
  }
  return blockers;
}

export function assessPublicMetadataPrivacy(input: {
  sanitizedTexts: readonly SanitizedPublicText[];
  fieldNames: readonly string[];
}): PublicMetadataPrivacyAssessment {
  const redactions = [...new Set(input.sanitizedTexts.flatMap((item) => item.findings))]
    .sort();
  return {
    policy_version: LEGAL_POLICY_VERSION,
    actual_data_values_collected: false,
    public_text_status: redactions.length > 0 ? "REDACTED" : "NOT_DETECTED",
    redaction_categories: redactions,
    potential_personal_data_fields: potentialPersonalDataFields(input.fieldNames),
  };
}
