import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";

const FORBIDDEN_PREFIXES = [
  "inventory/adjudications/",
  "inventory/discovery/",
  "inventory/evidence/",
  "inventory/exports/",
  "inventory/legal-safe-candidate/",
  "inventory/legal-releases/",
  "inventory/keyrings/",
  "inventory/quarantine/",
  "inventory/reports/",
  "inventory/snapshots/",
  "src/source-mcp/assets/catalogs/",
  "src/source-mcp/generated/",
  "dist-legacy/",
] as const;
const MAXIMUM_PUBLIC_SOURCE_BYTES = 10 * 1024 * 1024;

export interface PublicRepositoryBoundaryAudit {
  audit_version: "public-repository-boundary-v1";
  release_ready: boolean;
  repository_verified: boolean;
  tracked_file_count: number;
  blockers: string[];
  forbidden_tracked_paths: string[];
  oversized_tracked_paths: string[];
  symlink_tracked_paths: string[];
}

function normalizedPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//u, "");
}

export function isForbiddenPublicRepositoryPath(value: string): boolean {
  const path = normalizedPath(value);
  const lower = path.toLowerCase();
  if (lower === ".env" || (lower.startsWith(".env.") && lower !== ".env.example")) {
    return true;
  }
  if (/\.(?:key|p12|pfx|pem)$/iu.test(path)) return true;
  if (/^inventory\/[^/]+\.sqlite3(?:-.+)?$/iu.test(path)) return true;
  if (lower.startsWith("inventory/raw/") && lower !== "inventory/raw/do-not-publish.md") {
    return true;
  }
  return FORBIDDEN_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function gitOutput(root: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "buffer",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function auditPublicRepositoryBoundary(
  repositoryRoot: string,
): PublicRepositoryBoundaryAudit {
  const root = resolve(repositoryRoot);
  try {
    if (gitOutput(root, ["rev-parse", "--is-inside-work-tree"]).toString("utf8").trim() !== "true") {
      throw new Error("not a git worktree");
    }
  } catch {
    return {
      audit_version: "public-repository-boundary-v1",
      release_ready: false,
      repository_verified: false,
      tracked_file_count: 0,
      blockers: ["PUBLIC_REPOSITORY_NOT_VERIFIABLE"],
      forbidden_tracked_paths: [],
      oversized_tracked_paths: [],
      symlink_tracked_paths: [],
    };
  }

  const tracked = gitOutput(root, ["ls-files", "-z"])
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map(normalizedPath)
    .sort();
  const forbidden = tracked.filter(isForbiddenPublicRepositoryPath);
  const oversized: string[] = [];
  const symlinks: string[] = [];
  for (const path of tracked) {
    try {
      const stat = lstatSync(resolve(root, path));
      if (stat.isSymbolicLink()) symlinks.push(path);
      if (stat.isFile() && stat.size > MAXIMUM_PUBLIC_SOURCE_BYTES) {
        oversized.push(path);
      }
    } catch {
      forbidden.push(path);
    }
  }
  const blockers = [
    ...(forbidden.length > 0 ? ["FORBIDDEN_INTERNAL_FILES_TRACKED"] : []),
    ...(oversized.length > 0 ? ["OVERSIZED_FILES_TRACKED"] : []),
    ...(symlinks.length > 0 ? ["SYMLINKS_REQUIRE_MANUAL_PUBLICATION_REVIEW"] : []),
  ].sort();
  return {
    audit_version: "public-repository-boundary-v1",
    release_ready: blockers.length === 0,
    repository_verified: true,
    tracked_file_count: tracked.length,
    blockers,
    forbidden_tracked_paths: [...new Set(forbidden)].sort(),
    oversized_tracked_paths: oversized.sort(),
    symlink_tracked_paths: symlinks.sort(),
  };
}
