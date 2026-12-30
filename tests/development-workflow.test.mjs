import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import * as runFiles from "../development/lib/run-files.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { buildWorkflow, runWorkflow as executeWorkflow, validateWorkflow } from "orcell";

const localCodex = join(process.cwd(), "tests/fixtures/workflow-local-codex.mjs");
const cloudCodex = join(process.cwd(), "tests/fixtures/workflow-codex-cloud.mjs");
const verifyWork = join(process.cwd(), "tests/fixtures/verify-work.mjs");
const workflowXml = join(process.cwd(), "development/workflow.xml");
const orcellCli = fileURLToPath(new URL("../bin/orcell.mjs", import.meta.url));
const execPreload = fileURLToPath(new URL("./fixtures/workflow-exec-preload.mjs", import.meta.url));

const workflowApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/workflow-run.mjs")).href
);
const cursorCloud = await import(
  pathToFileURL(join(process.cwd(), "development/lib/cloud-cursor.mjs")).href
);
const discordApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/discord-gateway.mjs")).href
);
const recoveryApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/recovery.mjs")).href
);
const codexAdapter = await import(
  pathToFileURL(join(process.cwd(), "development/steps/codex.mjs")).href
);
const askHuman = await import(
  pathToFileURL(join(process.cwd(), "development/steps/ask-human.mjs")).href
);
const stateApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/run-state.mjs")).href
);
const planApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/plan.mjs")).href
);

await chmod(cloudCodex, 0o755);

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  }).trim();
}

function planMarkdown(phases = 1) {
  const items = Array.from({ length: phases }, (_, index) => ({
    phaseId: `fixture.${index + 1}`,
    goal: "Implement and review a fixture change.",
    scope: "Local fixtures only.",
    constraints: "No paid calls.",
    acceptance: ["The fixture operations complete."],
  }));
  return `# Fixture

## Manifest

\`\`\`json
${JSON.stringify({ planId: "fixture-plan", phases: items }, null, 2)}
\`\`\`
`;
}

async function withRepo(run, phases = 1) {
  const root = await mkdtemp(join(tmpdir(), "orcell-dev-flow-"));
  const remote = await mkdtemp(join(tmpdir(), "orcell-dev-flow-remote-"));
  git(remote, ["init", "--bare", "-b", "main"]);
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.name", "Fixture"]);
  git(root, ["config", "user.email", "fixture@example.test"]);
  await writeFile(join(root, "readme.txt"), "base\n");
  await writeFile(join(root, ".gitignore"), ".workflow/\nplan.md\n");
  await writeFile(join(root, "work.txt"), "base\n");
  await writeFile(join(root, "plan.md"), planMarkdown(phases));
  git(root, ["add", "--", "readme.txt", "work.txt", ".gitignore"]);
  git(root, ["commit", "-m", "base"]);
  git(root, ["remote", "add", "origin", remote]);
  git(root, ["push", "origin", "main"]);
  try {
    await run({
      root,
      remote,
      planPath: join(root, "plan.md"),
      stateRoot: join(root, ".workflow", "development"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(remote, { recursive: true, force: true });
  }
}

function fixtureClock(start = Date.parse("2026-12-29T00:00:00.000Z")) {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    advance(ms) {
      now += ms;
    },
  };
}

function cursorIds(n) {
  const hex = n.toString(16).padStart(12, "0");
  return {
    agent: `bc-11111111-1111-4111-8111-${hex}`,
    run: `run-22222222-2222-4222-8222-${hex}`,
  };
}

async function withFixtures(run, extras = {}) {
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "orcell-dev-fix-"));
  const previous = {
    cursorKey: process.env.CURSOR_API_KEY,
    discordToken: process.env.DISCORD_BOT_TOKEN,
    discordServer: process.env.DISCORD_SERVER_ID,
    discordChannel: process.env.DISCORD_CHANNEL_ID,
    discordUser: process.env.DISCORD_USER_ID,
    localMode: process.env.ORCELL_WORKFLOW_LOCAL_MODE,
    cloudMode: process.env.ORCELL_CODEX_CLOUD_MODE,
    cloudDir: process.env.ORCELL_CODEX_CLOUD_FIXTURE_DIR,
    localDir: process.env.ORCELL_CODEX_FIXTURE_DIR,
    remote: process.env.ORCELL_WORKFLOW_REMOTE,
    branch: process.env.ORCELL_WORKFLOW_CANDIDATE_BRANCH,
    retryAt: process.env.ORCELL_CODEX_CLOUD_RETRY_AT,
  };
  process.env.CURSOR_API_KEY = "fixture-cursor-key";
  process.env.DISCORD_BOT_TOKEN = "fixture-discord-token";
  process.env.DISCORD_SERVER_ID = "server-1";
  process.env.DISCORD_CHANNEL_ID = "channel-1";
  process.env.DISCORD_USER_ID = "user-1";
  process.env.ORCELL_WORKFLOW_LOCAL_MODE = extras.localMode ?? "ready";
  process.env.ORCELL_CODEX_CLOUD_MODE = extras.cloudMode ?? "success";
  process.env.ORCELL_CODEX_CLOUD_FIXTURE_DIR = fixtureDirectory;
  process.env.ORCELL_CODEX_FIXTURE_DIR = fixtureDirectory;
  process.env.ORCELL_WORKFLOW_CANDIDATE_BRANCH = extras.candidateBranch ?? "cursor/candidate-1";
  if (extras.retryAt) {
    process.env.ORCELL_CODEX_CLOUD_RETRY_AT = extras.retryAt;
  }
  const notifications = [];
  const answers = extras.answers ?? [
    {
      t: "MESSAGE_CREATE",
      d: {
        guild_id: "server-1",
        channel_id: "channel-1",
        author: { id: "user-1", bot: false },
        content: "accept",
      },
    },
  ];
  const cloud = {
    launches: 0,
    sessions: [],
    failQuota: extras.cursorQuota ?? null,
  };
  cursorCloud.setCursorCloudTransportForTest({
    fetch: async (url, init) => cursorFetch(url, init, extras, cloud, fixtureDirectory),
  });
  discordApi.setDiscordTransportForTest({
    rest: async (_config, method, path, body) => {
      if (method === "POST" && path.includes("/messages")) {
        notifications.push(body.content);
        return { ok: true, body: { id: `msg-${notifications.length}` } };
      }
      return { ok: true, body: { url: "wss://fixture.discord.gateway" } };
    },
    openGateway: async () => {
      return {
        async next() {
          const event = answers.shift() ?? null;
          if (event?.d?.content === "accept") {
            const message = notifications.findLast(text => text.includes("Decision ID: accept-"));
            event.d.content = message.match(/Decision ID: (accept-[^\n]+)/)[1] + ": accept";
          }
          return event;
        },
        async close() {},
      };
    },
  });
  const clock = extras.clock ?? fixtureClock();
  recoveryApi.setRecoveryClockForTest(clock);
  codexAdapter.setCodexAdapterExecutableForTest(localCodex);
  askHuman.setAskHumanIoForTest({
    stdin: null,
    stderr: { write() {} },
    interactive: extras.terminal === true,
  });
  try {
    await run({ fixtureDirectory, notifications, cloud, clock });
  } finally {
    cursorCloud.setCursorCloudTransportForTest(null);
    discordApi.setDiscordTransportForTest(null);
    recoveryApi.setRecoveryClockForTest(null);
    codexAdapter.setCodexAdapterExecutableForTest(null);
    askHuman.setAskHumanIoForTest(null);
    restoreEnv("CURSOR_API_KEY", previous.cursorKey);
    restoreEnv("DISCORD_BOT_TOKEN", previous.discordToken);
    restoreEnv("DISCORD_SERVER_ID", previous.discordServer);
    restoreEnv("DISCORD_CHANNEL_ID", previous.discordChannel);
    restoreEnv("DISCORD_USER_ID", previous.discordUser);
    restoreEnv("ORCELL_WORKFLOW_LOCAL_MODE", previous.localMode);
    restoreEnv("ORCELL_CODEX_CLOUD_MODE", previous.cloudMode);
    restoreEnv("ORCELL_CODEX_CLOUD_FIXTURE_DIR", previous.cloudDir);
    restoreEnv("ORCELL_CODEX_FIXTURE_DIR", previous.localDir);
    restoreEnv("ORCELL_WORKFLOW_REMOTE", previous.remote);
    restoreEnv("ORCELL_WORKFLOW_CANDIDATE_BRANCH", previous.branch);
    restoreEnv("ORCELL_CODEX_CLOUD_RETRY_AT", previous.retryAt);
    await rm(fixtureDirectory, { recursive: true, force: true });
  }
}

