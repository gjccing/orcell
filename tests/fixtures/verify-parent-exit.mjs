import { spawn } from "node:child_process";

const child = spawn(
  process.execPath,
  ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
  {
    stdio: "ignore",
    detached: false,
  },
);
process.stdout.write(`${child.pid}\n`);
process.exit(0);
