import { acquireWorkspaceLock } from "../../development/lib/workspace-lock.mjs";

const cwd = process.argv[2];
const planId = process.argv[3];
const runId = process.argv[4];
const acquired = await acquireWorkspaceLock({ cwd, planId, runId });
if (!acquired.ok) {
  process.stderr.write(`${acquired.reason}\n`);
  process.exit(2);
}
process.stdout.write(`${acquired.lock.ownerToken}\n`);
setInterval(() => {}, 1_000);
