import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { runProcess, throwIfAborted } from "./process.mjs";

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const GIT_SAFE_PREFIX = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
];
const FORBIDDEN_GIT = new Set([
  "checkout",
  "reset",
  "stash",
  "clean",
  "rebase",
  "merge",
]);
const PROTECTED_PATH =
  /(^|\/)(\.workflow|\.git|node_modules)(\/|$)|(^|\/)\.env($|\.)|(^|\/)(id_rsa|credentials|secret)/i;

export async function resolveWorkspaceIdentity(cwd, signal) {
  throwIfAborted(signal);
  const start = requireAbsolute(cwd, "cwd");
  const top = await gitOutput(start, ["rev-parse", "--show-toplevel"], signal);
  const canonicalRoot = await realpath(top);
  const gitDirRaw = await gitOutput(
    canonicalRoot,
    ["rev-parse", "--git-common-dir"],
    signal,
  );
  const gitDir = isAbsolute(gitDirRaw)
    ? gitDirRaw
    : resolve(canonicalRoot, gitDirRaw);
  return {
    canonicalRoot,
    gitDir: await realpath(gitDir),
  };
}

export async function inspectGit(request, signal) {
  throwIfAborted(signal);
  const identity = await resolveWorkspaceIdentity(request.cwd, signal);
  const branch = await readBranch(identity.canonicalRoot, signal);
  const headSha = await readHead(identity.canonicalRoot, signal);
  const remoteSha = await readRemoteSha(
    identity.canonicalRoot,
    request.remote ?? "origin",
    request.remoteBranch ?? branch,
    signal,
  );
  const changes = await readChanges(identity.canonicalRoot, signal);
  return {
    ok: true,
    ...identity,
    branch,
    detached: branch === null,
    headSha,
    remoteSha,
    ...changes,
    clean:
      changes.staged.length === 0 &&
      changes.unstaged.length === 0 &&
      changes.untracked.length === 0,
  };
}

export async function assertInitialBaseline(request, signal) {
  const inspection = await inspectGit(request, signal);
  if (inspection.detached) {
    return blocked("detached_head", inspection);
  }
  if (inspection.branch !== request.branch) {
    return blocked("branch_mismatch", inspection);
  }
  if (inspection.headSha !== request.baseSha) {
    return blocked("base_mismatch", inspection);
  }
  if (
    request.remoteSha !== undefined &&
    inspection.remoteSha !== request.remoteSha
  ) {
    return blocked("remote_mismatch", inspection);
  }
  if (!inspection.clean) {
    return blocked("dirty_workspace", inspection);
  }
  return { ok: true, inspection };
}

export async function compareResumeEvidence(request, signal) {
  const inspection = await inspectGit(request, signal);
  const expected = request.evidence ?? {};
  if (expected.branch !== undefined && inspection.branch !== expected.branch) {
    return blocked("branch_mismatch", inspection);
  }
  if (expected.headSha !== undefined && inspection.headSha !== expected.headSha) {
    return blocked("head_mismatch", inspection);
  }
  if (
    expected.remoteSha !== undefined &&
    inspection.remoteSha !== expected.remoteSha
  ) {
    return blocked("remote_mismatch", inspection);
  }
  if (
    expected.staged !== undefined &&
    !sameList(inspection.staged, expected.staged)
  ) {
    return blocked("worktree_mismatch", inspection);
  }
  if (
    expected.unstaged !== undefined &&
    !sameList(inspection.unstaged, expected.unstaged)
  ) {
    return blocked("worktree_mismatch", inspection);
  }
  if (
    expected.untracked !== undefined &&
    !sameList(inspection.untracked, expected.untracked)
  ) {
    return blocked("worktree_mismatch", inspection);
  }
  return { ok: true, inspection };
}

export async function stageAuthorizedFiles(request, signal) {
  const auth = await authorizeWrite(request, "stage", signal);
  if (!auth.ok) {
    return auth;
  }
  const files = requireAllowedFiles(request.files, request.authorization.allowedFiles);
  if (!files.ok) {
    return files;
  }
  await gitOk(
    auth.inspection.canonicalRoot,
    ["add", "--", ...files.paths],
    signal,
    false,
  );
  const inspection = await inspectGit(request, signal);
  return { ok: true, inspection, staged: files.paths };
}

