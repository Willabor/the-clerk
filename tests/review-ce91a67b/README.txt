Uran | Clerk ce91a67b | 2026-12-15
Use a clean git archive of the version under review, no installation. All requests are synthetic. Use Linux, Node 22 with node:sqlite, Python 3 and bash. No project data or network is needed.

From this evidence directory with an absolute source directory SRC and a new output directory OUT, run

    bash replay.sh "$SRC" "$OUT"

It makes a disposable source copy and HOME. cases.cjs uses the actual PostToolUse capture, backdates just ts to July 2026 for the 3-hour cutoff, builds a fresh index and runs the actual user-prompt child with its normal budget. Each scenario uses its own project. The second pass uses a new project and adds an explicit --rebuild. The wake reads a synthetic task output. No tool call in the observations actually goes to a server. All plan writes and responses are fixtures, including the MCP error envelope. The cases score the rendered sections. The query pool and plansFor results are supplementary diagnostics. test0 is the oldest record in each project.

Expected here in each pass is exit 1 with 10/29 passing, 19 failing and two unscored notes. A fixed run should be 29/29 in BOTH passes, exit 0. See cases.score and rebuild.score. The scorer assumes the existing section headings and "- plan " bullet. For DM rooms it accepts a name in a displayed recipient or canonical room. If rendering changes, document the extraction change. For "version" the historical match identifies the plan, and its newest write must date the hint.

Secondary evidence
- identity.log covers packet hashes, git tree, diff comparison and Docker image. full below is the head archive, base is 127bbfb2's archive.
- suite.log came from npm test. red.log came from CLERK_SCRIPTS=/base/scripts node tests/test-v134.js in a head copy.
- runner.sh is separate from the ranking replay. Run ONLY in a disposable head copy. It changes test copies to simulate final child failure. spawn.cjs redirects just the missing-executable case. From the directory containing full, base, evidence on the review machine the invocation was

    docker run --rm --network none --user node --cap-drop=ALL --security-opt no-new-privileges --pids-limit 360 --cpus 5 --memory 3200m -e HOME=/tmp/home -e USERPROFILE=/tmp/home -e XDG_CONFIG_HOME=/tmp/home/.config -e GIT_CONFIG_GLOBAL=/tmp/home/.gitconfig -e GIT_CONFIG_NOSYSTEM=1 -v "$PWD/full:/src:ro" -v "$PWD/base:/base:ro" -v "$PWD/evidence:/e:ro" -w /tmp node:22-bookworm bash -ec 'mkdir -p "$HOME/.config";touch "$GIT_CONFIG_GLOBAL";cp -R /src /tmp/src;cd /tmp/src; bash /e/runner.sh'

See runner.log. The timed run takes place after the matrix child is restored. No installation or test ever targeted an agent's real logs or hooks.
