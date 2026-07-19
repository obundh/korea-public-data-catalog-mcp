import assert from "node:assert/strict";
import test from "node:test";

import { strToU8, zipSync } from "fflate";

import {
  canonicalizeDartPayload,
  normalizeDartTitle,
  parseApiCatalogPage,
  parseBulkFinancialManifest,
  parseBulkNoteManifest,
  parseCorpCodeArchive,
  parseCorpCodeXml,
  parseFilingPage,
  parseGuideDetail,
  parseGuideIndex,
  redactDartSecrets,
  sanitizeDartUrl,
} from "../scripts/inventory/crawl-open-dart.js";

test("API 소개 목록의 공식 합계와 publication id를 분리해 읽는다", () => {
  const parsed = parseApiCatalogPage(
    `<html><body><div>[총 83건]</div><ul>
      <li class="no">1</li>
      <li class="tit"><form action="/intro/infoApiListDetail.do">
        <input name="nttId" value="4138"><a>다중회사 주요 재무지표</a>
      </form></li>
      <li class="date">2023-11-17</li><li class="number">33,602</li>
    </ul></body></html>`,
    1,
  );
  assert.equal(parsed.reportedTotal, 83);
  assert.equal(parsed.entries[0]?.publicationId, "4138");
  assert.equal(parsed.entries[0]?.views, 33_602);
});

test("개발가이드 index와 detail에서 operation·endpoint·인자를 읽는다", () => {
  const operations = parseGuideIndex(
    `<h3>공시정보 목록</h3><table><tbody><tr>
      <td>4</td><td>고유번호</td><td>회사 고유번호 파일</td>
      <td><a href="/guide/detail.do?apiGrpCd=DS001&amp;apiId=2019018">바로가기</a></td>
    </tr></tbody></table>`,
    "DS001",
  );
  assert.deepEqual(
    { id: operations[0]?.apiId, title: operations[0]?.title },
    { id: "2019018", title: "고유번호" },
  );

  const detail = parseGuideDetail(
    `<h5>기본 정보</h5><table><tr><th>메서드</th><th>요청URL</th><th>인코딩</th><th>출력포멧</th></tr>
      <tr><td>GET</td><td>https://opendart.fss.or.kr/api/corpCode.xml</td><td>UTF-8</td><td>Zip FILE (binary)</td></tr></table>
     <h5>요청 인자</h5><table><tr><th>요청키</th><th>명칭</th><th>타입</th><th>필수여부</th><th>값설명</th></tr>
      <tr><td>crtfc_key</td><td>API 인증키</td><td>STRING(40)</td><td>Y</td><td>발급 키</td></tr></table>
     <h5>응답 결과</h5><table><tr><th>응답키</th><th>명칭</th><th>출력설명</th></tr>
      <tr><td>corp_code</td><td>고유번호</td><td>8자리</td></tr></table>`,
  );
  assert.equal(detail.endpoints[0]?.outputFormat, "Zip FILE (binary)");
  assert.equal(detail.requestFields[0]?.required, "Y");
  assert.equal(detail.responseFields[0]?.key, "corp_code");
});

test("재무제표와 XBRL 주석 일괄파일을 concrete distribution으로 파싱한다", () => {
  const financial = parseBulkFinancialManifest(
    `<table><tbody><tr><td>2025</td><td>2026-07-11</td><td>사업보고서</td><td>
      <a title="재무상태표 다운로드" onclick="download_ext002('2025','FY', 'BS', '2025_4Q_BS_1.zip'); return false;">다운로드</a>
    </td></tr></tbody></table>`,
  );
  assert.equal(financial[0]?.roleCode, "BS");
  assert.equal(financial[0]?.fileName, "2025_4Q_BS_1.zip");
  assert.match(financial[0]?.downloadUrl ?? "", /downloadFnlttZip\.do/);

  const notes = parseBulkNoteManifest(
    `<table><tbody><tr><td>2025</td><td>2026-07-02</td><td>1분기보고서</td><td>
      <a href="/xbrlNote/2025_1Q_1.zip" title="주석 다운로드">다운로드</a>
    </td></tr></tbody></table>`,
  );
  assert.equal(notes[0]?.reportCode, "1Q");
  assert.equal(notes[0]?.downloadUrl, "https://opendart.fss.or.kr/xbrlNote/2025_1Q_1.zip");
});

test("corpCode ZIP/XML의 회사 고유번호를 전수 파싱하고 중복을 감사한다", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><result>
    <list><corp_code>00126380</corp_code><corp_name>삼성전자</corp_name><corp_eng_name>Samsung Electronics</corp_eng_name><stock_code>005930</stock_code><modify_date>20260101</modify_date></list>
    <list><corp_code>00126380</corp_code><corp_name>삼성전자</corp_name><corp_eng_name>Samsung Electronics</corp_eng_name><stock_code>005930</stock_code><modify_date>20260101</modify_date></list>
  </result>`;
  const archive = zipSync({ "CORPCODE.xml": strToU8(xml) });
  const parsed = parseCorpCodeArchive(archive);
  assert.equal(parsed.audit.inputRows, 2);
  assert.equal(parsed.audit.uniqueRows.length, 1);
  assert.equal(parsed.audit.exactDuplicates, 1);
  assert.equal(parsed.audit.reconciled, true);

  const conflict = parseCorpCodeXml(
    `<result><list><corp_code>00126380</corp_code><corp_name>A</corp_name><corp_eng_name>A</corp_eng_name><stock_code></stock_code><modify_date>20260101</modify_date></list>
     <list><corp_code>00126380</corp_code><corp_name>B</corp_name><corp_eng_name>B</corp_eng_name><stock_code></stock_code><modify_date>20260101</modify_date></list></result>`,
  );
  assert.equal(conflict.reconciled, false);
  assert.deepEqual(conflict.conflictingCorpCodes, ["00126380"]);
});

test("공시 manifest 페이지 합계와 원문 접근키를 보존한다", () => {
  const parsed = parseFilingPage(
    JSON.stringify({
      status: "000",
      message: "정상",
      page_no: 1,
      page_count: 100,
      total_count: 1,
      total_page: 1,
      list: [
        {
          corp_code: "00126380",
          corp_name: "삼성전자",
          stock_code: "005930",
          corp_cls: "Y",
          report_nm: "사업보고서",
          rcept_no: "20260331000001",
          flr_nm: "삼성전자",
          rcept_dt: "20260331",
          rm: "",
        },
      ],
    }),
  );
  assert.equal(parsed.totalCount, 1);
  assert.equal(parsed.rows[0]?.receiptNumber, "20260331000001");
  const empty = parseFilingPage(JSON.stringify({ status: "013", message: "조회된 데이터가 없습니다." }));
  assert.equal(empty.totalCount, 0);
});

test("API 키는 URL·오류·canonical payload 어디에도 평문으로 남기지 않는다", () => {
  const secret = "A".repeat(40);
  const url = `https://opendart.fss.or.kr/api/list.json?crtfc_key=${secret}&page_no=1`;
  assert.doesNotMatch(sanitizeDartUrl(url), new RegExp(secret));
  assert.doesNotMatch(redactDartSecrets(`request failed: ${url} ${secret}`, secret), new RegExp(secret));
  assert.equal(normalizeDartTitle("임원ㆍ주요주주 소유보고"), normalizeDartTitle("임원·주요주주 소유보고"));
  assert.equal(
    JSON.stringify(canonicalizeDartPayload({ b: 2, a: { d: 4, c: 3 } })),
    JSON.stringify(canonicalizeDartPayload({ a: { c: 3, d: 4 }, b: 2 })),
  );
});
