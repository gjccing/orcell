import { readFileSync } from "node:fs";

let text = "";
try {
  text = readFileSync("work.txt", "utf8").trim();
} catch {
  process.stderr.write("missing work.txt\n");
  process.exit(2);
}

if (text !== "pass") {
  process.stderr.write(`expected pass, got ${text}\n`);
  process.exit(2);
}

process.stdout.write("work-ok\n");
