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

`http_request` uses the fixed `POSTMATE_READ_URL` endpoint. PostMate does not require a separate write setting or an approval exchange; the MCP host may enforce its own controls. PostMate never follows redirects or automatically retries a request. Configure the limit in HTTP body bytes; derive a separate SDK input budget in serialized message bytes at startup. See [201's transport contract](201_spec-tool-read-only-http-requests.md#mcp-stdio-message-limit) and its acceptance tests.

## Local settings UI

Implement [202 — Local settings UI](202_spec-design-local-settings-ui.md) before HTTP authentication. The user edits settings and manages or views saved credentials in the local browser panel. The panel starts with MCP and can also run standalone; MCP provides a verified link without returning settings or credentials. This milestone retires `prototype_http_get`; use `http_request` with `GET` for reads.

## Support common authentication

[203 — HTTP authentication](203_spec-tool-http-authentication.md) defines this roadmap item. Preserve the existing No Auth default and add pre-issued Bearer Token, Basic Auth, and API key in a configured header. The UI establishes how the user configures managed credentials; this item connects them to `http_request`. OAuth 2.0 token acquisition and AWS SigV4 are outside Phase 2.

## Export individual requests to cURL

Produce copyable commands with placeholders for credentials and without sensitive values.

## Exit criterion

Integration tests verify all seven HTTP methods and the request formats defined in [201](201_spec-tool-read-only-http-requests.md). The local settings UI, HTTP authentication, and cURL export have separate acceptance criteria.
