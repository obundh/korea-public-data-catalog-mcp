import assert from "node:assert/strict";
import test from "node:test";

import {
  potentialPersonalDataFields,
  sanitizePublicText,
} from "../src/legal-compliance.js";

test("government, network, device, session identifiers are fail-closed redacted", () => {
  const result = sanitizePublicText(
    "alien 900101-5123456 passport M12345678 " +
      "client 203.0.113.7 mac AA:BB:CC:DD:EE:FF " +
      "device 550e8400-e29b-41d4-a716-446655440000 " +
      "cookie=session-secret token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature",
  );
  assert.doesNotMatch(
    result.value,
    /900101|M12345678|203\.0\.113\.7|AA:BB|550e8400|session-secret|eyJhbGci/u,
  );
  assert.deepEqual(result.findings, [
    "CREDENTIAL",
    "DEVICE_IDENTIFIER",
    "FOREIGN_REGISTRATION_NUMBER",
    "IP_ADDRESS",
    "PASSPORT_NUMBER",
  ]);
  assert.deepEqual(sanitizePublicText(result.value), {
    value: result.value,
    findings: [],
  });
});

test("sensitive-category and persistent-identifier schema fields are blocked", () => {
  assert.deepEqual(
    potentialPersonalDataFields([
      "aggregate_count",
      "latitude",
      "device_id",
      "biometric_template",
      "driver_license_number",
      "political_affiliation",
      "health_status",
    ]),
    [
      "biometric_template",
      "device_id",
      "driver_license_number",
      "health_status",
      "latitude",
      "political_affiliation",
    ],
  );
});