async function cursorFetch(url, init, extras, cloud, fixtureDirectory) {
  const path = new URL(url).pathname + new URL(url).search;
  if (path.startsWith("/v1/environments")) {
    const visible = cloud.environmentVisible !== false;
    return jsonResponse(200, {
      items: visible
        ? [{ id: "env-orcell", name: "Orcell", repos: [{ url: "https://github.com/gjccing/orcell.git" }] }]
        : [],
    });
  }
  if (init.method === "POST" && path === "/v1/agents") {
    cloud.launches += 1;
    if (cloud.failQuota !== null && cloud.launches === 1) {
      return jsonResponse(429, { error: { code: "rate_limited" } }, cloud.failQuota);
    }
    const ids = cursorIds(cloud.launches);
    cloud.sessions.push(ids.agent);
    const body = JSON.parse(init.body);
    cloud.initialModel = body.model?.id;
    cloud.phase = readPhase(body.prompt?.text ?? "");
    cloud.candidateSha = publishCursorCandidate(extras, fixtureDirectory, body.prompt?.text ?? "");
    cloud.current = ids;
    return jsonResponse(200, { agent: { id: ids.agent, latestRunId: ids.run }, run: { id: ids.run } });
  }
  if (init.method === "POST" && /\/v1\/agents\/[^/]+\/runs$/.test(path)) {
    cloud.launches += 1;
    const agent = path.split("/")[3];
    cloud.sessions.push(agent);
    const ids = { agent, run: cursorIds(cloud.launches).run };
    const body = JSON.parse(init.body);
    assert.equal(body.model, undefined);
    cloud.phase = readPhase(body.prompt?.text ?? "");
    cloud.candidateSha = publishCursorCandidate(extras, fixtureDirectory, body.prompt?.text ?? "");
    cloud.current = ids;
    return jsonResponse(200, { id: ids.run });
  }
  if (init.method === "GET" && /\/runs\//.test(path)) {
    const reportedBranch = extras.reportedBranch ?? extras.candidateBranch ?? "cursor/candidate-1";
    const reportedSha = extras.reportedSha ?? cloud.candidateSha ?? null;
    return jsonResponse(200, {
      status: "FINISHED",
      result: JSON.stringify({
        role: "implementer",
        phase: cloud.phase ?? "fixture.1",
        status: "completed",
        summary: "Implemented the assigned change.",
        reason: null,
        candidateBranch: extras.omitReportedCandidate === true ? null : reportedBranch,
        candidateSha: extras.omitReportedCandidate === true ? null : reportedSha,
      }),
      git: { branches: [{ branch: extras.cursorGitBranch ?? extras.candidateBranch ?? "cursor/candidate-1" }] },
    });
  }
  if (path.includes("/usage")) {
    return jsonResponse(200, { usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } });
  }
  return jsonResponse(404, { error: { code: "missing" } });
}

function publishCursorCandidate(extras, fixtureDirectory, prompt) {
  const remote = extras.remote;
  const branch = extras.candidateBranch ?? "cursor/candidate-1";
  const work = join(fixtureDirectory, "cursor-cloud-work");
  execFileSync("mkdir", ["-p", work]);
  try {
    git(work, ["rev-parse", "--git-dir"]);
  } catch {
    git(work, ["init", "-b", "cloud"]);
    git(work, ["config", "user.name", "Cloud"]);
    git(work, ["config", "user.email", "cloud@example.test"]);
    git(work, ["remote", "add", "origin", remote]);
  }
  git(work, ["fetch", "origin"]);
  const repair = prompt.includes("VERIFICATION FAILURE") || prompt.includes("REVIEW FINDINGS");
  git(work, ["checkout", "-B", "cloud", repair ? "origin/" + branch : "origin/main"]);
  const failing =
    extras.failThenFix === true &&
    !prompt.includes("VERIFICATION FAILURE") &&
    !prompt.includes("REVIEW FINDINGS");
  execFileSync("bash", ["-lc", `printf '%s\\n' '${failing ? "fail" : "pass"}' > '${join(work, "work.txt")}'`]);
  execFileSync("bash", ["-lc", `printf '%s\\n' '${readPhase(prompt)}' > '${join(work, "phase.txt")}'`]);
  git(work, ["add", "--", "work.txt", "phase.txt"]);
  if (prompt.includes("REVIEW FINDINGS")) {
    execFileSync("bash", ["-lc", `printf 'fixed\\n' > '${join(work, "review-fix.txt")}'`]);
    git(work, ["add", "--", "review-fix.txt"]);
  }
  if (extras.changeController === true) {
    execFileSync("mkdir", ["-p", join(work, "development")]);
    execFileSync("bash", ["-lc", `printf 'changed\\n' > '${join(work, "development", "controller.mjs")}'`]);
    git(work, ["add", "--", "development/controller.mjs"]);
  }
  git(work, ["commit", "-m", "cloud candidate"]);
  git(work, ["push", "-f", "origin", `HEAD:refs/heads/${branch}`]);
  return git(work, ["rev-parse", "HEAD"]);
}

function readPhase(prompt) {
  const match = prompt.match(/^Phase: (.+)$/m);
  return match?.[1] ?? "fixture.1";
}

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headers[name] ?? headers[name.toLowerCase()] ?? null;
      },
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function restoreEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function settings(repo, extras = {}) {
  return {
    plannerProvider: "codex",
    developerProvider: extras.developerProvider ?? "cursor",
    reviewerProvider: "codex",
    fallbackProvider: extras.fallbackProvider ?? "codex",
    fallbackModel: extras.fallbackModel ?? "codex-low",
    providerSwitch: extras.providerSwitch ?? "wait",
    budget: { limit: 20, remaining: 20, maxAttempts: 8 },
    maxFixRounds: extras.maxFixRounds ?? 2,
    maxAttempts: 4,
    shortWaitMs: extras.shortWaitMs ?? 5 * 60 * 60 * 1000,
    remote: "origin",
    branch: "main",
    cursorEnvironmentName: "Orcell",
    repositoryUrl: "https://github.com/gjccing/orcell",
    codexEnvironmentId: "env-codex-1",
    human: extras.human ?? "discord",
    notifyDiscord: true,
    fixture: true,
    pollMs: 1,
    commands: [{ executable: process.execPath, args: [verifyWork] }],
    clock: extras.clock,
    codexExecutable: cloudCodex,
    ...extras.settings,
  };
}

