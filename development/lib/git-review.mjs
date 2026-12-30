import { runProcess, unknownFailure } from "./process.mjs";

const SHA_PATTERN = /^[0-9a-f]{40}$/i;

const GIT_SAFE_PREFIX = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
];

export function normalizeSha(value, field) {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw new Error(`Review helper ${field} must be a 40-character git SHA`);
  }
  return value.toLowerCase();
}

export async function readReviewDiff(request, signal) {
  const baseCommit = await resolveCommit(request.cwd, request.baseSha, signal);
  const candidateCommit = await resolveCommit(
    request.cwd,
    request.candidateSha,
    signal,
  );
  if (baseCommit === null || candidateCommit === null) {
    return unknownFailure("diff_unavailable");
  }

  const head = await resolveCommit(request.cwd, "HEAD", signal);
  if (head !== candidateCommit) {
    return unknownFailure("worktree_mismatch");
  }

  const status = await runGit(
    request.cwd,
    ["status", "--porcelain", "--untracked-files=all"],
    signal,
  );
  if (!status.ok || status.stdout.trim() !== "") {
    return unknownFailure("worktree_mismatch");
  }

  return runGit(
    request.cwd,
    [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-relative",
      "--ignore-submodules=none",
      "--end-of-options",
      baseCommit,
      candidateCommit,
      "--",
    ],
    signal,
  );
}

async function resolveCommit(cwd, revision, signal) {
  const result = await runGit(
    cwd,
    ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`],
    signal,
  );
  if (!result.ok) {
    return null;
  }
  const resolved = result.stdout.trim().toLowerCase();
  if (!SHA_PATTERN.test(resolved)) {
    return null;
  }
  if (revision !== "HEAD" && resolved !== revision.toLowerCase()) {
    return null;
  }
  return resolved;
}

async function runGit(cwd, args, signal) {
  const result = await runProcess({
    executable: "git",
    args: [...GIT_SAFE_PREFIX, "-C", cwd, ...args],
    cwd,
    prompt: null,
    signal,
  });
  // Never allow PASS from a partial diff or spend a reviewer invocation on it.
  if (result.truncated) return unknownFailure("diff_truncated");
  if (!result.ok) {
    return unknownFailure("diff_unavailable");
  }
  if (result.exitCode !== 0) {
    return unknownFailure("diff_unavailable");
  }
  return result;
}
