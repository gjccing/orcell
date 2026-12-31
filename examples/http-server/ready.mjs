import { rename, writeFile } from "node:fs/promises";

export default async function (input) {
  const temporaryPath = `${input.readyPath}.tmp`;
  await writeFile(
    temporaryPath,
    JSON.stringify({ host: "127.0.0.1", port: input.port }),
  );
  await rename(temporaryPath, input.readyPath);
  return input.port;
}
