import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const MCPB_CLI_VERSION = "2.1.2";
const root = resolve(import.meta.dirname, "..");
const distDirectory = resolve(root, "dist");
const catalogDirectory = resolve(root, "catalog");
const templateDirectory = resolve(root, "desktop-extension");
const outputDirectory = resolve(root, "artifacts");
const stagingDirectory = await mkdtemp(
  join(tmpdir(), "korea-public-data-catalog-mcpb-"),
);

function run(command, args, cwd) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
      windowsHide: true,
      shell: process.platform === "win32",
    });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolveRun();
        return;
      }
      rejectRun(
        new Error(
          `${command} failed (${signal ? `signal ${signal}` : `exit ${code}`})`,
        ),
      );
    });
  });
}

async function copyRuntimeJavaScript(source, destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const sourcePath = resolve(source, entry.name);
    const destinationPath = resolve(destination, entry.name);
    if (entry.isDirectory()) {
      await copyRuntimeJavaScript(sourcePath, destinationPath);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      await copyFile(sourcePath, destinationPath);
    }
  }
}

async function writeVersionedJson(sourcePath, destinationPath, version) {
  const value = JSON.parse(await readFile(sourcePath, "utf8"));
  value.version = version;
  await writeFile(destinationPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

try {
  const rootPackage = JSON.parse(
    await readFile(resolve(root, "package.json"), "utf8"),
  );
  const version = rootPackage.version;
  if (typeof version !== "string" || !version) {
    throw new Error("root package version is missing");
  }

  await mkdir(resolve(stagingDirectory, "server"), { recursive: true });
  await mkdir(resolve(stagingDirectory, "catalog"), { recursive: true });
  await mkdir(outputDirectory, { recursive: true });

  await writeVersionedJson(
    resolve(templateDirectory, "manifest.json"),
    resolve(stagingDirectory, "manifest.json"),
    version,
  );
  await writeVersionedJson(
    resolve(templateDirectory, "package.json"),
    resolve(stagingDirectory, "package.json"),
    version,
  );
  await copyFile(
    resolve(templateDirectory, "package-lock.json"),
    resolve(stagingDirectory, "package-lock.json"),
  );
  await copyRuntimeJavaScript(
    distDirectory,
    resolve(stagingDirectory, "server"),
  );

  for (const fileName of [
    "data-go-kr-public-catalog-2026-06-30.json.gz",
    "data-go-kr-public-catalog-2026-06-30.manifest.json",
  ]) {
    await copyFile(
      resolve(catalogDirectory, fileName),
      resolve(stagingDirectory, "catalog", fileName),
    );
  }
  for (const fileName of [
    "README.md",
    "LEGAL-SAFETY.md",
    "PRIVACY.md",
    "NOTICE.md",
    "LICENSE",
  ]) {
    await copyFile(resolve(root, fileName), resolve(stagingDirectory, fileName));
  }

  await run(
    "npm",
    ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    stagingDirectory,
  );

  await run(
    "npx",
    [
      "--yes",
      `@anthropic-ai/mcpb@${MCPB_CLI_VERSION}`,
      "validate",
      resolve(stagingDirectory, "manifest.json"),
    ],
    root,
  );

  const artifactName = `korea-public-data-catalog-mcp-v${version}.mcpb`;
  const artifactPath = resolve(outputDirectory, artifactName);
  await rm(artifactPath, { force: true });
  await run(
    "npx",
    [
      "--yes",
      `@anthropic-ai/mcpb@${MCPB_CLI_VERSION}`,
      "pack",
      stagingDirectory,
      artifactPath,
    ],
    root,
  );
  await run(
    "npx",
    [
      "--yes",
      `@anthropic-ai/mcpb@${MCPB_CLI_VERSION}`,
      "clean",
      artifactPath,
    ],
    root,
  );
  await run(
    "npx",
    [
      "--yes",
      `@anthropic-ai/mcpb@${MCPB_CLI_VERSION}`,
      "info",
      artifactPath,
    ],
    root,
  );

  const artifactBytes = await readFile(artifactPath);
  const digest = createHash("sha256").update(artifactBytes).digest("hex");
  const checksumPath = `${artifactPath}.sha256`;
  await writeFile(
    checksumPath,
    `${digest}  ${basename(artifactPath)}\n`,
    "utf8",
  );
  process.stdout.write(
    `${JSON.stringify(
      {
        artifact: artifactPath,
        checksum: checksumPath,
        bytes: artifactBytes.byteLength,
        sha256: digest,
      },
      null,
      2,
    )}\n`,
  );
} finally {
  const expectedPrefix = join(tmpdir(), "korea-public-data-catalog-mcpb-");
  if (!stagingDirectory.startsWith(expectedPrefix)) {
    throw new Error(`refusing to remove unexpected staging path: ${stagingDirectory}`);
  }
  await rm(stagingDirectory, { recursive: true, force: true });
}
