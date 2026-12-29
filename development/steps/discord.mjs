import { getSignal } from "orcell/runtime";
import {
  readDiscordConfig,
  sendDiscordNotification,
  waitForDiscordAnswer,
} from "../lib/discord-gateway.mjs";
import { throwIfAborted } from "../lib/process.mjs";

export default async function discordStep(input) {
  let signal;
  try {
    signal = getSignal();
  } catch {
    signal = new AbortController().signal;
  }
  throwIfAborted(signal);
  const config = readDiscordConfig(input.env ?? process.env);
  if (input.action === "notify") {
    return sendDiscordNotification(
      {
        config,
        content: formatNotification(input),
      },
      signal,
    );
  }
  if (input.action === "answer") {
    return waitForDiscordAnswer(
      {
        config,
        decisionId: input.decisionId,
        phase: input.phase,
        question: input.question,
        options: input.options ?? [],
        statePath: input.statePath,
      },
      signal,
    );
  }
  return { ok: false, reason: "unknown_action" };
}

function formatNotification(input) {
  const kind = input.kind ?? "Workflow";
  const lines = [
    `[${kind}]`,
    input.decisionId ? `Decision ID: ${input.decisionId}` : null,
    input.phase ? `Phase: ${input.phase}` : null,
    input.question ?? input.message ?? "",
    input.options?.length ? `Options: ${input.options.join(" | ")}` : null,
    input.decisionId ? `Reply: ${input.decisionId}: <option>` : null,
  ].filter((line) => line !== null);
  return lines.join("\n");
}