async function fixtureXmlSource(repo, extras = {}) {
  const configuration = settings(repo, extras);
  delete configuration.clock;
  const original = await readFile(workflowXml, "utf8");
  const shared = { ...configuration };
  for (const role of ["planner", "developer", "reviewer", "fallback"]) {
    delete shared[role + "Provider"];
    delete shared[role + "Model"];
  }
  delete shared.providerSwitch;
  let xml = original.replace(
    /export default function \(\) \{[\s\S]*?\n        \}/,
    () => `export default function () { return ${JSON.stringify(shared)}; }`,
  ).replace('<input name="planPath"><![CDATA[input.planPath]]></input>',
    () => `<input name="cwd"><![CDATA[${JSON.stringify(repo.root)}]]></input>
      <input name="planPath"><![CDATA[input.planPath]]></input>`);
  for (const [id, role] of [["planner", "planner"], ["developer", "developer"], ["review", "reviewer"]]) {
    const start = xml.indexOf(`<step id="${id}"`);
    const end = xml.indexOf("</step>", start);
    let block = xml.slice(start, end);
    const fields = { provider: configuration[role + "Provider"], model: configuration[role + "Model"] };
    if (id === "developer") {
      for (const key of ["providerSwitch", "fallbackProvider", "fallbackModel"]) fields[key] = configuration[key];
    }
    for (const [key, value] of Object.entries(fields)) {
      const marker = `<input name="${key}"><![CDATA[`;
      assert.ok(block.includes(marker), id + " missing " + key);
      const offset = block.indexOf(marker) + marker.length;
      block = block.slice(0, offset) + (JSON.stringify(value) ?? "undefined") + block.slice(block.indexOf("]]>", offset));
    }
    xml = xml.slice(0, start) + block + xml.slice(end);
  }
  return xml;
}

async function runWorkflow(repo, extras = {}) {
  process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
  const artifactDirectory = await mkdtemp(join(tmpdir(), "orcell-dev-artifact-"));
  const fixtureXml = join(dirname(workflowXml), `.fixture-${process.pid}-${Date.now()}.xml`);
  await writeFile(fixtureXml, await fixtureXmlSource(repo, extras), { flag: "wx" });
  try {
    const artifact = await buildWorkflow(fixtureXml, artifactDirectory);
    return await executeWorkflow(artifact.entryPath, { planPath: repo.planPath, runId: extras.runId ?? "" });
  } finally {
    await rm(fixtureXml, { force: true });
    await rm(artifactDirectory, { recursive: true, force: true });
  }
}

// Runs the same command an operator uses, inside the fixture repository.
async function installExecFixture(repo) {
  const directory = join(repo.root, "development");
  await mkdir(join(directory, "plans"), { recursive: true });
  await writeFile(join(repo.root, ".git", "info", "exclude"), "development/\n");
  for (const name of ["lib", "steps"]) {
    await symlink(join(dirname(workflowXml), name), join(directory, name));
  }
  await writeFile(join(directory, "workflow.xml"), await fixtureXmlSource(repo));
  await writeFile(join(directory, "plans", "self-hosting.md"), await readFile(repo.planPath));
}

function execWorkflow(repo, env = {}) {
  const result = spawnSync(process.execPath, [
    "--import", execPreload, orcellCli, "exec", "development/workflow.xml", "./development/plans/self-hosting.md",
  ], {
    cwd: repo.root,
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env, ORCELL_WORKFLOW_REMOTE: repo.remote, ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const logPath = result.stderr.match(/^Log: (.+)$/m)?.[1];
  assert.ok(logPath, result.stderr);
  return { ...result, logPath, output: JSON.parse(result.stdout) };
}

async function launchCount(file) {
  try {
    const text = await readFile(file, "utf8");
    return text.trim() === "" ? 0 : text.trim().split("\n").length;
  } catch {
    return 0;
  }
}

test("validates the development workflow XML", async () => {
  await validateWorkflow(workflowXml);
  const xml = await readFile(workflowXml, "utf8");
  assert.equal(xml.includes("orcell exec") || xml.includes("planPath"), true);
  assert.equal(xml.includes("<step id=\"planner\""), true);
  assert.equal(xml.includes("<step id=\"developer\""), true);
  assert.equal(xml.includes("call(\"planner\""), true);
  assert.equal(xml.includes("call(\"developer\""), true);
  assert.equal(xml.includes("call(\"verify\""), true);
  assert.equal(xml.includes("call(\"publish\""), true);
  assert.equal(xml.includes("comment text="), true);
});

test("runs a full phase loop with fixture agents", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async () => {
      const result = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(result.ok, true, result.reason);
      assert.equal(result.status, "completed");
      assert.equal(git(repo.root, ["rev-parse", "HEAD"]), git(repo.remote, ["rev-parse", "main"]));
      await assertOnlyRunLogAndState(repo, await onlyFixtureRun(repo));
    }, { remote: repo.remote });
  });
});

test("all-Codex workflow uses local planner/reviewer and Cloud developer for a repair", async () => {
  await withRepo(async repo => {
    await withFixtures(async ({ fixtureDirectory, cloud }) => {
      const result = await runWorkflow(repo, {
        remote: repo.remote, developerProvider: "codex",
        providerSwitch: "wait", settings: { fallbackProvider: null, fallbackModel: null },
      });
      assert.equal(result.ok, true, result.reason);
      assert.equal(cloud.launches, 0);
      assert.equal(await launchCount(join(fixtureDirectory, "cloud-launches.log")), 2);
      const last = JSON.parse(await readFile(join(fixtureDirectory, "last-cloud.json"), "utf8"));
      assert.ok(last.argv.includes("--cloud"));
      assert.ok(last.argv.includes("resume"));
      const models = (await readFile(join(fixtureDirectory, "local-models.log"), "utf8")).trim().split("\n");
      assert.equal(models.length, 2);
      assert.equal(git(repo.root, ["rev-parse", "HEAD"]), git(repo.remote, ["rev-parse", "main"]));
    }, { remote: repo.remote, cloudMode: "fail-then-fix" });
  });
});

test("each XML step selects its own model and repairs reuse the developer session", async () => {
  await withRepo(async repo => {
    await withFixtures(async ({ fixtureDirectory, cloud }) => {
      const result = await runWorkflow(repo, { remote: repo.remote, settings: {
        plannerModel: "fixture-plan-model", developerModel: "fixture-code-model", reviewerModel: "fixture-review-model",
      } });
      assert.equal(result.ok, true, result.reason);
      const models = (await readFile(join(fixtureDirectory, "local-models.log"), "utf8")).trim().split("\n");
      assert.deepEqual(models, ["fixture-plan-model", "fixture-review-model"]);
      assert.equal(cloud.initialModel, "fixture-code-model");
      assert.equal(cloud.sessions.length, 2);
      assert.equal(cloud.sessions[0], cloud.sessions[1]);
    }, { remote: repo.remote, failThenFix: true });
  });
});

