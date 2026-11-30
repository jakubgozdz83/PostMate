---
title: Verify the baseline
date_created: 2026-11-30
---

# Verify the baseline

**Status:** TO-BE

- Add regression tests alongside each implementation step using `node:test` against the compiled output.
- Run typechecking, the build, MCP startup, and the regression suite on both Node.js versions specified in [Build and run](101_spec-infrastructure-build-and-run.md): the supported minimum and the development version.
- Extend the regression suite in each later phase.
