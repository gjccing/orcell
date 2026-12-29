import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const planApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/plan.mjs")).href
);
const stateApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/run-state.mjs")).href
);

const examplePlanPath = join(process.cwd(), "development/plans/example.md");

function validPlanMarkdown(overrides = {}) {
  const manifest = {
    planId: "fixture-plan",
    phases: [
      {
        phaseId: "fixture.1",
        goal: "Load a fixture plan.",
        scope: "Local fixtures only.",
        constraints: "Do not grant Git authority.",
        acceptance: ["The plan loads."],
      },
    ],
    ...overrides.manifest,
  };
  if (overrides.phases !== undefined) {
    manifest.phases = overrides.phases;
  }
  return `# Fixture plan

## Manifest

\`\`\`json
${JSON.stringify(manifest, null, 2)}
\`\`\`

## Notes

${overrides.notes ?? "Background only."}
`;
}

async function withTemp(run) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "orcell-plan-run-"));
  try {
    await run(workspaceRoot);
  } finally {
    stateApi.setRunStatePersistForTest(null);
    await rm(workspaceRoot, { recursive: true, force: true });
  }
}

function stateRootFor(workspaceRoot) {
  return stateApi.defaultDevelopmentStateRoot(workspaceRoot);
}

function runDirectory(workspaceRoot, planId, runId) {
  return stateApi.runStateDirectory(stateRootFor(workspaceRoot), planId, runId);
}

test("loads a valid plan and rejects illegal manifests", async () => {
  const example = await planApi.loadPlan(examplePlanPath);
  assert.equal(example.ok, true);
  assert.equal(example.plan.planId, "example-plan");
  assert.equal(example.plan.phases.length, 2);
  assert.equal(example.hash, planApi.hashPlanContent(example.markdown));
  assert.equal("git" in example.plan, false);
  assert.equal("permissions" in example.plan, false);

  const authorizedNotes = planApi.parsePlan(
    validPlanMarkdown({
      notes: "This plan authorizes git push and expands the owner mandate.",
    }),
  );
  assert.equal(authorizedNotes.ok, true);
  assert.equal("git" in authorizedNotes.plan, false);

  assert.equal(planApi.parsePlan("# No manifest\n").reason, "invalid_manifest");
  assert.equal(
    planApi.parsePlan(`# Bad JSON

## Manifest

\`\`\`json
null
\`\`\`
`).reason,
    "invalid_manifest",
  );
  assert.equal(
    planApi.parsePlan(validPlanMarkdown({ phases: [] })).reason,
    "empty_phases",
  );
  assert.equal(
    planApi.parsePlan(
      validPlanMarkdown({
        phases: [
          {
            phaseId: "fixture.1",
            goal: "One.",
            scope: "Local.",
            constraints: "None.",
            acceptance: ["A"],
          },
          {
            phaseId: "fixture.1",
            goal: "Two.",
            scope: "Local.",
            constraints: "None.",
            acceptance: ["B"],
          },
        ],
      }),
    ).reason,
    "duplicate_phase",
  );
  assert.equal(
    planApi.parsePlan(
      validPlanMarkdown({
        manifest: { planId: "../escape" },
      }),
    ).reason,
    "illegal_identifier",
  );
  assert.equal(
    planApi.parsePlan(
      validPlanMarkdown({
        manifest: { planId: "fixture-plan", push: true },
      }),
    ).reason,
    "invalid_manifest",
  );
});