test("repairs a test failure on the original developer session", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async ({ cloud }) => {
      const result = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(result.ok, true, result.reason);
      assert.equal(cloud.launches >= 2, true);
      assert.equal(cloud.sessions[0], cloud.sessions[1]);
      const last = await readFile(join(repo.root, "work.txt"), "utf8");
      assert.equal(last, "pass\n");
      await assertOnlyRunLogAndState(repo, await onlyFixtureRun(repo));
    }, { remote: repo.remote, failThenFix: true });
  });
});

test("repairs a review failure on the original developer session", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async ({ fixtureDirectory, cloud }) => {
      const result = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(result.ok, true, result.reason);
      assert.equal(cloud.launches >= 2, true);
      assert.equal(await launchCount(join(fixtureDirectory, "review-launches.log")) >= 2, true);
      await assertOnlyRunLogAndState(repo, await onlyFixtureRun(repo));
    }, { remote: repo.remote, localMode: "review-fix" });
  });
});

test("a repair reporting the same candidate stops before review or formal push", async () => {
  await withRepo(async repo => {
    const base = git(repo.remote, ["rev-parse", "main"]);
    await withFixtures(async ({ fixtureDirectory }) => {
      const result = await runWorkflow(repo, { remote: repo.remote, developerProvider: "codex" });
      assert.equal(result.reason, "candidate_not_advanced");
      assert.equal(await launchCount(join(fixtureDirectory, "review-launches.log")), 0);
      assert.equal(git(repo.remote, ["rev-parse", "main"]), base);
    }, { remote: repo.remote, cloudMode: "stale-fix" });
  });
});

test("each phase owns three sessions and only a reviewed phase advances", async () => {
  await withRepo(async repo => {
    await withFixtures(async ({ fixtureDirectory }) => {
      const result = await runWorkflow(repo, { remote: repo.remote, developerProvider: "codex" });
      assert.equal(result.ok, true, result.reason);
      const events = (await readFile(join(fixtureDirectory, "sessions.jsonl"), "utf8"))
        .trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(events.map(e => [e.phase, e.role, e.resumed]), [
        ["fixture.1", "planner", false], ["fixture.1", "developer", false],
        ["fixture.1", "reviewer", false], ["fixture.1", "developer", true],
        ["fixture.1", "reviewer", true], ["fixture.2", "planner", false],
        ["fixture.2", "developer", false], ["fixture.2", "reviewer", false],
      ]);
      assert.equal(new Set(events.map(e => e.session)).size, 6);
      assert.equal(events[1].session, events[3].session);
      assert.equal(events[2].session, events[4].session);
      const [full, delta] = events[4].stdin.split("----- BEGIN REPAIR DIFF -----");
      assert.match(full, /diff --git a\/work.txt/);
      assert.match(delta, /diff --git a\/review-fix.txt/);
      assert.doesNotMatch(delta, /diff --git a\/work.txt/);
      assert.ok(!events[7].stdin.includes("BEGIN REPAIR DIFF"));
      assert.equal(git(repo.remote, ["rev-list", "--count", "cursor/candidate-1"]), "3");
    }, { remote: repo.remote, localMode: "review-fix" });
  }, 2);
});

test("advances automatically across multiple phases", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async () => {
      const result = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(result.ok, true, result.reason);
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: result.context.runId,
        planHash: result.context.plan.hash,
      });
      assert.equal(loaded.state.status, "completed");
    }, { remote: repo.remote });
  }, 2);
});

test("waits through a short quota reset", async () => {
  await withRepo(async (repo) => {
    const clock = fixtureClock();
    await withFixtures(async ({ cloud }) => {
      const result = await runWorkflow(repo, {
        remote: repo.remote,
        clock,
        developerProvider: "codex",
      });
      assert.equal(result.ok, true, result.reason);
      assert.equal(clock.now() >= Date.parse("2026-12-29T00:00:30.000Z"), true);
      assert.equal(cloud.launches, 0);
    }, {
      remote: repo.remote,
      clock,
      cloudMode: "quota-short",
      retryAt: "2026-12-29T00:00:30.000Z",
    });
  });
});

test("pauses and notifies at exactly five hours and waits on an early restart", async () => {
  await withRepo(async (repo) => {
    const clock = fixtureClock();
    await withFixtures(async ({ notifications }) => {
      const result = await runWorkflow(repo, {
        remote: repo.remote,
        clock,
        developerProvider: "codex",
      });
      assert.equal(result.ok, false);
      assert.equal(
        result.reason === "long_wait" || result.reason === "quota_pause",
        true,
      );
      assert.equal(notifications.some((text) => text.includes("Quota Pause")), true);
      assert.equal(clock.now(), Date.parse("2026-12-29T00:00:00.000Z"));
      clock.advance(1);
      process.env.ORCELL_CODEX_CLOUD_MODE = "success";
      const resumed = await runWorkflow(repo, { remote: repo.remote, developerProvider: "codex" });
      assert.equal(resumed.ok, true, resumed.reason);
      assert.equal(clock.now(), Date.parse("2026-12-29T05:00:00.000Z"));
    }, {
      remote: repo.remote,
      clock,
      cloudMode: "quota-long",
      retryAt: "2026-12-29T05:00:00.000Z",
    });
  });
});

test("retries implement after the Cursor environment becomes visible", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async ({ cloud }) => {
      cloud.environmentVisible = false;
      const failed = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(failed.ok, false);
      assert.equal(failed.reason, "environment_unconfirmed");
      assert.equal(cloud.launches, 0);
      const run = await onlyFixtureRun(repo);
      assert.equal(run.state.status, "blocked");
      assert.equal(run.state.pendingAction.actionId, "implement-1");
      assert.equal(run.state.sessionId, null);
      const firstAudit = await runFiles.readFile(join(run.directory, "audit", "implement-1", "record.json"), "utf8");
      assert.match(firstAudit, /environment_unconfirmed/);
      await assert.rejects(readFile(join(run.directory, "audit", "implement-1", "record.json")));

      const stillMissing = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(stillMissing.ok, false);
      assert.equal(stillMissing.reason, "environment_unconfirmed");
      assert.equal(cloud.launches, 0);

      cloud.environmentVisible = true;
      const resumed = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(resumed.ok, true, resumed.reason);
      assert.equal(cloud.launches, 1);
      await assert.rejects(runFiles.readFile(join(run.directory, "audit", "planner-2", "record.json")));
      const kept = await runFiles.readFile(join(run.directory, "audit", "implement-1", "record.json"), "utf8");
      assert.equal(kept, firstAudit);
      const retryAudit = JSON.parse(await runFiles.readFile(join(run.directory, "audit", "implement-2", "record.json"), "utf8"));
      assert.equal(retryAudit.failure, null);
    }, { remote: repo.remote });
  });
});

