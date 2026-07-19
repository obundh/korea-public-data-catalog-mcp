import {
  redtableSha256,
  type RedtablePortalArtifacts,
} from "../../scripts/inventory/redtable-collector-lib.js";
import {
  REDTABLE_PORTAL_CONTRACTS,
  type RedtablePortalContract,
  type RedtableSourceId,
} from "../../scripts/inventory/redtable-static-contracts.js";

export const FROZEN_REDTABLE_OPERATION_COUNTS: Readonly<
  Record<RedtableSourceId, number>
> = {
  "redtable-busan-7beach": 13,
  "redtable-busan-food": 13,
  "redtable-gwangju": 13,
  "redtable-gyeongnam-mice": 14,
  "redtable-gyeongnam": 13,
  "redtable-incheon": 17,
  "redtable-jeonnam": 17,
  "redtable-seoul": 13,
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function buildFrozenRedtableLanding(
  contract: RedtablePortalContract,
): string {
  const operationRows = contract.operations
    .map(
      (operation, index) =>
        `<tr><td>${index + 1}</td><td>${escapeHtml(operation.title)}</td><td>${escapeHtml(operation.path)}</td><td>${escapeHtml(operation.description)}</td></tr>`,
    )
    .join("");
  return `<!doctype html>
<html lang="ko"><head><meta charset="UTF-8"><title>OPEN API</title></head>
<body>
  <a href="${escapeHtml(contract.landing_url)}"></a>
  <a href="${escapeHtml(new URL("/register", contract.landing_url).toString())}">API TOKEN 발급신청</a>
  <p>본 서비스는 ${escapeHtml(contract.provider)}에서 제공하는 ${escapeHtml(contract.service_title)}사용을 위한 안내 및 토큰발급 서비스를 제공합니다.</p>
  <a href="${escapeHtml(new URL(contract.documentation_url).pathname)}">OPEN API 정의서 다운로드</a>
  <table class="table table-sm table-bordered">
    <tr><th>API 서비스 정보</th><th>API명(국문)</th><td>${escapeHtml(contract.service_title)}</td></tr>
    <tr><th>API설명</th><td>${escapeHtml(contract.service_description)}</td></tr>
    <tr><th>API 서비스 보안 적용 기술 수준</th><th>서비스 인증/권한</th><td>서비스 Key (전용Token발급) <a href="${escapeHtml(new URL("/register", contract.landing_url).toString())}">토큰발급</a></td></tr>
    <tr><th>메시지 레벨 암호화</th><td>해당없음</td></tr>
    <tr><th>전송 레벨 암호화</th><td>SSL</td></tr>
    <tr><th>인터페이스 표준</th><td>REST(GET)</td></tr>
    <tr><th>교환데이터 표준</th><td>JSON</td></tr>
    <tr><th>API 서비스 배포정보</th><th>서비스 URL</th><td>${escapeHtml(contract.landing_url.slice(0, -1))}</td></tr>
    <tr><th>서비스버전</th><td>1.0</td></tr>
    <tr><th>메세지교환유형</th><td>Request-Response</td></tr>
  </table>
  <table class="table table-sm table-bordered mt-4">
    <tr><th>No.</th><th>API명(국문)</th><th>API URL</th><th>상세기능명</th></tr>
    ${operationRows}
  </table>
</body></html>`;
}

export function frozenRedtableFixtureUniverse(): {
  contracts: RedtablePortalContract[];
  artifacts: Record<RedtableSourceId, RedtablePortalArtifacts>;
} {
  const contracts = REDTABLE_PORTAL_CONTRACTS.map((contract) => {
    const pdf = new TextEncoder().encode(
      `%PDF-1.7\n% frozen official-definition fixture for ${contract.source_id}\n`,
    );
    return {
      ...contract,
      documentation_sha256: redtableSha256(pdf),
      operations: contract.operations.map((operation) => ({ ...operation })),
    };
  });
  const artifacts = {} as Record<RedtableSourceId, RedtablePortalArtifacts>;
  for (const contract of contracts) {
    artifacts[contract.source_id] = {
      landing_html: buildFrozenRedtableLanding(contract),
      documentation_pdf: new TextEncoder().encode(
        `%PDF-1.7\n% frozen official-definition fixture for ${contract.source_id}\n`,
      ),
    };
  }
  return { contracts, artifacts };
}