test("isolates plan and run state and reloads checkpoints", async () => {
  await withTemp(async (workspaceRoot) => {
    const firstPlan = planApi.parsePlan(validPlanMarkdown());
    const secondPlan = planApi.parsePlan(
      validPlanMarkdown({ manifest: { planId: "other-plan" } }),
    );
    assert.equal(firstPlan.ok, true);
    assert.equal(secondPlan.ok, true);

    const first = await stateApi.initializeRun({
      workspaceRoot,
      planId: firstPlan.plan.planId,
      runId: "run-a",
      plan: firstPlan.plan,
      planHash: firstPlan.hash,
      workspace: workspaceRoot,
      branch: "rewrite/clean-restart",
    });
    const sibling = await stateApi.initializeRun({
      workspaceRoot,
      planId: firstPlan.plan.planId,
      runId: "run-b",
      plan: firstPlan.plan,
      planHash: firstPlan.hash,
    });
    const other = await stateApi.initializeRun({
      workspaceRoot,
      planId: secondPlan.plan.planId,
      runId: "run-a",
      plan: secondPlan.plan,
      planHash: secondPlan.hash,
    });
    assert.equal(first.ok, true);
    assert.equal(sibling.ok, true);
    assert.equal(other.ok, true);
    assert.equal(first.state.baseSha, null);
    assert.equal(first.state.sessionId, null);
    assert.equal(first.state.reviewVerdict, null);
    assert.equal(first.state.currentPhase, "fixture.1");

    const loaded = await stateApi.loadRun({
      workspaceRoot,
      planId: "fixture-plan",
      runId: "run-a",
      planHash: firstPlan.hash,
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.state.runId, "run-a");
    assert.equal(loaded.state.branch, "rewrite/clean-restart");

    const updated = await stateApi.updateRun({
      workspaceRoot,
      planId: "fixture-plan",
      runId: "run-a",
      planHash: firstPlan.hash,
      patch: {
        status: "running",
        currentStage: "implement",
        attempts: 1,
      },
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.state.status, "running");

    const reloaded = await stateApi.loadRun({
      workspaceRoot,
      planId: "fixture-plan",
      runId: "run-a",
      planHash: firstPlan.hash,
    });
    assert.equal(reloaded.state.status, "running");
    assert.equal(reloaded.state.currentStage, "implement");
    assert.equal(reloaded.state.attempts, 1);

    const siblingLoaded = await stateApi.loadRun({
      workspaceRoot,
      planId: "fixture-plan",
      runId: "run-b",
      planHash: firstPlan.hash,
    });
    const otherLoaded = await stateApi.loadRun({
      workspaceRoot,
      planId: "other-plan",
      runId: "run-a",
      planHash: secondPlan.hash,
    });
    assert.equal(siblingLoaded.state.status, "initialized");
    assert.equal(otherLoaded.state.planId, "other-plan");
    assert.equal(otherLoaded.state.status, "initialized");

    const history = await stateApi.loadHistory({
      workspaceRoot,
      planId: "fixture-plan",
      runId: "run-a",
    });
    assert.equal(history.ok, true);
    assert.equal(history.entries.length >= 2, true);
    assert.equal(history.entries[0].event, "initialized");
    assert.equal(history.entries[0].phase, "fixture.1");
    assert.equal(history.entries.at(-1).event, "updated");
    assert.equal(history.entries.at(-1).phase, "fixture.1");
    assert.equal(history.entries.at(-1).stage, "implement");
  });
});

test("rejects a changed plan hash and preserves corrupt or completed state", async () => {
  await withTemp(async (workspaceRoot) => {
    const plan = planApi.parsePlan(validPlanMarkdown());
    const initialized = await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-hash",
      plan: plan.plan,
      planHash: plan.hash,
    });
    assert.equal(initialized.ok, true);

    const changed = await stateApi.loadRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-hash",
      planHash: "0".repeat(64),
    });
    assert.equal(changed.ok, false);
    assert.equal(changed.reason, "plan_changed");
    assert.equal(changed.state.planHash, plan.hash);

    const blockedUpdate = await stateApi.updateRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-hash",
      planHash: "0".repeat(64),
      patch: { status: "running" },
    });
    assert.equal(blockedUpdate.ok, false);
    assert.equal(blockedUpdate.reason, "plan_changed");

    const statePath = join(
      runDirectory(workspaceRoot, plan.plan.planId, "run-hash"),
      "state.json",
    );
    const original = await readFile(statePath, "utf8");

    await writeFile(statePath, "{not-json");
    const corrupt = await stateApi.loadRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-hash",
    });
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.reason, "invalid_state");
    const reinitCorrupt = await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-hash",
      plan: plan.plan,
      planHash: plan.hash,
    });
    assert.equal(reinitCorrupt.ok, false);
    assert.equal(reinitCorrupt.reason, "invalid_state");
    assert.equal(await readFile(statePath, "utf8"), "{not-json");

    await writeFile(statePath, "null\n");
    const nullState = await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-hash",
      plan: plan.plan,
      planHash: plan.hash,
    });
    assert.equal(nullState.reason, "invalid_state");
    assert.equal(await readFile(statePath, "utf8"), "null\n");

    await writeFile(statePath, original);
    const completed = await stateApi.updateRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-hash",
      planHash: plan.hash,
      patch: { status: "completed", reviewVerdict: "PASS" },
    });
    assert.equal(completed.ok, true);
    const completedBody = await readFile(statePath, "utf8");
    const reinitCompleted = await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-hash",
      plan: plan.plan,
      planHash: plan.hash,
    });
    assert.equal(reinitCompleted.ok, false);
    assert.equal(reinitCompleted.reason, "completed_run");
    const mutateCompleted = await stateApi.updateRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-hash",
      planHash: plan.hash,
      patch: { status: "running" },
    });
    assert.equal(mutateCompleted.reason, "completed_run");
    const intentCompleted = await stateApi.saveIntent({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-hash",
      planHash: plan.hash,
      intent: { actionId: "after-complete", kind: "agent_invoke" },
    });
    assert.equal(intentCompleted.reason, "completed_run");
    assert.equal(await readFile(statePath, "utf8"), completedBody);
  });
});