test("resumes an unconfirmed environment failure after the recovery fix is committed", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async ({ cloud }) => {
      cloud.environmentVisible = false;
      const failed = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(failed.ok, false);
      assert.equal(failed.reason, "environment_unconfirmed");
      const run = await onlyFixtureRun(repo);
      const firstAudit = await runFiles.readFile(join(run.directory, "audit", "implement-1", "record.json"), "utf8");
      const originalHead = git(repo.root, ["rev-parse", "HEAD"]);

      await writeFile(join(repo.root, "recovery-fix.txt"), "recovery fix\n");
      git(repo.root, ["add", "--", "recovery-fix.txt"]);
      git(repo.root, ["commit", "-m", "recovery fix"]);
      git(repo.root, ["push", "origin", "main"]);
      const movedHead = git(repo.root, ["rev-parse", "HEAD"]);
      assert.notEqual(movedHead, originalHead);

      cloud.environmentVisible = true;
      await writeFile(join(repo.root, "dirty.txt"), "dirty\n");
      const dirty = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(dirty.ok, false);
      assert.equal(cloud.launches, 0);
      await rm(join(repo.root, "dirty.txt"));
      const blocked = await onlyFixtureRun(repo);
      assert.equal(blocked.state.pendingAction.actionId, "implement-1");
      assert.equal(blocked.state.sessionId, null);

      const resumed = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(resumed.ok, true, resumed.reason);
      assert.equal(cloud.launches, 1);
      await assert.rejects(runFiles.readFile(join(run.directory, "audit", "planner-2", "record.json")));
      const kept = await runFiles.readFile(join(run.directory, "audit", "implement-1", "record.json"), "utf8");
      assert.equal(kept, firstAudit);
      const retryAudit = JSON.parse(await runFiles.readFile(join(run.directory, "audit", "implement-2", "record.json"), "utf8"));
      assert.equal(retryAudit.failure, null);
      assert.equal(git(repo.root, ["merge-base", "--is-ancestor", movedHead, "HEAD"]), "");
    }, { remote: repo.remote });
  });
});

test("orcell exec leaves one JSONL and state.json after a full run", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async () => {
      await installExecFixture(repo);
      const completed = execWorkflow(repo, { ORCELL_WORKFLOW_LEAK: "1" });
      assert.equal(completed.output.status, "completed", completed.stderr);
      const run = await onlyFixtureRun(repo);
      const { logPath, records, text } = await assertOnlyRunLogAndState(repo, run);
      assert.equal(await realpath(logPath), await realpath(completed.logPath));

      const stored = new Map(records.filter((entry) => entry.runFile).map((entry) => [entry.runFile, entry]));
      assert.match(stored.get("audit/planner-1/prompt.txt").text, /Role: planner/);
      assert.equal(typeof stored.get("audit/planner-1/schema.json").content, "object");
      assert.match(stored.get("audit/planner-1/stdout.log").text, /thread.started/);
      assert.equal(typeof stored.get("audit/planner-1/stderr.log").text, "string");
      assert.equal(stored.get("environment-planner-1.json").content.runId, run.runId);
      assert.equal(stored.get("audit/planner-1/record.json").content.complete, true);
      for (const name of ["planner-result.json", "implement-implement-1.json", "outcome-verify-1.json",
        "outcome-git_commit-1.json", "intent-git_push-1.json", `accept-${run.runId}.json`]) {
        assert.ok(stored.has(name), name);
      }
      assert.ok(records.some((entry) => entry.type === "development.stage" && entry.stage === "initialize" && entry.status === "started"));
      assert.doesNotMatch(text, /fixture-cursor-key|fixture-discord-token/);
      assert.match(text, /\[redacted\]/);

      const status = spawnSync(process.execPath, [orcellCli, "status", logPath], {
        cwd: repo.root, encoding: "utf8", timeout: 10000,
      });
      assert.equal(status.status, 0, status.stderr);
      assert.equal(JSON.parse(status.stdout).status, "completed");
    }, { remote: repo.remote });
  });
});

test("orcell exec reports a usage limit and resumes from the earlier JSONL", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async () => {
      await installExecFixture(repo);
      const failed = execWorkflow(repo, { ORCELL_WORKFLOW_LOCAL_MODE: "quota-message" });
      assert.equal(failed.output.ok, false);
      assert.equal(failed.output.reason, "long_wait");
      const printed = failed.stderr.split("\n")
        .filter((line) => line.startsWith("[orcell-development] "))
        .map((line) => JSON.parse(line.slice("[orcell-development] ".length)));
      const run = await onlyFixtureRun(repo);
      const { records } = await assertOnlyRunLogAndState(repo, run);
      for (const events of [printed, records.filter((entry) => entry.type === "development.stage")]) {
        const stopped = events.find((entry) => entry.stage === "planner" && entry.status === "stopped");
        assert.equal(stopped.reason, "quota_exhausted");
        assert.match(stopped.message, /You’ve hit your usage limit/);
        assert.equal(Date.parse(stopped.retryAt) > Date.now(), true);
      }
      const audit = records.findLast((entry) => entry.runFile === "audit/planner-1/record.json");
      assert.equal(audit.content.failure.kind, "quota_exhausted");

      const resumed = execWorkflow(repo, { ORCELL_WORKFLOW_CLOCK_OFFSET_MS: String(7 * 60 * 60 * 1000) });
      assert.equal(resumed.output.status, "completed", resumed.stderr);
      assert.notEqual(resumed.logPath, failed.logPath);
      const after = await onlyFixtureRun(repo);
      assert.equal(after.runId, run.runId);
      assert.deepEqual(await readdir(after.directory), ["state.json"]);
      const later = await readRunLog(resumed.logPath);
      assert.ok(later.some((entry) => entry.runFile === "audit/planner-2/record.json" && entry.runId === run.runId));
    }, { remote: repo.remote });
  });
});

test("a run saved as separate files by an older version still resumes", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async ({ cloud }) => {
      cloud.environmentVisible = false;
      const failed = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(failed.reason, "environment_unconfirmed");
      const run = await onlyFixtureRun(repo);
      const { logPath, records } = await assertOnlyRunLogAndState(repo, run);
      const names = [...new Set(records.filter((entry) => entry.runFile).map((entry) => entry.runFile))];
      const saved = await Promise.all(names.map(async (name) =>
        [join(run.directory, name), await runFiles.readFile(join(run.directory, name), "utf8")]));
      for (const [path, text] of saved) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, text);
      }
      await rm(logPath);
      cloud.environmentVisible = true;
      const resumed = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(resumed.ok, true, resumed.reason);
      await assert.rejects(readFile(join(run.directory, "audit", "implement-2", "record.json")));
    }, { remote: repo.remote });
  });
});

async function readRunLog(path) {
  return (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

async function assertOnlyRunLogAndState(repo, run) {
  const root = join(repo.root, ".workflow");
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    // `orcell exec` keeps its compiled workflow in an artifact directory.
    .filter((name) => !name.startsWith("artifact-"))
    .sort();
  const logs = files.filter((name) => /^[^/]+\.jsonl$/.test(name));
  assert.equal(logs.length, 1, files.join(", "));
  assert.deepEqual(files, [logs[0], `development/fixture-plan/${run.runId}/state.json`].sort());
  const logPath = join(root, logs[0]);
  return { logPath, records: await readRunLog(logPath), text: await readFile(logPath, "utf8") };
}

async function onlyFixtureRun(repo) {
  const planDir = join(repo.stateRoot, "fixture-plan");
  const runs = (await readdir(planDir)).filter((name) => name.startsWith("run-"));
  assert.equal(runs.length, 1);
  const plan = await planApi.loadPlan(repo.planPath);
  const loaded = await stateApi.loadRun({
    stateRoot: repo.stateRoot,
    planId: "fixture-plan",
    runId: runs[0],
    planHash: plan.hash,
  });
  assert.equal(loaded.ok, true, loaded.reason);
  return {
    runId: runs[0],
    planHash: plan.hash,
    directory: join(planDir, runs[0]),
    state: loaded.state,
  };
}

test("resumes after interruption without repeating a completed implement", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async ({ cloud }) => {
      process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
      const initialized = await workflowApi.initializeWorkflow({
        cwd: repo.root,
        planPath: repo.planPath,
        settings: settings(repo, { remote: repo.remote }),
      });
      const planned = await workflowApi.runPlannerStage(initialized.context);
      assert.equal(planned.ok, true, planned.reason);
      const developed = await workflowApi.runDeveloperStage(planned.context, planned.prompt);
      assert.equal(developed.ok, true, developed.reason);
      const launches = cloud.launches;
      const resumed = await workflowApi.initializeWorkflow({
        cwd: repo.root,
        planPath: repo.planPath,
        settings: settings(repo, { remote: repo.remote }),
      });
      assert.equal(resumed.resumed, true);
      const finished = await runWorkflow(repo, { runId: resumed.context.runId });
      assert.equal(finished.ok, true, finished.reason);
      assert.equal(cloud.launches, launches);
    }, { remote: repo.remote });
  });
});

