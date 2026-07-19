process.stdout.write("prefix".repeat(512));
process.stdout.write(process.env.REFRESH_FIXTURE_SECRET ?? "missing-secret");
process.stdout.write("\n");