test("keeps unfinished intent and original state after a failed write", async () => {
  await withTemp(async (workspaceRoot) => {
    const plan = planApi.parsePlan(validPlanMarkdown());
    await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-intent",
      plan: plan.plan,
      planHash: plan.hash,
    });

    const intent = await stateApi.saveIntent({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-intent",
      planHash: plan.hash,
      intent: {
        actionId: "invoke-1",
        kind: "agent_invoke",
        logRef: "logs/invoke-1.json",
      },
    });
    assert.equal(intent.ok, true);
    assert.equal(intent.unfinishedIntent, true);

    const reloaded = await stateApi.loadRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-intent",
      planHash: plan.hash,
    });
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.unfinishedIntent, true);
    assert.equal(reloaded.state.pendingAction.status, "intent");
    assert.equal(reloaded.state.pendingAction.outcome, null);

    const blocked = await stateApi.updateRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-intent",
      planHash: plan.hash,
      patch: { status: "running" },
    });
    assert.equal(blocked.reason, "unfinished_intent");
    const skipPhase = await stateApi.updateRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-intent",
      planHash: plan.hash,
      patch: { currentPhase: "fixture.2" },
    });
    assert.equal(skipPhase.reason, "unfinished_intent");
    const paused = await stateApi.updateRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-intent",
      planHash: plan.hash,
      patch: { status: "paused", failureReason: "waiting" },
    });
    assert.equal(paused.ok, true);
    assert.equal(paused.unfinishedIntent, true);
    assert.equal(paused.state.pendingAction.actionId, "invoke-1");

    const retry = await stateApi.saveIntent({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-intent",
      planHash: plan.hash,
      intent: {
        actionId: "invoke-2",
        kind: "agent_invoke",
      },
    });
    assert.equal(retry.reason, "unfinished_intent");

    const stateDirectory = runDirectory(
      workspaceRoot,
      plan.plan.planId,
      "run-intent",
    );
    const statePath = join(stateDirectory, "state.json");
    const beforeFailure = await readFile(statePath, "utf8");
    stateApi.setRunStatePersistForTest({
      writeFile: async () => {
        throw new Error("fixture write failure");
      },
      rename: async () => {
        throw new Error("rename must not run after a write failure");
      },
    });
    const failed = await stateApi.saveOutcome({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-intent",
      planHash: plan.hash,
      outcome: {
        actionId: "invoke-1",
        result: "recorded",
        logRef: "logs/invoke-1.json",
      },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, "persist_failed");
    assert.equal(await readFile(statePath, "utf8"), beforeFailure);
    assert.equal(
      (await readdir(stateDirectory)).some((name) => name.endsWith(".tmp")),
      false,
    );

    stateApi.setRunStatePersistForTest(null);
    const outcome = await stateApi.saveOutcome({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-intent",
      planHash: plan.hash,
      outcome: {
        actionId: "invoke-1",
        result: "recorded",
        logRef: "logs/invoke-1.json",
      },
    });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.unfinishedIntent, false);
    assert.equal(outcome.state.pendingAction.status, "outcome");
    const history = await stateApi.loadHistory({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-intent",
    });
    const outcomeEvent = history.entries.find((entry) => entry.event === "outcome");
    assert.equal(outcomeEvent.actionId, "invoke-1");
    assert.equal(outcomeEvent.kind, "agent_invoke");
    assert.equal(outcomeEvent.phase, "fixture.1");
    assert.equal(outcomeEvent.actionStatus, "outcome");
    assert.equal(outcomeEvent.outcome.result, "recorded");
  });
});

