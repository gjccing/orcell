# Workspace lock, Git helpers and verification

These helpers are Development Workflow contracts. They are not Orcell Core APIs.

## Workspace lock

The lock lives in the canonical Git common directory. It does not use plan ID, run ID or state root as the lock identity. Acquisition uses exclusive create and records owner token, PID and run identity. Only the holder can release it. A corrupt or stale lock blocks until the owner handles it. The helper never deletes or takes over another lock.

## Git inspection

Inspection resolves the canonical repository root, current branch, local HEAD, actual remote branch SHA from `ls-remote`, and staged, unstaged and untracked paths. Git is invoked with argv. Special filenames are read with NUL-separated status. First run requires the authorized branch and a clean baseline. Resume keeps unfinished edits. The helpers never checkout, reset, stash, clean, rebase or merge.

## Verification

The caller supplies the command list. Orcell development defaults to frozen install, typecheck, build and test. The runner executes commands in order, writes local logs, records exit code, duration, status and log references, and stops after the first failure. Truncated or unwritable logs are marked. Reviewer does not run these checks.

## Git writes

Stage, commit and push require explicit owner authorization, the expected workspace, branch and base SHA. Stage accepts only caller-named allowed files. Commit checks test evidence against the staged candidate. Push sends the exact candidate SHA and then reads the remote SHA. Force push is not used. Each write saves intent first and outcome afterwards. An interrupted write is reconciled from the pending intent and Git state. Uncertain completion returns `blocked`.
