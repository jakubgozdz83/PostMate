---
title: 'Phase 3: OpenAPI Discovery'
date_created: 2026-11-30
---

# Phase 3: OpenAPI Discovery

**Status:** TO-BE

## Purpose and scope

Use API descriptions to discover operations and prepare requests, not to grant access.

## Import and validate local specs

- Use `@scalar/openapi-parser` 0.29.29 for Swagger 2.0 and OpenAPI 3.0–3.2 in JSON or YAML.
- Read specs from `openapi-specs/` and resolve only `$ref` references within the same document.
- Verify that external references are rejected without reading additional files or making network requests.
- List available operations and summarize their inputs.

## Prepare payloads and parameters

Prefer documented examples, then generate templates for a supported subset of schema features. Verify generated payloads against the applicable schema dialect before calling them valid. Report unsupported constructs instead of guessing. Execute through the same HTTP and approval path as manually prepared requests.

## Follow-up: Extend import after the local flow is working

Add explicitly approved URL imports and external `$ref` references through controlled loaders. Restrict local reads to the approved directory. Do not forward API credentials when fetching remote specs or references. This follow-up does not block completion of the local flow or the start of Phase 4.
