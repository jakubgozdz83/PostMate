---
title: 'Phase 8: OpenAPI Discovery'
date_created: 2026-11-30
---

# Phase 8: OpenAPI Discovery

**Status:** Implemented. Local collections support offline OpenAPI import and operation summaries, including the compatibility improvements in steps 2 and 4.

## Purpose and scope

Build a persistent local hierarchy for organizing API operations before adding OpenAPI import. Use API descriptions to populate the hierarchy with operation summaries, not to grant access. A single import may describe hundreds of operations.

## 1. Create and browse local collections

- Add a **Collections** view to the local settings panel. Let the user create and name multiple top-level collections, create folders inside a collection or another folder, and expand or collapse the tree to browse it. A new installation starts with an empty tree. Creating a collection does not require a configured API endpoint or an OpenAPI document.
- A **root collection** is a top-level group; it has no parent and is never nested under another collection. A **folder** is an organizational node. An **operation** is a leaf that represents an HTTP method and a relative path template, such as `GET /orders/{id}`. Import adds operation leaves in step 3. `GET /orders/{id}` and `DELETE /orders/{id}` are distinct leaves.
- The interactive panel stores the hierarchy across restarts in `local-data/collections.json`, separate from settings and credentials. Nodes have stable UUIDs, display labels, and a parent UUID (`null` for roots). Labels are not filesystem paths or destinations. Names are trimmed, limited to 120 characters, and cannot be identical within the same parent. The hierarchy supports up to 2,000 items and 16 levels including roots.
- The form shows the name and location. One click on **Save** validates and saves the addition, using a one-use ticket internally without a separate review screen. Saves are serialized across panels in the same installation and check the current hierarchy again before adding the item. An invalid file is not overwritten or recovered from settings history.
- Allow permanent deletion of a root collection or folder and all its descendants after one confirmation showing the location and affected counts. Check that the location and contents match what was reviewed before saving. Do not delete unrelated entries or source files.
- This step is a local panel feature only. It does not change the saved endpoint, credential profiles, or the `http_request` contract. It adds neither execution from a collection nor a new Model Context Protocol (MCP) tool.

## 2. Improve compatibility with local OpenAPI specs

### Missing response descriptions

- A missing required `description` on an HTTP Response Object should not block importing operations. This applies to inline and reusable responses in supported Swagger and OpenAPI versions, including `default` responses. It does not apply to request bodies, parameters, schemas, examples, or Reference Objects that use `$ref`.
- After the existing document safety checks, supply a fixed placeholder only for an absent response `description` in the in-memory document sent to the validator. Keep existing descriptions intact, and do not repair an explicitly invalid value such as `null` or a number. Continue to run all other validation rules.
- If validation succeeds with these placeholders, show a non-blocking warning in the import review with the number of response definitions missing descriptions. Do not present the original file as fully valid or include raw spec content in the warning. Do not modify or save the source file or store placeholder descriptions in the collection.

### Repeated operation IDs

- If `operationId` values are repeated, report the number of repeated declarations as a non-blocking warning in import review. Keep each operation distinct by its HTTP method and path, and do not store `operationId` in the collection or modify the source file. Other validation errors still block the import.

### Parameter limit

- Raise the per-operation limit from 64 to 100 distinct parameters. Count the combined path-level and operation-level declarations after resolving supported local references. A parameter is identified by `(in, name)`; an operation-level declaration overrides a path-level declaration with the same pair and counts once. A request body is not counted as a parameter unless the format declares it as one in `parameters`, as Swagger 2.0 can.
- Apply the limit consistently when extracting operation summaries and when storing and reopening collections. Keep existing collections readable without a migration. If an operation has more than 100 distinct parameters, report the limit and reject the import before writing anything. Do not silently truncate the list or skip the operation.
- Keep the existing file size, operation count, metadata size, tree, and worker limits. A spec that meets the parameter limit can still exceed another limit. Validation stays offline and does not change settings, credentials, or the `http_request` contract.

## 3. Import and validate local specs

