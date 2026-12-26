// Runs each named package script in turn, continues after a failure and exits 1 if any failed.
// The npm that started this is run through Node, so no shell syntax is involved.
import { spawnSync } from "node:child_process";

const npm = process.env.npm_execpath;
if (!npm) throw new Error("run this with npm test");

let failed = false;
for (const name of process.argv.slice(2)) {
  const run = spawnSync(process.execPath, [npm, "run", name], { stdio: "inherit" });
  if (run.status !== 0) failed = true;
}
process.exitCode = failed ? 1 : 0;
