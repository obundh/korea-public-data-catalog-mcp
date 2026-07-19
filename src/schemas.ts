import { z } from "zod/v4";

export const FreshnessSchema = z.enum([
  "realtime",
  "daily",
  "monthly",
  "historical",
  "mixed",
]);

export const McpStatusSchema = z.enum([
  "planned",
  "experimental",
  "stable",
  "deprecated",
  "unavailable",
]);

export const CredentialRequirementSchema = z.enum([
  "required",
  "none",
  "unknown",
]);

export const CapabilitySchema = z.object({
  id: z.string().min(1),
  summary: z.string().min(1),
  execution_scope: z
    .enum(["catalog_only", "remote_read", "download", "mixed"])
    .optional(),
  intents: z.array(z.string().min(1)).min(1),
  keywords: z.array(z.string().min(1)).min(1),
  example_queries: z.array(z.string().min(1)).min(1),
  planned_tool_names: z.array(z.string().min(1)),
  coverage: z.object({
    regions: z.array(z.string().min(1)).min(1),
    freshness: FreshnessSchema,
    history_from: z.string().nullable(),
  }),
});

export const SourceSchema = z.object({
  provider: z.string().min(1),
  dataset_name: z.string().nullable(),
  portal_url: z.url(),
  api_id: z.string().nullable(),
  capability_ids: z.array(z.string().min(1)).min(1),
  verified: z.boolean(),
});

export const CredentialSchema = z.object({
  id: z.string().min(1),
  provider: z.string().min(1),
  env_var: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]*$/)
    .nullable(),
  requirement: CredentialRequirementSchema,
  secret: z.boolean(),
  obtain_url: z.url().nullable(),
  grant_urls: z.array(z.url()),
  required_for: z.array(z.string().min(1)),
  notes: z.array(z.string().min(1)),
});

export const InstallSchema = z.object({
  transport: z.enum(["stdio", "streamable_http"]),
  runtime: z.string().min(1),
  registry: z.enum(["npm", "pypi", "ghcr"]),
  package: z.string().min(1),
  version: z.string().min(1),
  command: z.enum(["npx", "uvx", "docker"]),
  args: z.array(z.string()),
  env_template: z.record(
    z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    z.string().regex(/^<[^<>]+>$/),
  ),
  verification: z.object({
    publisher: z.string().min(1),
    source_url: z.url(),
    artifact_digest: z.string().min(16),
    verified_at: z.iso.date(),
  }),
});

export const LocalExecutionSchema = z
  .object({
    transport: z.literal("stdio"),
    runtime: z.literal("node"),
    runtime_version: z.string().regex(/^>=\d+\.\d+\.\d+$/),
    command: z.literal("node"),
    entrypoint: z.literal("dist/source-mcp/index.js"),
    args: z.array(z.string()).length(2),
    source_id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    build: z.object({
      required: z.literal(true),
      command: z.literal("npm run build"),
    }),
    verification: z.object({
      method: z.literal("built_entrypoint_stdio_handshake"),
      verified_at: z.iso.date(),
    }),
  })
  .superRefine((execution, context) => {
    if (
      execution.args[0] !== "--source" ||
      execution.args[1] !== execution.source_id
    ) {
      context.addIssue({
        code: "custom",
        message: "local_execution args는 --source <source_id>와 일치해야 합니다.",
        path: ["args"],
      });
    }
  });

export const CatalogEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  display_name: z.string().min(1),
  summary: z.string().min(1),
  domains: z.array(z.string().min(1)).min(1),
  status: z.object({
    state: McpStatusSchema,
    last_verified_at: z.iso.date().nullable(),
    note: z.string().min(1),
  }),
  capabilities: z.array(CapabilitySchema).min(1),
  sources: z.array(SourceSchema).min(1),
  credentials: z.array(CredentialSchema),
  install: InstallSchema.nullable(),
  local_execution: LocalExecutionSchema.nullable().default(null),
  caveats: z.array(z.string().min(1)),
});

