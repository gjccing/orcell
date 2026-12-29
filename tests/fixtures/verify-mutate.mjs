import { writeFile } from "node:fs/promises";
import { join } from "node:path";

await writeFile(join(process.cwd(), "work.txt"), "mutated-during-verify\n");
process.stdout.write("verify-mutate\n");