test("falls back to a new Codex session when configured", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async ({ fixtureDirectory }) => {
      const result = await runWorkflow(repo, {
        remote: repo.remote,
        developerProvider: "cursor",
        providerSwitch: "fallback",
        fallbackProvider: "codex",
      });
      assert.equal(result.ok, true, result.reason);
      assert.equal(await launchCount(join(fixtureDirectory, "cloud-launches.log")) >= 1, true);
    }, {
      remote: repo.remote,
      cursorQuota: { "Retry-After": "28800" },
    });
  });
});

test("accepts a Discord human answer from the configured user", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async ({ fixtureDirectory }) => {
      const result = await runWorkflow(repo, { remote: repo.remote, settings: { plannerModel: "fixture-planner" } });
      assert.equal(result.ok, true, result.reason);
      const models = await readFile(join(fixtureDirectory, "local-models.log"), "utf8");
      assert.deepEqual(models.trim().split("\n"), ["fixture-planner", "fixture-planner", "default"]);
      await assertOnlyRunLogAndState(repo, await onlyFixtureRun(repo));
    }, {
      remote: repo.remote,
      localMode: "decision",
      answers: [
        {
          t: "MESSAGE_CREATE",
          d: {
            guild_id: "server-1",
            channel_id: "channel-1",
            author: { id: "user-1", bot: false },
            content: "decision-1: read-only",
          },
        },
        {
          t: "MESSAGE_CREATE",
          d: {
            guild_id: "server-1",
            channel_id: "channel-1",
            author: { id: "user-1", bot: false },
            content: "accept",
          },
        },
      ],
    });
  });
});

test("rejects an unauthorized Discord answer", async () => {
  const accepted = discordApi.acceptDiscordAnswer(
    {
      t: "MESSAGE_CREATE",
      d: {
        guild_id: "server-1",
        channel_id: "channel-1",
        author: { id: "intruder", bot: false },
        content: "decision-1: read-only",
      },
    },
    { serverId: "server-1", channelId: "channel-1", userId: "user-1" },
    { decisionId: "decision-1", options: ["read-only", "workspace-write"] },
  );
  assert.equal(accepted.ok, false);
  assert.equal(accepted.reason, "unauthorized");
});

test("does not repeat a completed workflow operation", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async ({ cloud }) => {
      const first = await runWorkflow(repo, { remote: repo.remote });
      assert.equal(first.ok, true, first.reason);
      const launches = cloud.launches;
      const second = await workflowApi.initializeWorkflow({
        cwd: repo.root,
        planPath: repo.planPath,
        settings: settings(repo, { remote: repo.remote }),
      });
      assert.equal(second.completed, true);
      const reused = await runWorkflow(repo, { runId: second.context.runId });
      assert.equal(reused.reused, true);
      assert.equal(cloud.launches, launches);
    }, { remote: repo.remote });
  });
});

test("blocks a Git identity conflict", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async () => {
      process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
      const initialized = await workflowApi.initializeWorkflow({
        cwd: repo.root,
        planPath: repo.planPath,
        settings: settings(repo, { remote: repo.remote }),
      });
      const other = await mkdtemp(join(tmpdir(), "orcell-dev-other-"));
      git(other, ["clone", repo.remote, "."]);
      git(other, ["config", "user.name", "Other"]);
      git(other, ["config", "user.email", "other@example.test"]);
      await writeFile(join(other, "other.txt"), "moved\n");
      git(other, ["add", "--", "other.txt"]);
      git(other, ["commit", "-m", "move remote"]);
      git(other, ["push", "origin", "main"]);
      await rm(other, { recursive: true, force: true });
      const planned = await workflowApi.runPlannerStage(initialized.context);
      const developed = await workflowApi.runDeveloperStage(planned.context, planned.prompt);
      const synced = await workflowApi.runSyncStage(developed.context, developed);
      assert.equal(synced.ok, false);
      assert.equal(synced.reason, "git_identity_conflict");
    }, { remote: repo.remote });
  });
});

