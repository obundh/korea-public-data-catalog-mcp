import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import {
  buildStandardMembersSourceEvidence,
  generateStandardMembersSourceEvidence,
  loadStandardMembersEvidenceInput,
  type StandardMemberObservation,
  type StandardMembersEvidenceInput,
} from "../scripts/inventory/export-data-go-kr-standard-members-source-evidence.js";
import {
  scanStandardMembersProjection,
  scanStandardMembersProjectionAt,
} from "../src/source-mcp/adapters/data-go-kr-standard-members.js";
import { SourceMcpError } from "../src/source-mcp/error.js";
import { standardMembersRuntimeSeal } from "../src/source-mcp/manifests/data-go-kr-standard-members.js";
import { scanSealedJsonl } from "../src/source-mcp/streaming-jsonl.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const runtimeAssetPath = resolve(
  repositoryRoot,
  "src/source-mcp/assets/catalogs/data-go-kr-standard-members.jsonl",
);
const runtimeSealPath = resolve(
  repositoryRoot,
  "src/source-mcp/generated/data-go-kr-standard-members-runtime-seal.json",
);
const fullEvidencePath = resolve(
  repositoryRoot,
  standardMembersRuntimeSeal.full_evidence.relative_path,
);

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function withObservations(
  input: StandardMembersEvidenceInput,
  observations: StandardMemberObservation[],
): StandardMembersEvidenceInput {
  return { ...input, observations };
}

function mutateFirstPayload(
  input: StandardMembersEvidenceInput,
  mutate: (payload: Record<string, unknown>) => void,
): StandardMembersEvidenceInput {
  const target = input.observations[0];
  assert.ok(target);
  const payload = record(JSON.parse(target.payload_json));
  mutate(payload);
  const payloadJson = JSON.stringify(payload);
  return withObservations(
    input,
    input.observations.map((row) =>
      row === target
        ? {
            ...row,
            payload_json: payloadJson,
            payload_sha256: sha256(payloadJson),
          }
        : row,
    ),
  );
}

test("standard-members full evidence streams all definitions and child file relations", async () => {
  let headerCount = 0;
  let definitionCount = 0;
  let memberCount = 0;
  let zeroMemberDefinitions = 0;
  const definitionIds = new Set<string>();
  const memberIds = new Set<string>();
  const result = await scanSealedJsonl<unknown>(
    pathToFileURL(fullEvidencePath),
    {
      ...standardMembersRuntimeSeal.full_evidence,
      relative_asset_path:
        "assets/catalogs/data-go-kr-standard-members-full-evidence.jsonl",
    },
    (raw, line) => {
      const entry = record(raw);
      if (line === 0) {
        assert.equal(
          entry.record_type,
          "STANDARD_MEMBERS_SOURCE_EVIDENCE_HEADER",
        );
        const evidence = record(entry.evidence);
        assert.equal(
          evidence.generated_payload_sha256,
          standardMembersRuntimeSeal.source_bundle_payload_sha256,
        );
        const coverage = record(evidence.coverage);
        assert.equal(coverage.catalog_enumeration_status, "CONVERGED");
        assert.equal(coverage.runtime_status, "CATALOG_ONLY");
        assert.equal(coverage.nationwide_public_data_coverage, false);
        assert.equal(coverage.executable_remote_operation_count, 0);
        headerCount += 1;
        return;
      }
      assert.equal(
        entry.record_type,
        "STANDARD_DEFINITION_WITH_MEMBER_FILES",
      );
      const definition = record(entry.definition);
      const definitionId = String(definition.definition_id);
      assert.equal(definitionIds.has(definitionId), false);
      definitionIds.add(definitionId);
      assert.equal(definition.callable, false);
      assert.equal(definition.operation_id, null);
      const members = definition.member_files;
      assert.ok(Array.isArray(members));
      if (members.length === 0) zeroMemberDefinitions += 1;
      for (const rawMember of members) {
        const member = record(rawMember);
        const memberId = String(member.member_id);
        assert.equal(memberIds.has(memberId), false);
        memberIds.add(memberId);
        assert.equal(member.parent_definition_id, definitionId);
        assert.equal(member.callable, false);
        assert.equal(member.operation_id, null);
        assert.equal(member.file_access_callable, false);
        assert.equal(member.navigation_callable, false);
      }
      memberCount += members.length;
      definitionCount += 1;
    },
  );
  assert.deepEqual(result, {
    sha256: standardMembersRuntimeSeal.full_evidence.sha256,
    byte_length: standardMembersRuntimeSeal.full_evidence.byte_length,
    line_count: 301,
  });
  assert.equal(headerCount, 1);
  assert.equal(definitionCount, 300);
  assert.equal(definitionIds.size, 300);
  assert.equal(memberCount, 12_434);
  assert.equal(memberIds.size, 12_434);
  assert.equal(zeroMemberDefinitions, 121);
});