test("rejects illegal identifiers before they can escape the state directory", async () => {
  await withTemp(async (workspaceRoot) => {
    const outside = join(workspaceRoot, "escape");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "marker.txt"), "keep\n");

    const stateRoot = stateRootFor(workspaceRoot);
    assert.throws(
      () => stateApi.runStateDirectory(stateRoot, "../escape", "run-a"),
      /safe identifier/,
    );
    assert.throws(
      () => stateApi.runStateDirectory(stateRoot, "fixture-plan", "../../escape"),
      /safe identifier/,
    );
    await assert.rejects(
      () =>
        stateApi.initializeRun({
          workspaceRoot,
          planId: "../escape",
          runId: "run-a",
          plan: { planId: "../escape", phases: [{ phaseId: "fixture.1" }] },
          planHash: "abc",
        }),
      /safe identifier/,
    );
    assert.equal(await readFile(join(outside, "marker.txt"), "utf8"), "keep\n");
    await assert.rejects(() =>
      readFile(
        join(workspaceRoot, ".workflow", "development", "escape", "run-a", "state.json"),
        "utf8",
      ),
    );
  });
});

test("rejects state that stores a prompt or raw agent response", async () => {
  await withTemp(async (workspaceRoot) => {
    const plan = planApi.parsePlan(validPlanMarkdown());
    await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-secret",
      plan: plan.plan,
      planHash: plan.hash,
    });
    const rejected = await stateApi.updateRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-secret",
      planHash: plan.hash,
      patch: {
        prompt: "complete prompt",
        rawResponse: "raw agent response",
      },
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "invalid_patch");
    const loaded = await stateApi.loadRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-secret",
      planHash: plan.hash,
    });
    assert.equal(loaded.state.status, "initialized");
    assert.equal("prompt" in loaded.state, false);
  });
});

test("keeps checkpoint state unchanged when the authoritative write fails", async () => {
  await withTemp(async (workspaceRoot) => {
    const plan = planApi.parsePlan(validPlanMarkdown());
    const initialized = await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-atomic",
      plan: plan.plan,
      planHash: plan.hash,
    });
    const stateDirectory = runDirectory(workspaceRoot, plan.plan.planId, "run-atomic");
    const statePath = join(stateDirectory, "state.json");
    const before = await readFile(statePath, "utf8");
    stateApi.setRunStatePersistForTest({
      writeFile: async () => {
        throw new Error("fixture checkpoint write failure");
      },
      rename: async () => {
        throw new Error("rename must not run after a write failure");
      },
    });
    const failed = await stateApi.updateRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-atomic",
      planHash: plan.hash,
      patch: { status: "running", currentStage: "implement" },
    });
    assert.equal(failed.reason, "persist_failed");
    assert.equal(await readFile(statePath, "utf8"), before);
    const reloaded = JSON.parse(before);
    assert.equal(reloaded.status, "initialized");
    assert.equal(reloaded.history.length, initialized.state.history.length);
    assert.equal(
      (await readdir(stateDirectory)).some((name) => name.endsWith(".tmp")),
      false,
    );
  });
});

