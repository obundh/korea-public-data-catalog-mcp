import { spawn } from "node:child_process";

spawn(
  process.execPath,
  [
    "-e",
    "setTimeout(() => require('node:fs').writeFileSync(process.env.REFRESH_DESCENDANT_MARKER, 'survived'), 1500)",
  ],
  {
    env: process.env,
    stdio: "ignore",
    windowsHide: true,
  },
);

setInterval(() => {
  process.stdout.write("parent-waiting\n");
}, 100);
