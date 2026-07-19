import { pathToFileURL } from "node:url";

import { collectRedtableStaticMetadata } from "./redtable-collector-lib.js";

function parseArguments(argv: string[]): { compact: boolean } {
  let compact = false;
  for (const argument of argv) {
    if (argument === "--compact") {
      compact = true;
      continue;
    }
    throw new Error(
      `unknown argument ${argument}; this dry-run collector only supports --compact`,
    );
  }
  return { compact };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { compact } = parseArguments(argv);
  const report = await collectRedtableStaticMetadata();
  process.stdout.write(`${JSON.stringify(report, null, compact ? 0 : 2)}\n`);
  if (!report.publishable) process.exitCode = 1;
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(invokedPath).href
) {
  await main();
}
