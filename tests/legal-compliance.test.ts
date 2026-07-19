import assert from "node:assert/strict";
import test from "node:test";

import {
  assessPublicDataRights,
  assessPublicMetadataPrivacy,
  legalReviewBlockers,
  potentialPersonalDataFields,
  sanitizePublicText,
} from "../src/legal-compliance.js";

const base = {
  officialOwner: "행정안전부",
  officialUrl: "https://www.data.go.kr/data/15000000/fileData.do",
  sourceBaseUrl: "https://www.data.go.kr/",
  checkedAt: "2026-07-19T00:00:00.000Z",
};

test("공공누리와 공공데이터포털 이용조건을 상업 서비스 기준으로 보수적으로 분류한다", () => {
  const cases = [
    ["공공저작물 : 자유이용 (제 0유형)", "KOGL_TYPE_0", true, true, "FULL_METADATA"],
    ["공공저작물 : 출처표시 (제 1유형)", "KOGL_TYPE_1", true, true, "FULL_METADATA"],
    ["공공저작물 : 출처표시, 상업적 이용금지 (제 2유형)", "KOGL_TYPE_2", false, true, "FACTUAL_METADATA_AND_OFFICIAL_LINK"],
    ["공공저작물 : 출처표시, 변경금지 (제 3유형)", "KOGL_TYPE_3", true, false, "FACTUAL_METADATA_AND_OFFICIAL_LINK"],
    ["공공저작물 : 출처표시, 상업적 이용금지, 변경금지 (제 4유형)", "KOGL_TYPE_4", false, false, "FACTUAL_METADATA_AND_OFFICIAL_LINK"],
    ["이용허락범위 제한 없음", "PUBLIC_DATA_UNRESTRICTED", true, true, "FULL_METADATA"],
  ] as const;
  for (const [rawLicense, type, commercial, modification, scope] of cases) {
    const assessment = assessPublicDataRights({
      ...base,
      rawLicense,
      verifiedTermsEvidence: true,
    });
    assert.equal(assessment.license_type, type);
    assert.equal(assessment.commercial_use_allowed, commercial);
    assert.equal(assessment.modification_allowed, modification);
    assert.equal(assessment.public_disclosure_scope, scope);
    assert.match(assessment.attribution_text, /행정안전부/u);
  }
});

test("제3자 권리, 미기재, AI 학습 전용 표시는 자동 이용허락으로 승격하지 않는다", () => {
  const thirdParty = assessPublicDataRights({
    ...base,
    rawLicense: "제3자 권리 포함 : 저작권 표시/공공저작물 : 출처표시 (제 1유형)",
  });
  assert.equal(thirdParty.license_status, "THIRD_PARTY_REVIEW");
  assert.equal(thirdParty.commercial_use_allowed, null);
  assert.deepEqual(legalReviewBlockers(thirdParty), ["THIRD_PARTY_RIGHTS_REVIEW_REQUIRED"]);

  const missing = assessPublicDataRights({ ...base, rawLicense: null });
  assert.equal(missing.license_status, "NOT_STATED");
  assert.equal(missing.public_disclosure_scope, "FACTUAL_METADATA_AND_OFFICIAL_LINK");
  assert.deepEqual(legalReviewBlockers(missing), ["LICENSE_NOT_STATED"]);

  const aiOnly = assessPublicDataRights({ ...base, rawLicense: "인공지능 학습용" });
  assert.equal(aiOnly.license_type, "AI_TRAINING_ONLY");
  assert.equal(aiOnly.ai_training_only, true);
  assert.deepEqual(legalReviewBlockers(aiOnly), [
    "LICENSE_MANUAL_REVIEW_REQUIRED",
    "AI_TRAINING_LICENSE_NOT_MCP_REDISTRIBUTION_LICENSE",
  ]);

  const aiAddendum = assessPublicDataRights({
    ...base,
    rawLicense: "공공저작물 : 자유이용 (제 0유형)/인공지능 학습용",
    verifiedTermsEvidence: true,
    termsEvidenceUrl: "https://www.kogl.or.kr/info/license.do",
  });
  assert.equal(aiAddendum.license_type, "KOGL_TYPE_0");
  assert.equal(aiAddendum.ai_training_addendum, true);
  assert.equal(aiAddendum.license_status, "MANUAL_REVIEW");
  assert.equal(aiAddendum.recommendation_eligible, false);
  assert.ok(
    legalReviewBlockers(aiAddendum).includes(
      "AI_TRAINING_LICENSE_NOT_MCP_REDISTRIBUTION_LICENSE",
    ),
  );
});

test("공개 텍스트의 연락처, 주민번호, 담당자명과 인증정보를 결정적으로 제거한다", () => {
  const result = sanitizePublicText(
    "담당자: 홍길동, test@example.kr, 010-1234-5678, 900101-1234567, " +
      "serviceKey=real-secret authKey={credential} Bearer abcdefghijklmnop",
  );
  assert.doesNotMatch(result.value, /홍길동|test@example|010-1234|900101|real-secret|abcdefghijklmnop/u);
  assert.match(result.value, /serviceKey=\{credential\}/u);
  assert.match(result.value, /authKey=\{credential\}/u);
  assert.deepEqual(result.findings, [
    "CREDENTIAL",
    "EMAIL",
    "LABELED_PERSON_NAME",
    "PHONE",
    "RESIDENT_REGISTRATION_NUMBER",
  ]);
  assert.deepEqual(sanitizePublicText(result.value), {
    value: result.value,
    findings: [],
  });
});

test("필드명은 실제 행을 수집하지 않고 개인정보 가능성 경고로만 분류한다", () => {
  const fields = potentialPersonalDataFields(["행정동코드", "환자성명", "email", "기준연도"]);
  assert.deepEqual(fields, ["email", "환자성명"]);
  const text = sanitizePublicText("공식 데이터셋");
  const privacy = assessPublicMetadataPrivacy({ sanitizedTexts: [text], fieldNames: fields });
  assert.equal(privacy.actual_data_values_collected, false);
  assert.equal(privacy.public_text_status, "NOT_DETECTED");
  assert.deepEqual(privacy.potential_personal_data_fields, ["email", "환자성명"]);
});