export const CatalogSchema = z
  .object({
    catalog_version: z.string().min(1),
    updated_at: z.iso.date(),
    entries: z.array(CatalogEntrySchema),
  })
  .superRefine((catalog, context) => {
    const entryIds = new Set<string>();

    catalog.entries.forEach((entry, entryIndex) => {
      const entryPath = ["entries", entryIndex] as const;
      if (entryIds.has(entry.id)) {
        context.addIssue({
          code: "custom",
          message: `중복 MCP ID: ${entry.id}`,
          path: [...entryPath, "id"],
        });
      }
      entryIds.add(entry.id);

      const capabilityIds = new Set<string>();
      entry.capabilities.forEach((capability, capabilityIndex) => {
        if (capabilityIds.has(capability.id)) {
          context.addIssue({
            code: "custom",
            message: `중복 capability ID: ${capability.id}`,
            path: [...entryPath, "capabilities", capabilityIndex, "id"],
          });
        }
        capabilityIds.add(capability.id);
      });

      entry.sources.forEach((source, sourceIndex) => {
        source.capability_ids.forEach((capabilityId, referenceIndex) => {
          if (!capabilityIds.has(capabilityId)) {
            context.addIssue({
              code: "custom",
              message: `존재하지 않는 capability 참조: ${capabilityId}`,
              path: [
                ...entryPath,
                "sources",
                sourceIndex,
                "capability_ids",
                referenceIndex,
              ],
            });
          }
        });
      });

      const credentialIds = new Set<string>();
      entry.credentials.forEach((credential, credentialIndex) => {
        if (credentialIds.has(credential.id)) {
          context.addIssue({
            code: "custom",
            message: `중복 credential ID: ${credential.id}`,
            path: [...entryPath, "credentials", credentialIndex, "id"],
          });
        }
        credentialIds.add(credential.id);

        if (credential.requirement === "required" && credential.env_var === null) {
          context.addIssue({
            code: "custom",
            message: "필수 credential에는 env_var가 필요합니다.",
            path: [...entryPath, "credentials", credentialIndex, "env_var"],
          });
        }

        credential.required_for.forEach((capabilityId, referenceIndex) => {
          if (!capabilityIds.has(capabilityId)) {
            context.addIssue({
              code: "custom",
              message: `존재하지 않는 capability 참조: ${capabilityId}`,
              path: [
                ...entryPath,
                "credentials",
                credentialIndex,
                "required_for",
                referenceIndex,
              ],
            });
          }
        });
      });

      if (entry.status.state === "planned") {
        if (entry.install !== null) {
          context.addIssue({
            code: "custom",
            message: "planned MCP에는 설치 정보를 노출할 수 없습니다.",
            path: [...entryPath, "install"],
          });
        }
        if (entry.local_execution !== null) {
          context.addIssue({
            code: "custom",
            message: "planned MCP에는 로컬 실행 정보를 노출할 수 없습니다.",
            path: [...entryPath, "local_execution"],
          });
        }
      }

      if (
        entry.status.state === "experimental" &&
        entry.install === null &&
        entry.local_execution === null
      ) {
        context.addIssue({
          code: "custom",
          message:
            "experimental MCP에는 검증된 배포 설치 정보 또는 local_execution이 필요합니다.",
          path: [...entryPath, "local_execution"],
        });
      }

      if (
        entry.status.state === "experimental" &&
        entry.status.last_verified_at === null
      ) {
        context.addIssue({
          code: "custom",
          message: "experimental MCP에는 last_verified_at이 필요합니다.",
          path: [...entryPath, "status", "last_verified_at"],
        });
      }

      if (entry.status.state === "stable") {
        if (entry.install === null) {
          context.addIssue({
            code: "custom",
            message: "stable MCP에는 검증된 배포 설치 정보가 필요합니다.",
            path: [...entryPath, "install"],
          });
        }
        if (entry.status.last_verified_at === null) {
          context.addIssue({
            code: "custom",
            message: "stable MCP에는 last_verified_at이 필요합니다.",
            path: [...entryPath, "status", "last_verified_at"],
          });
        }
        if (entry.sources.some((source) => !source.verified)) {
          context.addIssue({
            code: "custom",
            message: "stable MCP의 모든 출처는 검증되어야 합니다.",
            path: [...entryPath, "sources"],
          });
        }
      }

      if (entry.install) {
        const credentialEnvVars = new Set(
          entry.credentials
            .map((credential) => credential.env_var)
            .filter((envVar): envVar is string => envVar !== null),
        );
        Object.keys(entry.install.env_template).forEach((envVar) => {
          if (!credentialEnvVars.has(envVar)) {
            context.addIssue({
              code: "custom",
              message: `env_template의 ${envVar}는 credentials에 선언되어야 합니다.`,
              path: [...entryPath, "install", "env_template", envVar],
            });
          }
        });

        const expectedCommand = {
          npm: "npx",
          pypi: "uvx",
          ghcr: "docker",
        }[entry.install.registry];
        if (entry.install.command !== expectedCommand) {
          context.addIssue({
            code: "custom",
            message: `${entry.install.registry} 설치 명령은 ${expectedCommand}만 허용합니다.`,
            path: [...entryPath, "install", "command"],
          });
        }
      }
    });
  });

export type Freshness = z.infer<typeof FreshnessSchema>;
export type McpStatus = z.infer<typeof McpStatusSchema>;
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;
export type Catalog = z.infer<typeof CatalogSchema>;
