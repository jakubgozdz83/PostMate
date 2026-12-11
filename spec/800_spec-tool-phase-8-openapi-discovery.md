---
title: 'Phase 8: OpenAPI Discovery'
date_created: 2026-11-30
---

# Phase 8: OpenAPI Discovery

**Status:** TO-BE

## Purpose and scope

Build a persistent local hierarchy for organizing API operations before adding OpenAPI import. Use API descriptions to populate the hierarchy and prepare requests, not to grant access. A single import may describe hundreds of operations.

## 1. Create and browse local collections

- Add a **Collections** view to the local settings panel. Let the user create and name multiple top-level collections, create folders inside a collection or another folder, and expand or collapse the tree to browse it. A new installation starts with an empty tree. Creating a collection does not require a configured API endpoint or an OpenAPI document.
- A **root collection** is a top-level group; it has no parent and is never nested under another collection. A **folder** is an organizational node. An **operation** is a leaf that represents an HTTP method and a relative path template, such as `GET /orders/{id}`. Import adds operation leaves in step 2. `GET /orders/{id}` and `DELETE /orders/{id}` are distinct leaves.
- Persist the hierarchy locally across restarts. Give nodes stable identifiers independent of their display names. Names are labels, not filesystem paths or destinations. Keep the hierarchy separate from credential data; the on-disk format and schema are not specified here.
- This step is a local panel feature only. It does not change the saved endpoint, credential profiles, or the `http_request` contract. It adds neither execution from a collection nor a new Model Context Protocol (MCP) tool.

## 2. Import and validate local specs

- Use `@scalar/openapi-parser` 0.29.29 for Swagger 2.0 and OpenAPI 3.0–3.2 in JSON or YAML.
- Read specs from `openapi-specs/` and resolve only `$ref` references within the same document.
- Verify that external references are rejected without reading additional files or making network requests.
- Import into a root collection or folder explicitly selected by the user. Give each import its own folder under that destination. Group operations by their first declared tag; put untagged operations in an **Untagged** folder distinct from any tag group with that name. Keep one tree entry per method and path in the imported document, even when an operation has multiple tags.
- Let the user browse the imported operations and see a summary of their inputs. The tree must remain navigable for an import with several hundred operations. For example: Operations API → Orders API import → Orders → `GET /orders/{id}`.
- Validate and preview the target, groups, and operation counts before confirmation. Cancellation or invalid input must leave the existing tree unchanged. A confirmed import must not overwrite existing folders or operations, including on re-import.
- Treat OpenAPI server URLs (or Swagger host and base path metadata) as documentation only. Import neither contacts those servers nor changes the configured API endpoint. Do not import credentials, apply authentication settings, or switch the active credential profile.

## 3. Prepare payloads and parameters

Prefer documented examples, then generate templates for a supported subset of schema features. Verify generated payloads against the applicable schema dialect before calling them valid. Report unsupported constructs instead of guessing. Preparing an operation does not send a request. Any eventual execution must use the same endpoint approval and HTTP safeguards as manually prepared requests, not a URL selected by the imported document.

## 4. Acceptance criteria

- **AC-001 — Create and persist:** Start with no saved endpoint. Create two root collections and nested folders in one of them. Restart PostMate and verify that both roots and the full folder hierarchy remain visible.
- **AC-002 — Preserve existing settings:** Starting with a configured endpoint and saved profiles, create collections and folders. Verify that endpoint and credential settings are unchanged and that collection changes send no API requests.
- **AC-003 — Import at scale:** Import a local document with several hundred operations into a chosen folder. Verify that tagged and untagged operations are browsable, that a multi-tagged operation appears only once, and that distinct methods on the same path remain distinct. Verify that invalid or cancelled imports make no changes and that re-import does not overwrite earlier entries.
- **AC-004 — Keep import offline:** Verify that external references fail without additional file reads or network calls, and that server metadata cannot change the active endpoint or credential selection.

## 5. Follow-ups and open decisions

Decide separately whether saved operations should eventually use a user-approved base URL per collection or another destination selection model. The first step keeps the existing single concrete endpoint for `http_request`; the tree organizes operations and does not choose where to send them.

Add explicitly approved URL imports and external `$ref` references through controlled loaders. Restrict local reads to the approved directory. Do not forward API credentials when fetching remote specs or references. This follow-up does not block completion of the local flow or the start of Phase 9.

[Phase 9](900_spec-data-phase-9-local-first-collections-environments-and-export.md) builds on this hierarchy for project-local files, environments, and export.
