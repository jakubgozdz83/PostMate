---
title: 'Phase 2: General HTTP Client'
date_created: 2026-11-30
---

# Phase 2: General HTTP Client

**Status:** TO-BE

## Purpose and scope

Build on the first read to support general HTTP requests.

## Build and inspect requests

[201 — HTTP requests](201_spec-tool-read-only-http-requests.md) specifies this entire roadmap item. One `http_request` tool covers `GET`, `HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH`, and `DELETE`, with query parameters, allowed custom headers, JSON, URL-encoded, multipart and raw request bodies on supported methods, and bounded text responses.

`http_request` uses the endpoint saved in the local settings panel. PostMate does not require a separate write setting or an approval exchange; the MCP host may enforce its own controls. PostMate never follows redirects or automatically retries a request. Configure the HTTP body limit separately from the [fixed MCP input budget](202_spec-design-local-settings-ui.md#stable-mcp-tool-discovery).

## Local settings UI

[202 — Local settings UI](202_spec-design-local-settings-ui.md) lets users edit settings and manage or view saved credentials in the local browser panel. The panel starts with MCP and can also run standalone; MCP provides a verified link without returning settings or credentials. The milestone retired `prototype_http_get`; use `http_request` with `GET` for reads.

## Support common authentication

[203 — HTTP authentication](203_spec-tool-http-authentication.md) preserves the No Auth default and lets `http_request` select a saved Bearer Token, Basic Auth, or header API key profile for the saved HTTPS endpoint. [Phase 7](700_spec-tool-phase-7-origin-agnostic-credential-profiles.md) removes the original per-profile origin binding. [Phase 4 — Advanced HTTP authentication](400_spec-design-phase-4-advanced-http-authentication.md) covers OAuth 2.0, Digest Auth, and the conditional AWS SigV4 follow-up.

## Exit criterion

Integration tests verify all seven HTTP methods and the request formats defined in [201](201_spec-tool-read-only-http-requests.md). The local settings UI and HTTP authentication have separate acceptance criteria.