export async function commitAuthorized(request, signal) {
  const auth = await authorizeWrite(request, "commit", signal);
  if (!auth.ok) {
    return auth;
  }
  if (typeof request.message !== "string" || request.message.trim() === "") {
    return blocked("invalid_commit", auth.inspection);
  }
  const evidence = request.evidence;
  if (
    evidence === null ||
    typeof evidence !== "object" ||
    evidence.passed !== true ||
    evidence.failed !== 0 ||
    evidence.headSha !== auth.inspection.headSha
  ) {
    return blocked("evidence_mismatch", auth.inspection);
  }
  if (auth.inspection.staged.length === 0) {
    return blocked("nothing_to_commit", auth.inspection);
  }
  if (auth.inspection.unstaged.length > 0 || auth.inspection.untracked.length > 0) {
    return blocked("dirty_workspace", auth.inspection);
  }
  for (const path of auth.inspection.staged) {
    if (
      !request.authorization.allowedFiles.includes(path) ||
      isProtectedPath(path)
    ) {
      return blocked("unauthorized_path", auth.inspection);
    }
  }
  if (
    Array.isArray(evidence.files) &&
    !sameList(auth.inspection.staged, evidence.files)
  ) {
    return blocked("evidence_mismatch", auth.inspection);
  }

  await gitOk(
    auth.inspection.canonicalRoot,
    [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      request.message,
    ],
    signal,
    false,
  );
  const inspection = await inspectGit(request, signal);
  return {
    ok: true,
    inspection,
    candidateSha: inspection.headSha,
  };
}

export async function pushAuthorized(request, signal) {
  const auth = await authorizeWrite(request, "push", signal);
  if (!auth.ok) {
    return auth;
  }
  if (auth.inspection.headSha !== request.candidateSha) {
    return blocked("candidate_mismatch", auth.inspection);
  }
  const remote = request.authorization.remote;
  const remoteBranch = request.authorization.remoteBranch;
  await gitOk(
    auth.inspection.canonicalRoot,
    ["push", remote, `${request.candidateSha}:refs/heads/${remoteBranch}`],
    signal,
    false,
  );
  const remoteSha = await readRemoteSha(
    auth.inspection.canonicalRoot,
    remote,
    remoteBranch,
    signal,
  );
  if (remoteSha !== request.candidateSha) {
    return blocked("remote_mismatch", {
      ...(await inspectGit(request, signal)),
      remoteSha,
    });
  }
  return {
    ok: true,
    inspection: await inspectGit(request, signal),
    remoteSha,
  };
}

export async function reconcileGitWrite(request, signal) {
  const inspection = await inspectGit(request, signal);
  const pending = request.pendingAction;
  if (pending === null || pending.status !== "intent") {
    return { ok: true, status: "no_pending_write", inspection };
  }

  if (pending.kind === "git_stage") {
    const intended = request.intendedFiles ?? [];
    if (sameList(inspection.staged, intended) && inspection.unstaged.length === 0) {
      return { ok: true, status: "completed_unrecorded", inspection };
    }
    if (inspection.staged.length === 0) {
      return { ok: true, status: "not_started", inspection };
    }
    return blocked("ambiguous_stage", inspection);
  }

  if (pending.kind === "git_commit") {
    if (
      inspection.headSha !== request.baseSha &&
      inspection.clean &&
      (request.candidateSha === undefined ||
        inspection.headSha === request.candidateSha)
    ) {
      return {
        ok: true,
        status: "completed_unrecorded",
        inspection,
        candidateSha: inspection.headSha,
      };
    }
    if (inspection.headSha === request.baseSha && inspection.staged.length > 0) {
      return { ok: true, status: "not_started", inspection };
    }
    return blocked("ambiguous_commit", inspection);
  }

  if (pending.kind === "git_push") {
    if (inspection.remoteSha === request.candidateSha) {
      return { ok: true, status: "completed_unrecorded", inspection };
    }
    if (
      inspection.remoteSha === request.previousRemoteSha ||
      inspection.remoteSha === request.baseSha
    ) {
      return { ok: true, status: "not_started", inspection };
    }
    return blocked("ambiguous_push", inspection);
  }

  return blocked("unknown_pending_action", inspection);
}

async function authorizeWrite(request, operation, signal) {
  const authorization = request.authorization;
  if (
    authorization === null ||
    typeof authorization !== "object" ||
    authorization.granted !== true ||
    !Array.isArray(authorization.operations) ||
    !authorization.operations.includes(operation)
  ) {
    return blocked("unauthorized");
  }
  const inspection = await inspectGit(
    {
      cwd: request.cwd,
      remote: authorization.remote,
      remoteBranch: authorization.remoteBranch,
    },
    signal,
  );
  if (inspection.canonicalRoot !== authorization.workspace) {
    return blocked("workspace_mismatch", inspection);
  }
  if (inspection.detached || inspection.branch !== authorization.branch) {
    return blocked("branch_mismatch", inspection);
  }
  if (
    operation !== "push" &&
    request.expectedHead !== undefined &&
    inspection.headSha !== request.expectedHead
  ) {
    return blocked("head_mismatch", inspection);
  }
  if (
    (operation === "stage" || operation === "commit") &&
    inspection.headSha !== authorization.baseSha &&
    request.allowCandidateHead !== true
  ) {
    return blocked("base_mismatch", inspection);
  }
  return { ok: true, inspection };
}

