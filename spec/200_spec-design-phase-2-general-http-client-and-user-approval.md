---
title: 'Phase 2: General HTTP Client & User Approval'
date_created: 2026-11-30
---

# Phase 2: General HTTP Client & User Approval

**Status:** TO-BE

## Purpose and scope

Build on the first read to support general HTTP requests.

## Require human approval before exposing writes

- For generic HTTP requests, require confirmation for `POST`, `PUT`, `PATCH`, `DELETE`, and operations not known to be read-only.
- Bind confirmation to the specific request. Obtain it through a trusted user interface supported by the target host or provided by PostMate.
- If approval is unavailable or the request changes, do not send it. Do not automatically retry writes.

## Build and inspect requests

- Support `GET`, `HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH`, and `DELETE`.
- Support query parameters, allowed custom headers, and JSON, multipart, URL-encoded, and raw request bodies. Do not let caller-supplied headers override the destination or server-managed credentials.
- Return status, latency, sanitized headers, and bounded JSON, XML, or text output.

## Support common authentication

Support Bearer, Basic Auth, and API keys in configured headers. Evaluate operating-system credential storage separately.

## Export individual requests to cURL

Produce copyable commands with placeholders for credentials and without sensitive values.

## Exit criterion

The supported request formats work, and integration tests show that unapproved writes never reach the target.

## Follow-up: Local credential setup

After choosing protected credential storage, provide a short-lived, loopback-only form outside the Model Context Protocol (MCP) channel. Check `Host` and `Origin`, protect against cross-site request forgery (CSRF), and do not allow saved values to be read back. This follow-up does not block Phase 2 completion.
