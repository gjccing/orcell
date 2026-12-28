#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const fixtureDirectory = process.env.ORCELL_CURSOR_FIXTURE_DIR;
const mode = process.env.ORCELL_CURSOR_FIXTURE_MODE ?? "success";

if (!fixtureDirectory) {
  process.stderr.write("fixture directory missing\n");
  process.exit(2);
}

mkdirSync(fixtureDirectory, { recursive: true });

if (mode === "close-stdin") {
  writeFileSync(join(fixtureDirectory, "pid"), String(process.pid));
  writeFileSync(join(fixtureDirectory, "started"), "1");
  appendFileSync(join(fixtureDirectory, "launches.log"), `${process.pid}\n`);
  writeFileSync(
    join(fixtureDirectory, "last-launch.json"),
    JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      pid: process.pid,
      stdin: "",
    }),
  );
  process.stdin.destroy();
  process.exit(0);
}

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
}
const stdin = Buffer.concat(chunks).toString("utf8");

const record = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  pid: process.pid,
  stdin,
};
writeFileSync(join(fixtureDirectory, "last-launch.json"), JSON.stringify(record));
appendFileSync(join(fixtureDirectory, "launches.log"), `${process.pid}\n`);
writeFileSync(join(fixtureDirectory, "pid"), String(process.pid));
writeFileSync(join(fixtureDirectory, "started"), "1");

if (mode === "hang") {
  const timer = setInterval(() => {}, 1_000);
  const stop = () => {
    clearInterval(timer);
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} else if (mode === "fail") {
  process.stderr.write("fixture-secret-stderr\n");
  process.stdout.write("should-not-be-success\n");
  process.exit(7);
} else if (mode === "stderr-ok") {
  process.stderr.write("fixture-secret-stderr\n");
  process.stdout.write(stdin);
} else if (mode === "overflow-stdout") {
  process.stdout.write("x".repeat(1_048_577));
} else if (mode === "overflow-stderr") {
  process.stderr.write("e".repeat(1_048_577));
  process.stdout.write(stdin);
} else if (mode === "crash") {
  process.kill(process.pid, "SIGKILL");
} else {
  process.stdout.write(stdin);
}
