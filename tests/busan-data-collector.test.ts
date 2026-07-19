import assert from "node:assert/strict";
import test from "node:test";

import {
  auditBusanCatalog,
  parseBusanExportCatalog,
  parseBusanManifestCounts,
  parseBusanPagedCatalog,
  parseBusanTypeCodes,
  type BusanDatasetRow,
} from "../scripts/inventory/crawl-busan-data.js";

test("landing manifest parser keeps all seven official delivery counters", () => {
  const html = `
    <div class="data-status"><ul>
      <li><span class="txt">file</span><span class="num">2,660</span></li>
      <li><span class="txt">api</span><span class="num">331</span></li>
      <li><span class="txt">link</span><span class="num">9,366</span></li>
      <li><span class="txt">shp</span><span class="num">51</span></li>
      <li><span class="txt">sheet</span><span class="num">2,463</span></li>
      <li><span class="txt">chart</span><span class="num">164</span></li>
      <li><span class="txt">map</span><span class="num">284</span></li>
    </ul></div>`;
  assert.deepEqual(parseBusanManifestCounts(html), {
    F: 2660,
    A: 331,
    L: 9366,
    H: 51,
    S: 2463,
    C: 164,
    M: 284,
  });
});

test("DATATY parser preserves access membership and rejects unknown codes", () => {
  assert.deepEqual(parseBusanTypeCodes("A S M C"), ["A", "S", "M", "C"]);
  assert.deepEqual(parseBusanTypeCodes("F,L,S"), ["F", "L", "S"]);
  assert.throws(() => parseBusanTypeCodes("A X"), /unknown Busan DATATY/);
});

test("paged and export parsers normalize the same official dataset row", () => {
  const fields = {
    PUBLICDATAPK: "15160019",
    PUBLICDATASJ: "test",
    PUBLICDATADC: "line 1\n line 2",
    BRMNCD: "OC0003",
    BRMNNM: "public",
    INSTTCODE: "6260000",
    INSTTNM: "Busan",
    KEYWORD: "one two",
    REGISTDT: "20260622",
    UPDTDT: "20260623",
    DNCNT: "2",
    VIEWCOUNT: "47",
    DATATY: "A S",
    APITYPE: "610",
  };
  const paged = parseBusanPagedCatalog(
    JSON.stringify({ result: { total_count: 1, rows: [{ fields }] } }),
  );
  const exported = parseBusanExportCatalog(
    JSON.stringify({ result: [{ ...fields, __rowid: 7 }] }),
  );
  assert.equal(paged.reportedTotal, 1);
  assert.equal(paged.rows[0]?.publicDataPk, "15160019");
  assert.equal(paged.rows[0]?.description, "line 1 line 2");
  assert.equal(paged.rows[0]?.modifiedAt, "2026-06-23");
  assert.equal(exported[0]?.sourceSearchRowId, 7);
  assert.deepEqual(exported[0]?.accessCodes, ["A", "S"]);
});

test("catalog audit reconciles dataset IDs and per-access manifest counts", () => {
  const makeRow = (
    id: string,
    accessCodes: BusanDatasetRow["accessCodes"],
  ): BusanDatasetRow => ({
    publicDataPk: id,
    title: id,
    description: "",
    classificationCode: "",
    classificationName: "",
    providerCode: "",
    providerName: "",
    keywords: "",
    registeredAt: null,
    modifiedAt: null,
    downloadCount: 0,
    viewCount: 0,
    accessCodes,
    sourceSearchRowId: null,
    apiType: null,
  });
  const rows = [
    makeRow("one", ["F", "S"]),
    makeRow("two", ["A", "S", "C", "M"]),
    makeRow("three", ["L", "H"]),
  ];
  const audit = auditBusanCatalog(3, rows, rows, {
    F: 1,
    A: 1,
    L: 1,
    H: 1,
    S: 2,
    C: 1,
    M: 1,
  });
  assert.equal(audit.reconciled, true);
  assert.equal(audit.exportUniqueIds, 3);
  assert.deepEqual(audit.manifestMismatches, []);
});
