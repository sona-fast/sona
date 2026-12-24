#!/usr/bin/env bash
# Fast checks. Run from the repo root after `npm ci`.
#
# Left out because they are slow or start local servers:
#   npm run build && npm run check:catalog-pinning
#   npm run test:integration
#   npm run test:e2e
# CI also runs `git diff --exit-code` on generated.css. That would fail on a
# theme edit you haven't committed yet, and themes:check already catches stale CSS.
set -euo pipefail

npm run check:lockfile-security
git ls-files --error-unmatch src/lib/themes/generated.css >/dev/null
npm run themes:check
npm run check
npm test

echo "checks passed"