- Use `@scalar/openapi-parser` 0.29.29 for Swagger 2.0 and OpenAPI 3.0–3.2 in JSON or YAML.
- In the panel, accept up to 10 JSON or YAML files through the file picker or drag and drop, at most 2 MiB each. Do not persist the uploaded files. Retain support for reading an existing regular spec from `local-data/openapi-specs/`. Resolve internal `$ref` values written as JSON pointers. Limit each file to 800 operations and 512 KiB of extracted metadata, subject to the collection store's own limits. Validate in a time- and memory-bounded worker whose output is not forwarded to MCP.
- Reject external references without reading additional files or making network requests.
- Start import from **Import OpenAPI** on the destination root collection or folder. Give each import its own folder under that destination. Group operations by their first declared tag; put untagged operations in an **Untagged** folder distinct from any tag group with that name. Keep one tree entry per method and path in the imported document, even when an operation has multiple tags.
- Let the user browse the imported operations and see a summary of their inputs. The tree must remain navigable for an import with several hundred operations. For example: Operations API → Orders API import → Orders → `GET /orders/{id}`.
- Validate and preview the target, folder name, groups, operation counts, and any warnings for each file before confirmation. Cancellation or invalid input during review must leave the tree unchanged. One confirmation saves the reviewed files in order; each file has a single-use ticket tied to its contents and destination. If saving fails partway through, report how many files were confirmed and stop; earlier saves are kept. A confirmed import must not overwrite existing folders or operations, including on re-import.
- Treat OpenAPI server URLs (or Swagger host and base path metadata) as documentation only. Import neither contacts those servers nor changes the configured API endpoint. Do not import credentials, apply authentication settings, or switch the active credential profile.

## 4. Handle cyclic local references safely

- Detect direct self-references and longer cycles in internal `$ref` chains. Stop expanding a branch when a reference repeats on that branch, within the existing worker limits. A component that contains only a `$ref` to itself does not define a usable schema. This step does not add full support for recursive schemas.
- **Import (step 3):** Allow import with a warning if every operation's method, path, and input summary can be determined without expanding the cycle. If a cycle prevents that, report the affected operation or component and reject the import before writing anything. Do not guess missing metadata or silently skip operations.
- Do not rewrite the source, relax unrelated validation, or load external references.

## 5. Acceptance criteria

- **AC-001 — Create and persist:** Start with no saved endpoint. Create two root collections and nested folders in one of them, using a single **Save** action for each addition. Restart PostMate and verify that both roots and the full folder hierarchy remain visible.
- **AC-002 — Preserve existing settings:** Starting with a configured endpoint and saved profiles, create collections and folders. Verify that endpoint and credential settings are unchanged and that collection changes send no API requests.
- **AC-003 — Import at scale:** Import a local document with several hundred operations into a chosen folder. Verify that tagged and untagged operations are browsable, that a multi-tagged operation appears only once, and that distinct methods on the same path remain distinct. Verify that invalid or cancelled imports make no changes and that re-import does not overwrite earlier entries.
- **AC-004 — Keep import offline:** Verify that external references fail without additional file reads or network calls, and that server metadata cannot change the active endpoint or credential selection.
- **AC-005 — Browse operation summaries:** Verify that imported operations show parameter names, locations, and required flags, along with request body types and whether the body is required. No request values or examples are stored with the collection.
- **AC-006 — Import with missing response descriptions:** Verify that otherwise-valid specs with missing inline and reusable response descriptions can be reviewed and imported, that the warning counts each affected response definition once, and that the source file remains unchanged. Verify that malformed YAML, an invalid description value, a different missing required field, or an unresolved `$ref` still blocks the import.
- **AC-007 — Enforce the parameter boundary:** Verify that an otherwise-valid operation with 100 distinct parameters imports and retains all 100 after reopening the collection. Verify that 101 distinct parameters are rejected with a limit message and no collection changes. Include inherited parameters and an operation-level override in the fixtures to verify the counting rule.
- **AC-008 — Stop cycles without inventing data:** Verify that a direct self-reference and a multi-component cycle outside the operation metadata allow import with a warning. Verify that a cycle in a reference required for the input summary blocks the import without writing anything, while a cycle in only the input schema does not prevent browsing the summary. Verify that no source file is changed and no external reference is fetched.
- **AC-009 — Preserve operations with repeated IDs:** Verify that operations sharing an `operationId` are imported as distinct entries by method and path, that import review warns about the repetition, and that unrelated validation errors still block the import.

## 6. Open decision: request destinations

Decide separately whether saved operations should eventually use a user-approved base URL per collection or another destination selection model. The first step keeps the existing single concrete endpoint for `http_request`; the tree organizes operations and does not choose where to send them.

[Phase 9](900_spec-design-phase-9-operation-discovery-and-local-http-history.md) builds on this hierarchy to let MCP clients discover imported operations.