test("standard-members runtime projection reconciles every parent and provider", async () => {
  let definitions = 0;
  let members = 0;
  const providers = new Set<string>();
  await scanStandardMembersProjection((definition) => {
    definitions += 1;
    members += definition.member_files.length;
    for (const member of definition.member_files) providers.add(member.provider_name);
  });
  assert.equal(definitions, 300);
  assert.equal(members, 12_434);
  assert.equal(providers.size, 497);
});

test("standard-members exporter rebuilds byte-identical full/runtime/seal artifacts twice", () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "standard-members-evidence-"),
  );
  try {
    const generate = (name: string) => {
      const directory = resolve(temporaryDirectory, name);
      return generateStandardMembersSourceEvidence({
        fullEvidenceDirectory: resolve(directory, "full"),
        runtimeAssetPath: resolve(directory, "catalog.jsonl"),
        runtimeSealPath: resolve(directory, "seal.json"),
      });
    };
    const first = generate("first");
    const second = generate("second");
    assert.deepEqual(
      {
        ...first,
        full_evidence_path: undefined,
        runtime_asset_path: undefined,
        runtime_seal_path: undefined,
      },
      {
        ...second,
        full_evidence_path: undefined,
        runtime_asset_path: undefined,
        runtime_seal_path: undefined,
      },
    );
    for (const [generated, checkedIn] of [
      [first.full_evidence_path, fullEvidencePath],
      [first.runtime_asset_path, runtimeAssetPath],
      [first.runtime_seal_path, runtimeSealPath],
      [second.full_evidence_path, first.full_evidence_path],
      [second.runtime_asset_path, first.runtime_asset_path],
      [second.runtime_seal_path, first.runtime_seal_path],
    ]) {
      assert.equal(
        readFileSync(generated).equals(readFileSync(checkedIn)),
        true,
        `${generated} differs from ${checkedIn}`,
      );
    }
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("standard-members build fails closed on latest-run drift, snapshot corruption, duplicate IDs, and parent drift", () => {
  const input = loadStandardMembersEvidenceInput();
  assert.throws(
    () =>
      buildStandardMembersSourceEvidence({
        ...input,
        runs: [
          { ...input.runs[0]!, run_id: "data-go-kr-standard-members-full-new" },
          input.runs[1]!,
        ],
      }),
    /latest crawl run/u,
  );
  assert.throws(
    () =>
      buildStandardMembersSourceEvidence(
        withObservations(input, input.observations.slice(1)),
      ),
    /latest snapshot member count/u,
  );
  const first = input.observations[0]!;
  const second = input.observations[1]!;
  assert.throws(
    () =>
      buildStandardMembersSourceEvidence(
        withObservations(
          input,
          input.observations.map((row) =>
            row === second ? { ...row, external_id: first.external_id } : row,
          ),
        ),
      ),
    /duplicate or unsorted snapshot member/u,
  );
  assert.throws(
    () =>
      buildStandardMembersSourceEvidence(
        withObservations(
          input,
          input.observations.map((row) =>
            row === first
              ? { ...row, payload_json: `${row.payload_json} ` }
              : row,
          ),
        ),
      ),
    /ownership\/hash\/checklist/u,
  );
  assert.throws(
    () =>
      buildStandardMembersSourceEvidence(
        mutateFirstPayload(input, (payload) => {
          payload.standard_definition_id = "99999999";
        }),
      ),
    /invalid member identity or parent/u,
  );
  assert.throws(
    () =>
      buildStandardMembersSourceEvidence({
        ...input,
        preceding_identity_rows: input.preceding_identity_rows.slice(1),
      }),
    /preceding snapshot member count/u,
  );
});

test("source-specific runtime validation rejects a re-sealed wrong parent", async () => {
  const temporaryDirectory = mkdtempSync(
    resolve(tmpdir(), "standard-members-parent-drift-"),
  );
  try {
    const lines = readFileSync(runtimeAssetPath, "utf8")
      .trimEnd()
      .split("\n");
    const definition = record(JSON.parse(lines[0]!));
    const members = definition.member_files;
    assert.ok(Array.isArray(members) && members.length > 0);
    const member = record(members[0]);
    member.parent_definition_id = "standard-definition:99999999";
    lines[0] = JSON.stringify(definition);
    const bytes = Buffer.from(`${lines.join("\n")}\n`, "utf8");
    const path = resolve(temporaryDirectory, "tampered.jsonl");
    writeFileSync(path, bytes);
    const maxLineBytes = Math.max(
      ...lines.map((line) => Buffer.byteLength(line, "utf8")),
    );
    await assert.rejects(
      () =>
        scanStandardMembersProjectionAt(
          pathToFileURL(path),
          {
            ...standardMembersRuntimeSeal.runtime_projection,
            sha256: sha256(bytes),
            byte_length: bytes.byteLength,
            max_line_bytes: maxLineBytes,
          },
          () => undefined,
        ),
      (error) =>
        error instanceof SourceMcpError &&
        error.code === "UPSTREAM_RESPONSE_INVALID" &&
        /member relation failed/u.test(error.message),
    );
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
