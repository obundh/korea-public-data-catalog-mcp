#!/usr/bin/env node

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { listSourceIds } from "./manifest.js";
import { createSourceServer } from "./runtime.js";

export function parseSourceArgument(args: readonly string[]): string {
  const index = args.indexOf("--source");
  const sourceId = index >= 0 ? args[index + 1]?.trim() : "";
  if (!sourceId) {
    throw new Error(
      `--source <source-id>가 필요합니다. 사용 가능: ${listSourceIds().join(", ")}`,
    );
  }
  const unknown = args.filter(
    (argument, argumentIndex) =>
      argumentIndex !== index && argumentIndex !== index + 1,
  );
  if (unknown.length > 0) {
    throw new Error(`알 수 없는 CLI 인자: ${unknown.join(" ")}`);
  }
  return sourceId;
}

async function main(): Promise<void> {
  const sourceId = parseSourceArgument(process.argv.slice(2));
  const { server, manifest } = createSourceServer(sourceId);
  await server.connect(new StdioServerTransport());
  console.error(
    `실험적 source MCP '${manifest.sourceId}'가 stdio에서 실행 중입니다. 인증 값은 출력하지 않습니다.`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`source MCP 시작 실패: ${message}`);
    process.exit(1);
  });
}
