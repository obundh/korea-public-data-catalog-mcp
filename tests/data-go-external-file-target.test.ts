import assert from "node:assert/strict";
import test from "node:test";

import {
  parseDataGoLinkResponse,
  provisionModeFromPayload,
  requiresExternalFileTargetAudit,
} from "../scripts/inventory/data-go-external-file-target-lib.js";

test("selects both externally hosted monthly-list provision modes", () => {
  assert.equal(
    requiresExternalFileTargetAudit(
      JSON.stringify({ 제공형태: "기관자체에서 다운로드(제공데이터URL기재)" }),
    ),
    true,
  );
  assert.equal(
    requiresExternalFileTargetAudit(JSON.stringify({ 제공형태: "LOD연계URL등록" })),
    true,
  );
  assert.equal(
    requiresExternalFileTargetAudit(
      JSON.stringify({ 제공형태: "공공데이터포털에서 다운로드(원문파일등록)" }),
    ),
    false,
  );
});

test("reads a missing provision mode as an empty value", () => {
  assert.equal(provisionModeFromPayload("{}"), "");
});

test("normalizes an official external target response", () => {
  assert.deepEqual(
    parseDataGoLinkResponse(
      JSON.stringify({
        status: true,
        linkUrl: "http://WWW.Example.go.kr/path/?utm_source=a&b=2#part",
      }),
    ),
    {
      status: true,
      linkUrl: "https://example.go.kr/path?b=2",
    },
  );
});

test("rejects failed, blank, non-http, and portal-self responses", () => {
  for (const response of [
    { status: false, linkUrl: "https://example.go.kr/" },
    { status: true, linkUrl: "" },
    { status: true, linkUrl: "javascript:alert(1)" },
    { status: true, linkUrl: "https://www.data.go.kr/data/1/fileData.do" },
  ]) {
    assert.throws(() => parseDataGoLinkResponse(JSON.stringify(response)));
  }
});
