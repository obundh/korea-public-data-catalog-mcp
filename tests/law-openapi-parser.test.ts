import assert from "node:assert/strict";
import test from "node:test";

import { parseLawRequestParameterGroups } from "../scripts/inventory/law-openapi-lib.js";

interface FixtureGroup {
  urlTarget?: string;
  tableTarget: string;
  extraParameters: string[];
}

function parameterTable(group: FixtureGroup): string {
  return `<dt>요청 변수 (request parameter)</dt>
    <dd><table>
      <tr><th>요청변수</th><th>값</th><th>설명</th></tr>
      <tr><td>OC</td><td>string(필수)</td><td>신청한 API인증값</td></tr>
      <tr><td>target</td><td>${group.tableTarget}</td><td>서비스 대상</td></tr>
      ${group.extraParameters
        .map(
          (name) =>
            `<tr><td>${name}</td><td>string</td><td>${name} 설명</td></tr>`,
        )
        .join("\n")}
    </table></dd>
    <dt>출력 결과 필드(response field)</dt><dd></dd>`;
}

function guide(groups: FixtureGroup[]): string {
  return `<div class="guide_area"><dl>${groups
    .map(
      (group) =>
        `${
          group.urlTarget === undefined
            ? ""
            : `<dt>- 요청 URL : http://www.law.go.kr/DRF/lawSearch.do?target=${group.urlTarget}</dt><dd></dd>`
        }${parameterTable(group)}`,
    )
    .join("\n")}</dl></div>`;
}

test("preserves three target-specific parameter tables from one guide", () => {
  const groups = parseLawRequestParameterGroups(
    guide([
      {
        urlTarget: "lnkLs",
        tableTarget: "string : lnkLs(필수)",
        extraParameters: ["query", "display"],
      },
      {
        urlTarget: "lnkLsOrdJo",
        tableTarget: "string : lnkLsOrdJo(필수)",
        extraParameters: ["query", "JO", "JOBR"],
      },
      {
        urlTarget: "lnkDep",
        tableTarget: "string : lnkDep(필수)",
        extraParameters: ["org"],
      },
    ]),
  );

  assert.deepEqual(
    groups.map((group) => group.targets),
    [["lnkLs"], ["lnkLsOrdJo"], ["lnkDep"]],
  );
  assert.deepEqual(
    groups.map((group) => group.parameters.map((parameter) => parameter.name)),
    [
      ["OC", "target", "query", "display"],
      ["OC", "target", "query", "JO", "JOBR"],
      ["OC", "target", "org"],
    ],
  );
});

test("does not inherit an incompatible request URL for a later table", () => {
  const groups = parseLawRequestParameterGroups(
    guide([
      {
        urlTarget: "ordin",
        tableTarget: "string : ordin(필수)",
        extraParameters: ["query", "display"],
      },
      {
        tableTarget: "string : ordinfd(필수)",
        extraParameters: ["org"],
      },
    ]),
  );

  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0]?.targets, ["ordin"]);
  assert.equal(
    groups[0]?.requestUrl,
    "http://www.law.go.kr/DRF/lawSearch.do?target=ordin",
  );
  assert.deepEqual(groups[1]?.targets, ["ordinfd"]);
  assert.equal(groups[1]?.requestUrl, null);
});

test("keeps one shared schema group for a documented target choice", () => {
  const html = `<div class="guide_area"><dl>
    <dt>- 요청 URL : http://www.law.go.kr/DRF/lawSearch.do?target=school(or public or pi)</dt><dd></dd>
    <dt>요청 변수 (request parameter)</dt><dd><table>
      <tr><th>요청변수</th><th>값</th><th>설명</th></tr>
      <tr><td>OC</td><td>string(필수)</td><td>인증</td></tr>
      <tr><td>target</td><td>string(필수)</td><td>서비스 대상 (대학 : school / 지방공사공단 : public / 공공기관 : pi)</td></tr>
    </table></dd>
  </dl></div>`;

  const groups = parseLawRequestParameterGroups(html);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]?.targets, ["pi", "public", "school"]);
  assert.equal(groups[0]?.requestUrl, null);
});

test("a guide without a request table remains a document with zero groups", () => {
  assert.deepEqual(
    parseLawRequestParameterGroups(
      `<div class="guide_area"><dl><dt>- 요청 URL : http://www.law.go.kr/DRF/lawSearch.do?target=couseAdmrul</dt><dd></dd></dl></div>`,
    ),
    [],
  );
});
