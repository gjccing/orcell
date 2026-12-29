# Workspace lock, Git helpers and verification

These helpers are Development Workflow contracts. They are not Orcell Core APIs.

## Workspace lock

The lock lives in the canonical Git common directory. It does not use plan ID, run ID or state root as the lock identity. Acquisition uses exclusive create and records owner token, PID and run identity. Only the holder can release it. Abort cancels in-flight work and does not release the lock by itself. Release waits until managed child processes have stopped, is idempotent for the same holder, and never deletes a later run's lock. A corrupt or stale lock blocks until the owner handles it. The helper never deletes or takes over another lock. Cancellation or write failure during acquisition removes only a lock created by that call.

## Git inspection

Inspection resolves the canonical repository root, current branch, local HEAD, actual remote branch SHA from `ls-remote`, and staged, unstaged and untracked paths. It also records a deterministic content fingerprint over the index tree, staged diff, unstaged diff and untracked file contents. Git is invoked with argv. Special filenames are read with NUL-separated status. A failed remote query is `remote_unavailable` and is not treated as a missing remote branch. First run requires the authorized branch and a clean baseline. Resume keeps unfinished edits. The helpers never checkout, reset, stash, clean, rebase or merge.

## Verification

The caller supplies the command list. Orcell development defaults to frozen install, typecheck, build and test. The runner executes commands in order, writes each run into a new log identity, streams bounded stdout and stderr, records exit code, duration, status and log references, and stops after the first failure. It fingerprints workspace content before and after the commands. Truncated, unwritable or incomplete logs are reported. Cancellation stops the child process group. If a child cannot be confirmed stopped, the next run cannot start. Reviewer does not run these checks.

## Git writes

Stage, commit and push require explicit owner authorization, the held workspace lock for the current plan and run, the expected workspace, branch and expected HEAD. The lock check compares owner token, workspace, plan ID and run ID. Push confirms the candidate from the current run's completed commit history and checkpoint-bound verification evidence. Stage accepts only caller-named allowed files with literal pathspecs. Directories, pathspec magic and extra pre-staged files are rejected. Rename, delete and special filenames are staged by exact path. Commit checks verification evidence against workspace, branch, HEAD, content fingerprint, index tree and log references. After commit the helper checks parent and tree. Push sends the exact verified candidate SHA to the authorized remote branch only when the actual remote SHA matches the expected value, then reads the remote SHA again. Force push is not used. Each write saves intent with durable Git evidence first and outcome afterwards. An interrupted write is reconciled from the saved intent. HEAD movement plus a clean workspace is not treated as commit success. Uncertain completion returns `blocked`. If outcome persistence fails, the write is not reported as overall success and the unfinished intent remains.