test("rejects missing plan hashes, identity mismatches, and locked workspace identity", async () => {
  await withTemp(async (workspaceRoot) => {
    const plan = planApi.parsePlan(validPlanMarkdown());
    const missingHash = await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-id",
      plan: plan.plan,
    });
    assert.equal(missingHash.reason, "invalid_plan_hash");

    await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-id",
      plan: plan.plan,
      planHash: plan.hash,
      workspace: workspaceRoot,
      branch: "rewrite/clean-restart",
    });

    const missingUpdateHash = await stateApi.updateRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-id",
      patch: { status: "running" },
    });
    assert.equal(missingUpdateHash.reason, "invalid_plan_hash");

    const statePath = join(runDirectory(workspaceRoot, plan.plan.planId, "run-id"), "state.json");
    const original = JSON.parse(await readFile(statePath, "utf8"));
    original.planId = "other-plan";
    await writeFile(statePath, `${JSON.stringify(original, null, 2)}\n`);
    const mismatched = await stateApi.loadRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-id",
      planHash: plan.hash,
    });
    assert.equal(mismatched.reason, "identity_mismatch");
    const overwrite = await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-id",
      plan: plan.plan,
      planHash: plan.hash,
    });
    assert.equal(overwrite.reason, "identity_mismatch");
    assert.equal(JSON.parse(await readFile(statePath, "utf8")).planId, "other-plan");

    original.planId = plan.plan.planId;
    await writeFile(statePath, `${JSON.stringify(original, null, 2)}\n`);
    const locked = await stateApi.updateRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-id",
      planHash: plan.hash,
      patch: { branch: "other-branch" },
    });
    assert.equal(locked.reason, "identity_locked");
    assert.equal(JSON.parse(await readFile(statePath, "utf8")).branch, "rewrite/clean-restart");
  });
});

test("rejects a repeated actionId and accepts a retry with a new actionId", async () => {
  await withTemp(async (workspaceRoot) => {
    const plan = planApi.parsePlan(validPlanMarkdown());
    await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-action",
      plan: plan.plan,
      planHash: plan.hash,
    });
    await stateApi.saveIntent({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-action",
      planHash: plan.hash,
      intent: { actionId: "invoke-1", kind: "agent_invoke" },
    });
    const wrongOutcome = await stateApi.saveOutcome({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-action",
      planHash: plan.hash,
      outcome: { actionId: "invoke-other", result: "recorded" },
    });
    assert.equal(wrongOutcome.reason, "invalid_outcome");
    await stateApi.saveOutcome({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-action",
      planHash: plan.hash,
      outcome: { actionId: "invoke-1", result: "recorded" },
    });
    const duplicate = await stateApi.saveIntent({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-action",
      planHash: plan.hash,
      intent: { actionId: "invoke-1", kind: "agent_invoke" },
    });
    assert.equal(duplicate.reason, "duplicate_action");
    const retry = await stateApi.saveIntent({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-action",
      planHash: plan.hash,
      intent: { actionId: "invoke-2", kind: "agent_invoke" },
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.state.pendingAction.actionId, "invoke-2");
  });
});

test("stores run state under a caller-specified state root", async () => {
  await withTemp(async (workspaceRoot) => {
    const plan = planApi.parsePlan(validPlanMarkdown());
    const customRoot = join(workspaceRoot, "custom-state");
    await mkdir(customRoot, { recursive: true });
    const initialized = await stateApi.initializeRun({
      stateRoot: customRoot,
      planId: plan.plan.planId,
      runId: "run-custom",
      plan: plan.plan,
      planHash: plan.hash,
    });
    assert.equal(initialized.ok, true);
    const customPath = join(
      stateApi.runStateDirectory(customRoot, plan.plan.planId, "run-custom"),
      "state.json",
    );
    assert.equal(JSON.parse(await readFile(customPath, "utf8")).runId, "run-custom");
    await assert.rejects(() =>
      readFile(
        join(runDirectory(workspaceRoot, plan.plan.planId, "run-custom"), "state.json"),
        "utf8",
      ),
    );

    const outside = join(workspaceRoot, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "marker.txt"), "keep\n");
    await mkdir(join(customRoot, plan.plan.planId), { recursive: true });
    await symlink(outside, join(customRoot, plan.plan.planId, "run-link"));
    await assert.rejects(
      () =>
        stateApi.initializeRun({
          stateRoot: customRoot,
          planId: plan.plan.planId,
          runId: "run-link",
          plan: plan.plan,
          planHash: plan.hash,
        }),
      /escaped the state root/,
    );
    assert.equal(await readFile(join(outside, "marker.txt"), "utf8"), "keep\n");
  });
});

