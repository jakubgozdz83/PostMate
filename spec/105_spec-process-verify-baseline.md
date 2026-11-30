---
title: Verify the baseline
date_created: 2026-11-30
---

# Verify the baseline

**Status:** Implemented (AS-IS)

## Verification process

Run `npm ci`, `npm run typecheck`, `npm run build`, and `npm run test:smoke`, in that order, on both full-ICU Node.js versions specified in [Build and run](101_spec-infrastructure-build-and-run.md). The [smoke suite](../test/build-and-run.test.mjs) uses `node:test` against the compiled output. It starts PostMate over `stdio`, checks tool discovery on both supported MCP revisions, and exercises `prototype_http_get` against local loopback fixtures.

## Phase 1 results

Verified commit `3e104bd` in separate clean copies on Windows x64 using npm `11.9.0`. The clean install used `--no-audit --no-fund`.

| Node.js | Full ICU | `npm ci` | `npm run typecheck` | `npm run build` | `npm run test:smoke` |
| --- | --- | --- | --- | --- | --- |
| `22.12.0` (minimum) | `76.1` | Passed | Passed | Passed | 25/25 passed |
| `26.13.1` (development) | `78.3` | Passed | Passed | Passed | 25/25 passed |

No fixes were needed. The [Auggie compatibility check](104_spec-tool-end-to-end-read.md#auggie-compatibility-check) separately records the target host reading both a complete response and a partial response. Together, these results complete the Phase 1 baseline.

Continue adding regression coverage alongside implementation changes in later phases.
