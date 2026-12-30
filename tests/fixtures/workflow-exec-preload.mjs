import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const localCodex = join(repoRoot, "tests/fixtures/workflow-local-codex.mjs");
const cloudCodex = join(repoRoot, "tests/fixtures/workflow-codex-cloud.mjs");
const fixtureDirectory = process.env.ORCELL_CODEX_FIXTURE_DIR;
const remote = process.env.ORCELL_WORKFLOW_REMOTE;
const candidateBranch = process.env.ORCELL_WORKFLOW_CANDIDATE_BRANCH ?? "cursor/candidate-1";

const codexAdapter = await import(
  pathToFileURL(join(repoRoot, "development/steps/codex.mjs")).href
);
const cloudCodexApi = await import(
  pathToFileURL(join(repoRoot, "development/lib/cloud-codex.mjs")).href
);
const cursorCloud = await import(
  pathToFileURL(join(repoRoot, "development/lib/cloud-cursor.mjs")).href
);
const discordApi = await import(
  pathToFileURL(join(repoRoot, "development/lib/discord-gateway.mjs")).href
);

const recoveryApi = await import(
  pathToFileURL(join(repoRoot, "development/lib/recovery.mjs")).href
);
const offset = Number(process.env.ORCELL_WORKFLOW_CLOCK_OFFSET_MS ?? 0);
if (offset > 0) {
  recoveryApi.setRecoveryClockForTest({ now: () => Date.now() + offset, sleep: async () => {} });
}
globalThis.fetch = async () => {
  throw new Error("Fixture runs must not reach the network");
};

codexAdapter.setCodexAdapterExecutableForTest(localCodex);
cloudCodexApi.setCodexCloudExecutableForTest(cloudCodex);

const cloud = {
  launches: 0,
  candidateSha: null,
  phase: "fixture.1",
};

cursorCloud.setCursorCloudTransportForTest({
  fetch: async (url, init) => cursorFetch(url, init),
});

const notifications = [];
discordApi.setDiscordTransportForTest({
  rest: async (_config, method, path, body) => {
    if (method === "POST" && path.includes("/messages")) {
      notifications.push(body.content);
      return { ok: true, body: { id: `msg-${notifications.length}` } };
    }
    return { ok: true, body: { url: "wss://fixture.discord.gateway" } };
  },
  openGateway: async () => ({
    async next() {
      const message = notifications.findLast((text) => text.includes("Decision ID: accept-"));
      if (message === undefined) return null;
      return {
        t: "MESSAGE_CREATE",
        d: {
          guild_id: "server-1",
          channel_id: "channel-1",
          author: { id: "user-1", bot: false },
          content: `${message.match(/Decision ID: (accept-[^\n]+)/)[1]}: accept`,
        },
      };
    },
    async close() {},
  }),
});

async function cursorFetch(url, init) {
  const path = new URL(url).pathname + new URL(url).search;
  if (path.startsWith("/v1/environments")) {
    return jsonResponse(200, {
      items: [{ id: "env-orcell", name: "Orcell", repos: [{ url: "https://github.com/gjccing/orcell.git" }] }],
    });
  }
  if (init.method === "POST" && path === "/v1/agents") {
    cloud.launches += 1;
    const ids = cursorIds(cloud.launches);
    const body = JSON.parse(init.body);
    cloud.phase = readPhase(body.prompt?.text ?? "");
    cloud.candidateSha = publishCursorCandidate(body.prompt?.text ?? "");
    return jsonResponse(200, { agent: { id: ids.agent, latestRunId: ids.run }, run: { id: ids.run } });
  }
  if (init.method === "POST" && /\/v1\/agents\/[^/]+\/runs$/.test(path)) {
    cloud.launches += 1;
    const agent = path.split("/")[3];
    const ids = { agent, run: cursorIds(cloud.launches).run };
    const body = JSON.parse(init.body);
    cloud.phase = readPhase(body.prompt?.text ?? "");
    cloud.candidateSha = publishCursorCandidate(body.prompt?.text ?? "");
    return jsonResponse(200, { id: ids.run });
  }
  if (init.method === "GET" && /\/runs\//.test(path)) {
    return jsonResponse(200, {
      status: "FINISHED",
      result: JSON.stringify({
        role: "implementer",
        phase: cloud.phase,
        status: "completed",
        summary: "Implemented the assigned change.",
        reason: null,
        candidateBranch,
        candidateSha: cloud.candidateSha,
      }),
      git: { branches: [{ branch: candidateBranch }] },
    });
  }
  if (path.includes("/usage")) {
    return jsonResponse(200, { usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } });
  }
  return jsonResponse(404, { error: { code: "missing" } });
}

function publishCursorCandidate(prompt) {
  const work = join(fixtureDirectory, "cursor-cloud-work");
  mkdirSync(work, { recursive: true });
  try {
    git(work, ["rev-parse", "--git-dir"]);
  } catch {
    git(work, ["init", "-b", "cloud"]);
    git(work, ["config", "user.name", "Cloud"]);
    git(work, ["config", "user.email", "cloud@example.test"]);
    git(work, ["remote", "add", "origin", remote]);
  }
  git(work, ["fetch", "origin"]);
  git(work, ["checkout", "-B", "cloud", "origin/main"]);
  writeFileSync(join(work, "work.txt"), "pass\n");
  writeFileSync(join(work, "phase.txt"), `${readPhase(prompt)}\n`);
  git(work, ["add", "--", "work.txt", "phase.txt"]);
  git(work, ["commit", "-m", "cloud candidate"]);
  git(work, ["push", "-f", "origin", `HEAD:refs/heads/${candidateBranch}`]);
  return git(work, ["rev-parse", "HEAD"]);
}

function cursorIds(n) {
  const hex = n.toString(16).padStart(12, "0");
  return {
    agent: `bc-11111111-1111-4111-8111-${hex}`,
    run: `run-22222222-2222-4222-8222-${hex}`,
  };
}

function readPhase(prompt) {
  const match = prompt.match(/^Phase: (.+)$/m);
  return match?.[1] ?? "fixture.1";
}

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  }).trim();
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get() {
        return null;
      },
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}
