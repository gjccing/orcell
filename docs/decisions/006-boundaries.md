# 006 — Independent tool and adapters (accepted direction)

Use the Node library from a thin CLI. A bundler plugin may be useful later. Tying execution to a bundler would limit direct use of scheduling, cancellation and monitoring. Host projects manage language runtimes and package dependencies.

Build local agent support as ordinary JavaScript outside the core. Verify the installed tool first. A shell invocation is not proof of an authenticated, unattended, scoped agent. Provider abstractions, XML sugar and new dependencies need evidence before adoption.

Keep planning, implementation, review and acceptance distinct. The owner decides ambiguous product tradeoffs and accepts the result. Automate prompt delivery only after testing the manual contract. Repository documents transfer intent between sessions. They do not grant system access or guarantee identical model judgments.
