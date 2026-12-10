---
title: 'Phase 7: Local-First Collections, Environments & Export'
date_created: 2026-11-30
---

# Phase 7: Local-First Collections, Environments & Export

**Status:** TO-BE

## Purpose and scope

Make API requests reusable without making project files a source of permissions or secrets.

## Project-local collections and environments

Store reusable requests, including those prepared from OpenAPI, as JSON or YAML under `collections/`. Resolve `dev`, `staging`, and `prod` variables locally. Keep secret values out of files intended for Git.

## Discoverable metadata

Publish collection names and endpoint summaries through Model Context Protocol (MCP) Resources.

## Export collections and requests

Export saved requests and collections to cURL without including credentials or other sensitive request data. Convert executed requests and saved collections into OpenAPI snippets without including secret values.

## In-memory history and caching

- Retain sanitized session history with explicit bounds.
- Cache only eligible, sanitized read responses. Honor cache directives and isolate entries by environment and credential context. Set an expiry and size limits; keep authenticated response caching off by default.
- Do not persist raw responses or secrets. No database is required.
