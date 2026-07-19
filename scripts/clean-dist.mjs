import { mkdirSync, rmSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const root = resolve(scriptDirectory, "..");
const outputDirectory = process.argv[2] ?? "dist";
if (!new Set(["dist", "dist-legacy"]).has(outputDirectory)) {
  throw new Error(`Unsupported build output directory: ${outputDirectory}`);
}
const destination = resolve(root, outputDirectory);
const pathFromRoot = relative(root, destination).replaceAll("\\", "/");

if (
  pathFromRoot !== outputDirectory ||
  resolve(root, pathFromRoot) !== destination
) {
  throw new Error(`Unsafe build output path: ${destination}`);
}

rmSync(destination, { recursive: true, force: true });
mkdirSync(destination, { recursive: true });
process.stdout.write(`${JSON.stringify({ cleaned: pathFromRoot })}\n`);