test("rejects inconsistent history and pending action without rewriting the file", async () => {
  await withTemp(async (workspaceRoot) => {
    const plan = planApi.parsePlan(validPlanMarkdown());
    await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-history",
      plan: plan.plan,
      planHash: plan.hash,
    });
    const statePath = join(
      runDirectory(workspaceRoot, plan.plan.planId, "run-history"),
      "state.json",
    );
    const valid = JSON.parse(await readFile(statePath, "utf8"));

    const cases = [
      { ...valid, history: [] },
      {
        ...valid,
        history: [{ ...valid.history[0], event: "updated" }],
      },
      {
        ...valid,
        pendingAction: {
          actionId: "invoke-1",
          kind: "agent_invoke",
          status: "intent",
          logRef: null,
          recordedAt: valid.updatedAt,
          outcome: null,
        },
      },
      {
        ...valid,
        status: "completed",
        pendingAction: {
          actionId: "invoke-1",
          kind: "agent_invoke",
          status: "intent",
          logRef: null,
          recordedAt: valid.updatedAt,
          outcome: null,
        },
        history: [
          valid.history[0],
          {
            at: valid.updatedAt,
            event: "intent",
            actionId: "invoke-1",
            kind: "agent_invoke",
            phase: "fixture.1",
            stage: null,
            actionStatus: "intent",
            outcome: null,
            logRef: null,
            status: "completed",
          },
        ],
      },
      {
        ...valid,
        history: [
          valid.history[0],
          {
            at: valid.updatedAt,
            event: "outcome",
            actionId: "invoke-1",
            kind: "agent_invoke",
            phase: "fixture.1",
            stage: null,
            actionStatus: "outcome",
            outcome: { result: "recorded", recordedAt: valid.updatedAt },
            logRef: null,
            status: "initialized",
          },
        ],
      },
    ];

    for (const body of cases) {
      const original = `${JSON.stringify(body, null, 2)}\n`;
      await writeFile(statePath, original);
      const loaded = await stateApi.loadRun({
        workspaceRoot,
        planId: plan.plan.planId,
        runId: "run-history",
        planHash: plan.hash,
      });
      assert.equal(loaded.ok, false);
      assert.equal(loaded.reason, "invalid_state");
      const updated = await stateApi.updateRun({
        workspaceRoot,
        planId: plan.plan.planId,
        runId: "run-history",
        planHash: plan.hash,
        patch: { status: "running" },
      });
      assert.equal(updated.reason, "invalid_state");
      assert.equal(await readFile(statePath, "utf8"), original);
    }
  });
});

test("rejects a state.json symlink alias and a dangling state.json symlink", async () => {
  await withTemp(async (workspaceRoot) => {
    const plan = planApi.parsePlan(validPlanMarkdown());
    await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-a",
      plan: plan.plan,
      planHash: plan.hash,
    });
    await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-b",
      plan: plan.plan,
      planHash: plan.hash,
    });

    const runA = runDirectory(workspaceRoot, plan.plan.planId, "run-a");
    const runB = runDirectory(workspaceRoot, plan.plan.planId, "run-b");
    const stateA = join(runA, "state.json");
    const stateB = join(runB, "state.json");
    const originalA = await readFile(stateA, "utf8");
    const originalB = await readFile(stateB, "utf8");

    await rm(stateB);
    await symlink(stateA, stateB);
    await assert.rejects(
      () =>
        stateApi.loadRun({
          workspaceRoot,
          planId: plan.plan.planId,
          runId: "run-b",
          planHash: plan.hash,
        }),
      /escaped the state root/,
    );
    await assert.rejects(
      () =>
        stateApi.updateRun({
          workspaceRoot,
          planId: plan.plan.planId,
          runId: "run-b",
          planHash: plan.hash,
          patch: { status: "running" },
        }),
      /escaped the state root/,
    );
    assert.equal(await readFile(stateA, "utf8"), originalA);

    await rm(stateB);
    await symlink(join(runB, "missing-state.json"), stateB);
    await assert.rejects(
      () =>
        stateApi.loadRun({
          workspaceRoot,
          planId: plan.plan.planId,
          runId: "run-b",
          planHash: plan.hash,
        }),
      /dangling symlink/,
    );
    const initialized = await stateApi.initializeRun({
      workspaceRoot,
      planId: plan.plan.planId,
      runId: "run-b",
      plan: plan.plan,
      planHash: plan.hash,
    }).catch((error) => error);
    assert.equal(initialized instanceof Error, true);
    assert.equal(await readFile(stateA, "utf8"), originalA);
    assert.equal(originalB.includes("run-b"), true);
  });
});
