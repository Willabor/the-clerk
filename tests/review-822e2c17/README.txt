Uran's checks from his review of 822e2c17 (evidence-822e2c17.zip, sha256 8d7b8386...), copied unchanged (SHA256SUMS).
His replay.sh runs them in Docker (node:22-bookworm, no network). tests/test-review-822.js runs them in-process from the
repo root with python3 assess.py as the score, with two adaptations, both disclosed:
  1. install.cjs needs /base (the 8fbdfb6 source) and HOME=/tmp/empty. The runner uses install-local.cjs instead: the
     "base" install is a copy of this tree with VERSION/package.json set to 1.3.0 and recall-index.js / recall-catchup.js
     replaced by marked copies, so an install over it must replace both (finding 4). Uran's own install.cjs stays here
     for his Docker replay.
  2. The base-* logs (his red control on 8fbdfb6) are not produced; assess.py does not read them.
counts.cjs writes under /tmp: on Windows the runner skips the whole set (run it on Linux).
