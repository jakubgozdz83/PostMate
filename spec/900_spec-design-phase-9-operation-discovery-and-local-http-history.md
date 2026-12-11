---
title: 'Phase 9: Operation Discovery & Local HTTP History'
date_created: 2026-11-30
---

# Phase 9: Operation Discovery & Local HTTP History

**Status:** Implemented.

## Purpose and scope

Help agents identify a documented operation in existing collections. Keep request and response history on the user's machine, separate from MCP results.

Use profiles for differences between dev, staging, and prod: selecting a profile selects both the API destination and the credentials, if any. This phase does not add project-local collection files, a separate environment model, export, or response caching.

## Profile-based HTTP destinations

Ship the following as one breaking change on both supported MCP revisions. This replaces the connection model described in [Phase 7](700_spec-tool-phase-7-origin-agnostic-credential-profiles.md) when implemented.

- Remove the global **Connection** endpoint from settings and both panel variants. Store the API base URL in each profile as one string (`baseUrl`), containing only scheme, host or IP address, and optional port. Reject embedded credentials, non-root paths, query strings, and fragments. Review the destination in the local panel before saving a profile. Preserve the existing HTTPS requirement for managed credentials.
- Give `http_request` a required `path` that starts with `/` and stays on the selected profile's origin. Keep query parameters in the existing `query` field. Reject invalid paths and any input that would change the origin before sending anything. For example, profile `staging` with `https://api.staging.example.com:8443` and path `/orders` yields `https://api.staging.example.com:8443/orders`.
- An explicit profile alias selects both destination and authentication for one call. If the alias is omitted, use the instance's active profile when set. If no destination profile can be resolved, fail without sending a request. Preserve existing TLS, redirect, local-panel destination, and redaction safeguards. OpenAPI import and catalog tools must not assign a host or select a profile.
- Preserve existing credentials on upgrade, but do not silently assign the former global endpoint to all profiles. Require local review before a profile can be used at a new destination. Document how to move the old endpoint's origin to the profile and its path to the tool call; never fall back to the retired global endpoint at request time.

- Use a saved **No Auth** profile (`mode: "none"`) for calls without managed credentials. Reject `credentialAlias: null` in `http_request`; it remains valid in `set_active_credential_profile` to clear the default. Missing selection returns `profile_required`; a legacy profile without a reviewed base URL returns `endpoint_not_configured`.

**Acceptance:** An explicit and an active profile each route a relative path to the correct reviewed origin; the same path can be used with a different profile without changing the collection. Requests with no destination or an invalid path send no network traffic. The upgrade keeps saved credentials, and neither panel exposes a global endpoint editor.

## Discoverable operation metadata

The read-only MCP tools build on the [Phase 8 collection hierarchy](800_spec-tool-phase-8-openapi-discovery.md#1-create-and-browse-local-collections) without requiring MCP Resources:

- `list_collections`: return collection IDs, names, and operation counts without dumping the full tree or operation details.
- `list_operations`: return a bounded, paginated flat list, optionally scoped to a collection. Include the stable operation ID, collection/folder location, method, relative path, and bounded OpenAPI summary and tags when present. Include a conservative flag for methods that may change state. Use existing collection node IDs for lookup; an OpenAPI `operationId` is not required or unique. Existing imports remain readable, with a fallback to method, path, and folder when richer metadata is absent.
- `get_operation_details`: return the selected operation's metadata, parameter names, locations and required flags, plus body requirements and media types. Exclude examples, defaults, response bodies, auth configuration, absolute server URLs, and the original spec. Treat imported text as untrusted data and redact recognized secret values before returning metadata.
- Tool descriptions should direct the agent to list candidates, then inspect the selected operation when needed. The catalog does not rank operations or call APIs. Do not add `execute_operation` or per-operation MCP tools. The catalog never switches destinations or profiles; callers use the profile and path contract of `http_request` described above.

Both lists accept `offset` (default `0`) and `limit` (default `15`, maximum `25`) and return `nextOffset` or `null`. `list_operations` accepts an optional root `collectionId`; `get_operation_details` requires `operationId` from the listed operation's `id`. New imports retain a summary of up to 240 characters and up to eight tags of 64 characters each. A path that cannot be safely returned is `null`; the agent must not infer it. If saved settings cannot be read for redaction, the tools fail rather than returning unfiltered metadata.

The reference implementation, `openapi-mcp`, exposes a small static tool list. `get_all_available_service_names` lists service names and counts; `list_operations` flattens operations and returns method, path, summary, tags, and a mutation flag with an optional service filter; `get_operation_details` retrieves one registry entry. The tool descriptions tell the agent when to use each step. Selection is done by the agent, not a server-side search index or ranking algorithm. Unlike the reference, PostMate should not return full operation schemas or add a tool to execute an operation by ID.

**Acceptance:** An MCP client can list collections, distinguish two similarly named operations by summary, tags or location, and look up the correct operation's inputs. Lists are bounded, repeated OpenAPI IDs do not cause ambiguity, and reading metadata neither sends network requests nor changes settings or collections. Test on both supported protocol revisions.

## Local HTTP history

- Persist the request and its response together under `local-data/http-history/`, separate from settings and their revision history. Record HTTP method, URL, headers, body, response status, headers and body, and whether the exchange was incomplete or failed. Do not record credential-provider exchanges such as OAuth token requests.
- Keep captured HTTP data rather than the formatted MCP result. Record available header name/value pairs in order. Store bodies as Base64 of captured bytes without charset conversion or reformatting. Keep the captured compressed response bytes unless a recognized secret is found in the decoded data; in that case save the decoded bytes so the secret can be masked. `bodyRepresentation` identifies whether the response body is `identity`, `content-encoded`, or `content-decoded`. Existing body limits and early transport exits still apply. A `null` body means no bytes were captured, and `bodyComplete` marks completeness. This is not a packet capture.
- Replace only recognized secret values before writing anything to disk, including temporary files. Check the captured URL, headers, and bodies for known saved and runtime credential values and their recognized representations. Text normally uses `[REDACTED]`; body matches are replaced by the same number of zero bytes. Do not drop fields or bodies based on their format or because they might contain an unknown secret. Unknown secrets and other sensitive application data may still be present, so treat the history directory as private.
- Do not expose history, history paths, or saved responses through MCP tools or resources. Working files are private and ignored by Git. Recording defaults to off; confirmed local panel actions change the installation-wide policy or clear entries. Retain seven days and at most 200 MiB of entries. Remove expired and oldest files at startup, before saves, and hourly while MCP runs. Clearing does not disable recording, and in-flight calls from the previous recording revision cannot repopulate the cleared history.

**Acceptance:** With recording enabled, a request and the final response remain available after restart. Fixtures verify that recognized secret values are replaced before disk writes and that every other captured byte is preserved, including bodies with no recognized matches. Mark actual truncation or missing data explicitly. Neither MCP discovery nor MCP results expose the stored history.