test("blocks a session identity conflict", async () => {
  const { verifyResumeIdentity } = await import(
    pathToFileURL(join(process.cwd(), "development/lib/invocation.mjs")).href
  );
  const conflict = verifyResumeIdentity({
    provider: "cursor",
    sessionProvider: "cursor",
    sessionId: "bc-11111111-1111-4111-8111-000000000001",
    confirmedSessionId: "bc-11111111-1111-4111-8111-000000000002",
    workspace: "/tmp/a",
    sessionWorkspace: "/tmp/a",
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, "session_mismatch");
});


test("requires the current decision ID and a listed Discord option", () => {
  const config = { serverId: "server-1", channelId: "channel-1", userId: "user-1" };
  const decision = { decisionId: "decision-1", options: ["accept", "reject"] };
  const answer = content => discordApi.acceptDiscordAnswer({ t: "MESSAGE_CREATE", d: {
    guild_id: "server-1", channel_id: "channel-1", author: { id: "user-1" }, content,
  } }, config, decision);
  assert.equal(answer("accept").ok, false);
  assert.equal(answer("decision-other: accept").ok, false);
  assert.equal(answer("decision-1: 3").ok, false);
  assert.equal(answer("decision-1: 2").answer, "reject");
});

test("restarts final acceptance without another agent invocation", async () => {
  await withRepo(async repo => {
    await withFixtures(async ({ cloud }) => {
      const paused = await runWorkflow(repo, { runId: "fixture-resume" });
      assert.equal(paused.reason, "pending_decision");
      const count = cloud.launches;
      // A new gateway connection supplies the explicit acceptance ID.
      discordApi.setDiscordTransportForTest({
        rest: async () => ({ ok: true, body: { id: "message" } }),
        openGateway: async () => ({ next: async () => ({ t: "MESSAGE_CREATE", d: {
          guild_id: "server-1", channel_id: "channel-1", author: { id: "user-1" },
          content: "accept-fixture-resume: accept",
        } }), close: async () => {} }),
      });
      const resumed = await runWorkflow(repo, { runId: "fixture-resume" });
      assert.equal(resumed.status, "completed", resumed.reason);
      assert.equal(cloud.launches, count);
    }, { remote: repo.remote, answers: [] });
  });
});

test("verification subprocesses do not inherit provider or Discord credentials", async () => {
  const { verificationEnvironment } = await import("../development/lib/verify.mjs");
  const env = verificationEnvironment({ PATH: "/bin", HOME: "/home/controller", CURSOR_API_KEY: "secret", DISCORD_BOT_TOKEN: "secret", OPENAI_API_KEY: "secret", GITHUB_TOKEN: "secret", SSH_AUTH_SOCK: "secret" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/controller" });
});

test("protected controller changes stop synchronization before candidate code runs", async () => {
  await withRepo(async repo => {
    await withFixtures(async ({ fixtureDirectory }) => {
      process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
      const initialized = await workflowApi.initializeWorkflow({
        cwd: repo.root, planPath: repo.planPath,
        settings: settings(repo, { settings: { protectController: true } }),
      });
      const planned = await workflowApi.runPlannerStage(initialized.context);
      const developed = await workflowApi.runDeveloperStage(planned.context, planned.prompt);
      assert.equal(developed.ok, true, developed.reason);
      const synced = await workflowApi.runSyncStage(developed.context, developed);
      assert.equal(synced.ok, false);
      assert.equal(synced.reason, "protected_path_changed");
      assert.deepEqual(synced.paths, ["development/controller.mjs"]);
      assert.equal(git(repo.root, ["status", "--porcelain"]), "");
      assert.equal(await launchCount(join(fixtureDirectory, "review-launches.log")), 0);
    }, { remote: repo.remote, changeController: true });
  });
});

test("refuses a candidate ref that moved after the completed cloud invocation", async () => {
  await withRepo(async repo => {
    await withFixtures(async () => {
      process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
      const initialized = await workflowApi.initializeWorkflow({
        cwd: repo.root, planPath: repo.planPath, settings: settings(repo),
      });
      const planned = await workflowApi.runPlannerStage(initialized.context);
      const developed = await workflowApi.runDeveloperStage(planned.context, planned.prompt);
      assert.equal(developed.ok, true, developed.reason);
      git(repo.root, ["push", "--force", "origin", "HEAD:refs/heads/cursor/candidate-1"]);
      const synced = await workflowApi.runSyncStage(developed.context, developed);
      assert.equal(synced.ok, false);
      assert.equal(synced.reason, "git_identity_conflict");
      assert.equal(git(repo.root, ["status", "--porcelain"]), "");
    }, { remote: repo.remote });
  });
});

test("confirms the implementer-reported candidate when Cursor git metadata names another branch", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async () => {
      process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
      const initialized = await workflowApi.initializeWorkflow({
        cwd: repo.root, planPath: repo.planPath, settings: settings(repo, { remote: repo.remote }),
      });
      const planned = await workflowApi.runPlannerStage(initialized.context);
      const developed = await workflowApi.runDeveloperStage(planned.context, planned.prompt);
      assert.equal(developed.ok, true, developed.reason);
      assert.equal(developed.candidateBranch, "candidate/selfhost.1");
      assert.equal(developed.candidateSha, git(repo.remote, ["rev-parse", "refs/heads/candidate/selfhost.1"]));
    }, {
      remote: repo.remote,
      candidateBranch: "candidate/selfhost.1",
      cursorGitBranch: "cursor/self-hosting-compiler-frontend-8dd8",
    });
  });
});

test("rejects a missing reported candidate branch, a SHA mismatch, and a Cursor-only branch", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async () => {
      process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
      const initialized = await workflowApi.initializeWorkflow({
        cwd: repo.root, planPath: repo.planPath, settings: settings(repo, { remote: repo.remote }),
      });
      const planned = await workflowApi.runPlannerStage(initialized.context);
      const missing = await workflowApi.runDeveloperStage(planned.context, planned.prompt);
      assert.equal(missing.ok, false);
      assert.equal(missing.reason, "candidate_branch_unconfirmed");
    }, { remote: repo.remote, omitReportedCandidate: true, cursorGitBranch: "cursor/candidate-1" });
  });
  await withRepo(async (repo) => {
    await withFixtures(async () => {
      process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
      const initialized = await workflowApi.initializeWorkflow({
        cwd: repo.root, planPath: repo.planPath, settings: settings(repo, { remote: repo.remote }),
      });
      const planned = await workflowApi.runPlannerStage(initialized.context);
      const mismatched = await workflowApi.runDeveloperStage(planned.context, planned.prompt);
      assert.equal(mismatched.ok, false);
      assert.equal(mismatched.reason, "candidate_sha_unconfirmed");
    }, {
      remote: repo.remote,
      candidateBranch: "candidate/selfhost.1",
      reportedSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      cursorGitBranch: "cursor/candidate-1",
    });
  });
  await withRepo(async (repo) => {
    await withFixtures(async () => {
      process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
      const initialized = await workflowApi.initializeWorkflow({
        cwd: repo.root, planPath: repo.planPath, settings: settings(repo, { remote: repo.remote }),
      });
      const planned = await workflowApi.runPlannerStage(initialized.context);
      const absent = await workflowApi.runDeveloperStage(planned.context, planned.prompt);
      assert.equal(absent.ok, false);
      assert.equal(absent.reason, "candidate_sha_unconfirmed");
    }, {
      remote: repo.remote,
      candidateBranch: "cursor/candidate-1",
      reportedBranch: "candidate/missing",
      cursorGitBranch: "cursor/candidate-1",
    });
  });
});

test("verify accepts a dirty checkout when it matches the candidate branch", async () => {
  await withRepo(async (repo) => {
    await withFixtures(async () => {
      process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
      const initialized = await workflowApi.initializeWorkflow({
        cwd: repo.root, planPath: repo.planPath, settings: settings(repo, { remote: repo.remote }),
      });
      const planned = await workflowApi.runPlannerStage(initialized.context);
      const developed = await workflowApi.runDeveloperStage(planned.context, planned.prompt);
      assert.equal(developed.ok, true, developed.reason);
      const synced = await workflowApi.runSyncStage(developed.context, developed);
      assert.equal(synced.ok, true, synced.reason);
      assert.notEqual(git(repo.root, ["status", "--porcelain"]), "");
      const verified = await workflowApi.runVerifyStage(synced.context);
      assert.equal(verified.ok, true, verified.reason);
      await writeFile(join(repo.root, "unrelated.txt"), "keep my local changes\n");
      const mismatched = await workflowApi.runVerifyStage(verified.context);
      assert.equal(mismatched.ok, false);
      assert.equal(mismatched.reason, "candidate_mismatch");
    }, { remote: repo.remote });
  });
});

test("development verification runs on the host without Docker", async () => {
  const { runVerification } = await import("../development/lib/verify.mjs");
  await withRepo(async (repo) => {
    const verified = await runVerification({
      cwd: repo.root,
      logDirectory: join(repo.root, ".workflow", "host-verify"),
      commands: [{ executable: "pnpm", args: ["--version"] }],
    }, new AbortController().signal);
    assert.equal(verified.ok, true, verified.reason);
  });
});

test("never overwrites independent local work during candidate synchronization", async () => {
  await withRepo(async repo => {
    await withFixtures(async () => {
      process.env.ORCELL_WORKFLOW_REMOTE = repo.remote;
      const initialized = await workflowApi.initializeWorkflow({
        cwd: repo.root, planPath: repo.planPath, settings: settings(repo),
      });
      const planned = await workflowApi.runPlannerStage(initialized.context);
      const developed = await workflowApi.runDeveloperStage(planned.context, planned.prompt);
      assert.equal(developed.ok, true, developed.reason);
      await writeFile(join(repo.root, "unrelated.txt"), "keep my local changes\n");
      const synced = await workflowApi.runSyncStage(developed.context, developed);
      assert.equal(synced.ok, false);
      assert.equal(synced.reason, "workspace_changed");
      assert.equal(await readFile(join(repo.root, "unrelated.txt"), "utf8"), "keep my local changes\n");
    }, { remote: repo.remote });
  });
});

