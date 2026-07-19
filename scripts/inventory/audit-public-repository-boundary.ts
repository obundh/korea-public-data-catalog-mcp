import { auditPublicRepositoryBoundary } from "./public-repository-boundary-lib.js";
import { repositoryRoot } from "./db.js";

const audit = auditPublicRepositoryBoundary(repositoryRoot);
process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
if (!audit.release_ready) process.exitCode = 2;
