import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

const DISCORD_API = "https://discord.com/api/v10";
const GATEWAY_VERSION = "10";

let transportForTests = null;

export function setDiscordTransportForTest(transport) {
  transportForTests = transport;
}

export function readDiscordConfig(env = process.env) {
  const token = env.DISCORD_BOT_TOKEN;
  const serverId = env.DISCORD_SERVER_ID;
  const channelId = env.DISCORD_CHANNEL_ID;
  const userId = env.DISCORD_USER_ID;
  if (![token, serverId, channelId, userId].every(nonblank)) {
    return { ok: false, reason: "discord_unconfigured" };
  }
  return {
    ok: true,
    token,
    serverId,
    channelId,
    userId,
  };
}

export async function sendDiscordNotification(request, signal) {
  const config = request.config ?? readDiscordConfig();
  if (!config.ok) {
    return config;
  }
  const content = sanitizeDiscordText(request.content);
  const posted = await discordRest(
    config,
    "POST",
    `/channels/${config.channelId}/messages`,
    { content },
    signal,
  );
  return posted.ok
    ? { ok: true, messageId: posted.body?.id ?? null }
    : posted;
}

export async function waitForDiscordAnswer(request, signal) {
  const config = request.config ?? readDiscordConfig();
  if (!config.ok) {
    return config;
  }
  const record = await readDecisionRecord(request.statePath);
  if (!record.ok) {
    return record;
  }
  if (record.record.status === "answered") {
    return {
      ok: true,
      status: "answered",
      reused: true,
      answer: record.record.answer,
      decisionId: record.record.decisionId,
    };
  }

  const gateway = await openGateway(config, signal);
  try {
    while (!signal?.aborted) {
      const event = await gateway.next(signal);
      if (event === null) {
        return { ok: false, status: "pending", reason: "gateway_closed" };
      }
      const accepted = acceptDiscordAnswer(event, config, request);
      if (accepted.ok) {
        const latest = await readDecisionRecord(request.statePath);
        if (!latest.ok) {
          return latest;
        }
        if (latest.record.status === "answered") {
          return {
            ok: false,
            status: "blocked",
            reason: "duplicate_answer",
          };
        }
        if (
          latest.record.decisionId !== request.decisionId ||
          latest.record.question !== request.question
        ) {
          return { ok: false, status: "blocked", reason: "identity_mismatch" };
        }
        const answered = {
          ...latest.record,
          status: "answered",
          answer: accepted.answer,
          answeredAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        await writeDecisionRecord(request.statePath, answered);
        return {
          ok: true,
          status: "answered",
          answer: accepted.answer,
          decisionId: request.decisionId,
        };
      }
    }
    throw signal.reason;
  } finally {
    await gateway.close();
  }
}

export function acceptDiscordAnswer(event, config, request) {
  if (event?.t !== "MESSAGE_CREATE" || event.d === undefined) {
    return { ok: false, reason: "ignored" };
  }
  const message = event.d;
  if (message.author?.bot === true) {
    return { ok: false, reason: "unauthorized" };
  }
  if (String(message.guild_id ?? "") !== String(config.serverId)) {
    return { ok: false, reason: "unauthorized" };
  }
  if (String(message.channel_id ?? "") !== String(config.channelId)) {
    return { ok: false, reason: "unauthorized" };
  }
  if (String(message.author?.id ?? "") !== String(config.userId)) {
    return { ok: false, reason: "unauthorized" };
  }
  const content = typeof message.content === "string" ? message.content.trim() : "";
  if (content === "") {
    return { ok: false, reason: "empty" };
  }
  const prefix = `${request.decisionId}:`;
  const answer = content.startsWith(prefix)
    ? content.slice(prefix.length).trim()
    : content;
  if (answer === "") {
    return { ok: false, reason: "empty" };
  }
  if (
    Array.isArray(request.options) &&
    request.options.length > 0 &&
    !request.options.includes(answer) &&
    !/^[1-9][0-9]*$/.test(answer)
  ) {
    return { ok: true, answer };
  }
  if (/^[1-9][0-9]*$/.test(answer) && Array.isArray(request.options)) {
    const option = request.options[Number(answer) - 1];
    if (typeof option === "string") {
      return { ok: true, answer: option };
    }
  }
  return { ok: true, answer };
}

export function sanitizeDiscordText(text) {
  return String(text ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [redacted]")
    .replace(/(api[_-]?key|token|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .slice(0, 1800);
}

async function openGateway(config, signal) {
  if (transportForTests?.openGateway) {
    return transportForTests.openGateway(config, signal);
  }
  const discovered = await discordRest(config, "GET", "/gateway", null, signal);
  if (!discovered.ok || typeof discovered.body?.url !== "string") {
    throw new Error("Discord gateway discovery failed");
  }
  const url = `${discovered.body.url}/?v=${GATEWAY_VERSION}&encoding=json`;
  const socket = new WebSocket(url);
  const queue = [];
  let notify = null;
  let closed = false;
  let heartbeat = null;
  socket.addEventListener("message", (event) => {
    const payload = JSON.parse(String(event.data));
    if (payload.op === 10) {
      const interval = payload.d?.heartbeat_interval ?? 45_000;
      heartbeat = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ op: 1, d: null }));
        }
      }, interval);
      socket.send(
        JSON.stringify({
          op: 2,
          d: {
            token: config.token,
            intents: 1 << 9 | 1 << 15,
            properties: { os: "linux", browser: "orcell", device: "orcell" },
          },
        }),
      );
      return;
    }
    queue.push(payload);
    notify?.();
  });
  socket.addEventListener("close", () => {
    closed = true;
    notify?.();
  });
  return {
    async next(waitSignal) {
      while (queue.length === 0 && !closed) {
        if (waitSignal?.aborted) {
          throw waitSignal.reason;
        }
        await new Promise((resolve, reject) => {
          notify = resolve;
          const onAbort = () => {
            notify = null;
            reject(waitSignal.reason);
          };
          waitSignal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      return queue.shift() ?? null;
    },
    async close() {
      if (heartbeat !== null) {
        clearInterval(heartbeat);
      }
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close();
      }
    },
  };
}

async function discordRest(config, method, path, body, signal) {
  if (transportForTests?.rest) {
    return transportForTests.rest(config, method, path, body, signal);
  }
  const headers = {
    Authorization: `Bot ${config.token}`,
    Accept: "application/json",
  };
  const init = { method, headers, signal };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${DISCORD_API}${path}`, init);
  const text = await response.text();
  let parsed = null;
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    return { ok: false, reason: "discord_request_failed", status: response.status };
  }
  return { ok: true, body: parsed };
}

async function readDecisionRecord(statePath) {
  try {
    const value = JSON.parse(await readFile(statePath, "utf8"));
    if (value === null || typeof value !== "object") {
      return { ok: false, reason: "invalid_record" };
    }
    return { ok: true, record: value };
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: "invalid_record" };
  }
}

async function writeDecisionRecord(statePath, record) {
  await mkdir(dirname(statePath), { recursive: true });
  const temporaryPath = `${statePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
  } finally {
    await handle.close();
  }
  try {
    await rename(temporaryPath, statePath);
  } catch (error) {
    try {
      await unlink(temporaryPath);
    } catch {
      // Keep the previous record.
    }
    throw error;
  }
}

function nonblank(value) {
  return typeof value === "string" && value.trim() !== "";
}

export function hashDiscordBinding(config, decisionId) {
  return createHash("sha256")
    .update(`${config.serverId}:${config.channelId}:${config.userId}:${decisionId}`)
    .digest("hex");
}