test("Cloud resume flag rejection stops for controller repair without repeating the fix", async () => {
  await withRepo(async repo => {
    await withFixtures(async ({ fixtureDirectory, notifications }) => {
      const stopped = await runWorkflow(repo, {
        remote: repo.remote, developerProvider: "codex", providerSwitch: "wait",
        settings: { fallbackProvider: null, fallbackModel: null },
      });
      assert.equal(stopped.reason, "cloud_resume_model_or_environment_override");
      assert.ok(notifications.some(text => text.includes("[Controller Repair]")));
      assert.equal((await onlyFixtureRun(repo)).state.currentStage, "fix");
      assert.equal(await launchCount(join(fixtureDirectory, "cloud-launches.log")), 2);
    }, { remote: repo.remote, cloudMode: "blocked-fix" });
  });
});

for (const [mode, reason, launches] of [
  ["network-once", null, 2],
  ["network-always", "retry_limit", 3],
  ["uncertain-stream", "uncertain_result", 1],
]) {
  test(`Cloud network routing: ${mode}`, async () => {
    await withRepo(async repo => {
      await withFixtures(async ({ fixtureDirectory, notifications }) => {
        const result = await runWorkflow(repo, {
          remote: repo.remote, developerProvider: "codex",
          settings: { maxAttempts: 3, fallbackProvider: null, fallbackModel: null },
        });
        assert.equal(result.ok, reason === null, result.reason);
        if (reason) assert.equal(result.reason, reason);
        assert.equal(await launchCount(join(fixtureDirectory, "cloud-launches.log")), launches);
        assert.equal(notifications.some(text => text.includes("[Controller Repair]")), false);
        assert.equal(notifications.some(text => text.includes("[Human Decision]")), !!reason);
      }, { remote: repo.remote, cloudMode: mode });
    });
  });
}

test("scope ambiguity resumes the phase planner and reviewer once, with no score-based repair", async () => {
  await withRepo(async repo => {
    await withFixtures(async ({ fixtureDirectory }) => {
      const result = await runWorkflow(repo, { remote: repo.remote, developerProvider: "codex" });
      assert.equal(result.ok, true, result.reason);
      const events = (await readFile(join(fixtureDirectory, "sessions.jsonl"), "utf8"))
        .trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(events.map(e => e.role), ["planner", "developer", "reviewer", "planner", "reviewer"]);
      assert.equal(events[0].session, events[3].session);
      assert.equal(events[2].session, events[4].session);
      assert.match(events[2].stdin, /Check work.txt against fixture tests/);
      assert.match(events[3].stdin, /Does the fixture require/);
      assert.match(events[4].stdin, /Planner clarification:/);
      const log = await readFile(join(repo.root, ".workflow", result.context.runId + ".jsonl"), "utf8");
      const report = log.trim().split("\n").map(line => JSON.parse(line)).find(e => e.type === "development.quality");
      assert.equal(report.score, 32);
      assert.equal(report.repairs, 0);
      assert.equal(report.invocations, 5);
      assert.equal(report.cost, null);
      assert.equal(report.verdict, "PASS");
    }, { remote: repo.remote, localMode: "clarify" });
  });
});

test("repeated verification failure consults the original planner before the second fix", async () => {
  await withRepo(async repo => {
    await withFixtures(async ({ fixtureDirectory }) => {
      const result = await runWorkflow(repo, { remote: repo.remote, developerProvider: "codex" });
      assert.equal(result.ok, true, result.reason);
      const events = (await readFile(join(fixtureDirectory, "sessions.jsonl"), "utf8"))
        .trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(events.map(e => e.role), ["planner", "developer", "developer", "planner", "developer", "reviewer"]);
      assert.equal(events[0].session, events[3].session);
      assert.equal(events[1].session, events[4].session);
      const log = await readFile(join(repo.root, ".workflow", result.context.runId + ".jsonl"), "utf8");
      const report = log.trim().split("\n").map(line => JSON.parse(line)).find(e => e.type === "development.quality");
      assert.equal(report.repairs, 2);
    }, { remote: repo.remote, cloudMode: "fail-twice" });
  });
});

test("planner escalates unresolved review scope to the owner and records the answer", async () => {
  await withRepo(async repo => {
    const answers = ["consult-review-1: read-only", "accept"].map(content => ({
      t: "MESSAGE_CREATE", d: { guild_id: "server-1", channel_id: "channel-1",
        author: { id: "user-1", bot: false }, content },
    }));
    await withFixtures(async ({ fixtureDirectory }) => {
      const result = await runWorkflow(repo, { remote: repo.remote, developerProvider: "codex" });
      assert.equal(result.ok, true, result.reason);
      const last = JSON.parse(await readFile(join(fixtureDirectory, "last-local.json"), "utf8"));
      assert.match(last.stdin, /Owner decision: Which sandbox.*read-only/);
      const log = await readFile(join(repo.root, ".workflow", result.context.runId + ".jsonl"), "utf8");
      assert.match(log, /decisions\.json/);
    }, { remote: repo.remote, localMode: "consult-owner", answers });
  });
});

test("quota waits resume planner, repair and review at each reset without restarting the phase", async () => {
  await withRepo(async repo => {
    const clock = fixtureClock();
    await withFixtures(async ({ fixtureDirectory }) => {
      const result = await runWorkflow(repo, { remote: repo.remote, developerProvider: "codex" });
      assert.equal(result.ok, true, result.reason);
      assert.equal(clock.now(), Date.parse("2026-12-29T08:00:00.000Z"));
      const events = (await readFile(join(fixtureDirectory, "sessions.jsonl"), "utf8"))
        .trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(events.map(e => e.role), ["planner", "developer", "developer", "reviewer"]);
      assert.equal(events[1].session, events[2].session);
      const log = await readRunLog(join(repo.root, ".workflow", result.context.runId + ".jsonl"));
      const waits = log.filter(e => e.stage === "quotaWait" && e.status === "started");
      assert.deepEqual(waits.map(e => e.lastActionId), ["planner-1", "fix-1", "review-1"]);
    }, { remote: repo.remote, clock, localMode: "quota-roles", cloudMode: "quota-fix",
      retryAt: "2026-12-29T06:00:00.000Z" });
  });
});

test("quota without a reset time pauses without guessing a delay", async () => {
  await withRepo(async repo => {
    const clock = fixtureClock();
    const start = clock.now();
    await withFixtures(async ({ fixtureDirectory, notifications }) => {
      const result = await runWorkflow(repo, { remote: repo.remote, developerProvider: "codex" });
      assert.equal(result.reason, "unknown_recovery_time");
      assert.equal(clock.now(), start);
      assert.equal(await launchCount(join(fixtureDirectory, "cloud-launches.log")), 1);
      assert.ok(notifications.some(text => text.includes("Quota Pause")));
    }, { remote: repo.remote, clock, cloudMode: "quota-unknown" });
  });
});
