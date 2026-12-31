import { once } from "node:events";
import { createServer } from "node:http";
import { bindCallback, invoke, releaseTask, retain, unschedule, wait } from "orcell/runtime";

export default async function ({ failOnPath }) {
  unschedule("handler");
  const uploads = new Set();
  const pending = new Set();

  async function handle(request, response) {
    try {
      uploads.add(request);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      uploads.delete(request);

      const id = invoke("handler", {
        request: {
          method: request.method ?? "GET",
          url: request.url ?? "/",
          headers: request.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        },
        failOnPath,
      });
      try {
        const result = await wait(id);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(result));
      } finally {
        releaseTask(id);
      }
    } catch (error) {
      if (response.destroyed) return;
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "text/plain", connection: "close" });
      }
      response.end(error instanceof Error ? error.message : String(error));
    } finally {
      uploads.delete(request);
    }
  }

  const server = createServer(bindCallback((request, response) => {
    const work = handle(request, response);
    pending.add(work);
    work.then(() => pending.delete(work), () => {
      pending.delete(work);
      response.destroy();
    });
  }));
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  retain(async () => {
    await listening;
    const closed = once(server, "close");
    server.close();
    for (const request of uploads) request.destroy();
    // Allow a final handler response, but bound the wait for partial headers
    // or a client that has stopped reading its response.
    const deadline = setTimeout(() => server.closeAllConnections(), 250);
    try {
      await closed;
      await Promise.allSettled(pending);
    } finally {
      clearTimeout(deadline);
    }
  });
  await listening;
  return server.address().port;
}
