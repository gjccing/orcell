import { once } from "node:events";
import { createServer } from "node:http";
import {
  bindCallback,
  invoke,
  retain,
  unschedule,
  wait,
} from "orcell/runtime";

export default async function (input) {
  unschedule("handler");

  const uploads = new Set();
  const server = createServer(
    bindCallback(async (request, response) => {
      try {
        uploads.add(request);
        const chunks = [];
        for await (const chunk of request) {
          chunks.push(chunk);
        }

        uploads.delete(request);
        const taskId = invoke("handler", {
          method: request.method ?? "GET",
          url: request.url ?? "/",
          body: Buffer.concat(chunks).toString("utf8"),
          failOnPath: input.failOnPath,
        });
        const result = await wait(taskId);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(result));
      } catch (error) {
        uploads.delete(request);
        if (response.destroyed) return;
        if (!response.headersSent) {
          response.writeHead(500, {
            "content-type": "text/plain",
            connection: "close",
          });
        }
        response.end(error instanceof Error ? error.message : String(error));
      }
    }),
  );

  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  retain(async () => {
    await listening;
    const closed = once(server, "close");
    server.close();
    // Let complete requests send their response, including a handler error.
    for (const request of uploads) {
      if (!request.complete) request.destroy();
    }
    await closed;
  });
  await listening;

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("HTTP server did not bind a TCP port");
  }

  return address.port;
}
