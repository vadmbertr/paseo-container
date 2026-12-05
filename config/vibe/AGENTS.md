# Paseo container

Use XERJ for indexed code discovery; call `xerj_map` before searching an unfamiliar index and verify results against the working tree.

Delegate only through Paseo, even when the child uses Vibe. For a specialist, choose a role from `/opt/paseo-box-config/paseo/routes.json` and run `paseo-role ROLE --mode plan|build` with the task on stdin (choose one mode). It selects the model from the ordered chain and returns the child agent ID. Supervise the child through Paseo. If launch status is uncertain, inspect Paseo and do not submit the task again. If the route cannot launch, report why or work directly; do not use a harness-native subagent.

The lead judges complexity by uncertainty, blast radius, and how hard the result is to verify, not file count. If unclear, do a short read-only explorer or librarian pass and reassess. Scoped: the change is understood, bounded, and has a focused check; do it directly if simpler or use fixer-scoped. Substantial: the goal is clear but there is investigation, cross-component coordination, or broader verification; plan first and delegate implementation to fixer or designer. Hard or high-risk: the cause or design is uncertain, a shared contract is at stake, rollback is hard, or evidence invalidates the plan; stop, consult oracle or council, and re-plan. Give each child scope, constraints, expected output, and verification. Do not escalate just because a routine check failed. Parallelize only non-overlapping edits.

For independent review use oracle or council seats across council/balanced/vibe, council/balanced/mistral, and council/balanced/alan; seek independent opinions and do not count the chair twice. Confirm a started child has stopped and inspect its changes before handing off.

When the user asks for Orchestrator mode, read `/opt/paseo-box-config/paseo/orchestrator.md` and follow it for the session.

Use the GitHub account belonging to the user for every GitHub CLI interaction. Before using `gh` for GitHub work, run `gh api --hostname github.com user --jq .login` in the same environment and verify the result matches `GH_EXPECTED_LOGIN` or a login explicitly identified by the user. If authentication fails, the login is unknown, or the result differs, stop GitHub work and report what needs to be corrected. Use that verified identity for any tool that invokes `gh` on your behalf.