function requireAllowedFiles(files, allowedFiles) {
  if (!Array.isArray(files) || files.length === 0 || !Array.isArray(allowedFiles)) {
    return blocked("unauthorized_path");
  }
  const paths = [];
  for (const file of files) {
    if (
      typeof file !== "string" ||
      file.trim() === "" ||
      file.startsWith("/") ||
      file.includes("..") ||
      !allowedFiles.includes(file) ||
      isProtectedPath(file)
    ) {
      return blocked("unauthorized_path");
    }
    paths.push(file);
  }
  return { ok: true, paths };
}

function isProtectedPath(path) {
  return PROTECTED_PATH.test(path.replaceAll("\\", "/"));
}

async function readBranch(cwd, signal) {
  const result = await runGit(
    cwd,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    signal,
    true,
  );
  if (!result.ok) {
    return null;
  }
  const branch = result.stdout.trim();
  return branch === "HEAD" ? null : branch;
}

async function readHead(cwd, signal) {
  const sha = await gitOutput(cwd, ["rev-parse", "--verify", "HEAD"], signal);
  if (!SHA_PATTERN.test(sha)) {
    throw new Error("Git HEAD is not a commit SHA");
  }
  return sha;
}

async function readRemoteSha(cwd, remote, branch, signal) {
  if (typeof remote !== "string" || remote.trim() === "" || branch === null) {
    return null;
  }
  const result = await runGit(
    cwd,
    ["ls-remote", "--heads", remote, `refs/heads/${branch}`],
    signal,
    true,
  );
  if (!result.ok) {
    return null;
  }
  const line = result.stdout.trim().split("\n")[0] ?? "";
  const sha = line.split(/\s+/)[0] ?? "";
  return SHA_PATTERN.test(sha) ? sha : null;
}

async function readChanges(cwd, signal) {
  const output = await gitOutput(
    cwd,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    signal,
  );
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const records = output.split("\0").filter((entry) => entry !== "");
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const code = record.slice(0, 2);
    const path = record.slice(3);
    if (code === "??") {
      untracked.push(path);
      continue;
    }
    if (code[0] === "R" || code[0] === "C") {
      const next = records[index + 1];
      index += 1;
      if (code[0] !== " " && code[0] !== "?") {
        staged.push(path);
      }
      if (next !== undefined && code[1] !== " " && code[1] !== "?") {
        unstaged.push(next);
      }
      continue;
    }
    if (code[0] !== " " && code[0] !== "?") {
      staged.push(path);
    }
    if (code[1] !== " " && code[1] !== "?") {
      unstaged.push(path);
    }
  }
  return {
    staged: uniqueSorted(staged),
    unstaged: uniqueSorted(unstaged),
    untracked: uniqueSorted(untracked),
  };
}

async function gitOutput(cwd, args, signal) {
  const result = await runGit(cwd, args, signal, true);
  if (!result.ok) {
    throw new Error(`Git inspection failed: ${args[0]}`);
  }
  return result.stdout.replace(/\n$/, "");
}

async function gitOk(cwd, args, signal, safe) {
  if (FORBIDDEN_GIT.has(args[0]) || FORBIDDEN_GIT.has(args.find((arg) => !arg.startsWith("-")))) {
    throw new Error("Forbidden git operation");
  }
  const result = await runGit(cwd, args, signal, safe);
  if (!result.ok) {
    throw new Error(`Git operation failed: ${args[0]}`);
  }
  return result;
}

async function runGit(cwd, args, signal, safe) {
  const prefix = safe ? GIT_SAFE_PREFIX : [];
  const result = await runProcess({
    executable: "git",
    args: [...prefix, "-C", cwd, ...args],
    cwd,
    prompt: null,
    signal: signal ?? new AbortController().signal,
  });
  if (!result.ok || result.exitCode !== 0) {
    return { ok: false, stdout: "", stderr: result.stderr ?? "" };
  }
  return result;
}

function requireAbsolute(value, field) {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new Error(`Git helper ${field} must be an absolute path`);
  }
  return resolve(value);
}

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

function sameList(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    uniqueSorted(left).every((value, index) => value === uniqueSorted(right)[index])
  );
}

function blocked(reason, inspection = null) {
  return { ok: false, reason, inspection };
}
