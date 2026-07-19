import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const root = resolve(scriptDirectory, "..");
const outputArgument = process.argv.find((value) => value.startsWith("--output-root="));
const outputRoot = outputArgument?.slice("--output-root=".length) || "dist-legacy";
if (outputRoot !== "dist-legacy") {
  throw new Error(`Legacy source MCP assets may only be copied to dist-legacy: ${outputRoot}`);
}
const source = resolve(root, "src/source-mcp/assets");
const destination = resolve(root, outputRoot, "source-mcp/assets");

for (const [label, target] of [
  ["source", source],
  ["destination", destination],
]) {
  const pathFromRoot = relative(root, target);
  if (
    pathFromRoot === "" ||
    pathFromRoot.startsWith("..") ||
    resolve(root, pathFromRoot) !== target
  ) {
    throw new Error(`Unsafe source MCP asset ${label} path: ${target}`);
  }
}

if (!existsSync(source)) {
  throw new Error(`Source MCP asset directory is missing: ${source}`);
}
mkdirSync(destination, { recursive: true });
const expectedFiles = new Set();
const expectedDirectories = new Set([""]);

function childRelativePath(parent, name) {
  return parent === "" ? name : `${parent}/${name}`;
}

function copyTree(sourceDirectory, destinationDirectory, relativePath = "") {
  mkdirSync(destinationDirectory, { recursive: true });
  const entries = readdirSync(sourceDirectory, { withFileTypes: true }).sort(
    (left, right) => left.name.localeCompare(right.name),
  );
  for (const entry of entries) {
    const sourcePath = resolve(sourceDirectory, entry.name);
    const destinationPath = resolve(destinationDirectory, entry.name);
    const entryRelativePath = childRelativePath(relativePath, entry.name);
    if (entry.isDirectory()) {
      expectedDirectories.add(entryRelativePath);
      copyTree(sourcePath, destinationPath, entryRelativePath);
    } else if (entry.isFile()) {
      expectedFiles.add(entryRelativePath);
      copyFileSync(sourcePath, destinationPath);
    } else {
      throw new Error(`Unsupported source MCP asset entry: ${sourcePath}`);
    }
  }
}

function pruneStaleTree(destinationDirectory, relativePath = "") {
  const entries = readdirSync(destinationDirectory, { withFileTypes: true }).sort(
    (left, right) => left.name.localeCompare(right.name),
  );
  for (const entry of entries) {
    const destinationPath = resolve(destinationDirectory, entry.name);
    const entryRelativePath = childRelativePath(relativePath, entry.name);
    if (entry.isDirectory() && expectedDirectories.has(entryRelativePath)) {
      pruneStaleTree(destinationPath, entryRelativePath);
    } else if (entry.isFile() && expectedFiles.has(entryRelativePath)) {
      continue;
    } else {
      // destination is a fixed, validated build-output subtree. Remove only
      // entries that have no exact source-relative counterpart.
      rmSync(destinationPath, { recursive: entry.isDirectory(), force: true });
    }
  }
}

copyTree(source, destination);
pruneStaleTree(destination);
process.stdout.write(
  `${JSON.stringify({
    copied_from: relative(root, source).replaceAll("\\", "/"),
    copied_to: relative(root, destination).replaceAll("\\", "/"),
  })}\n`,
);
