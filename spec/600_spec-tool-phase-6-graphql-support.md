---
title: 'Phase 6: GraphQL Support'
date_created: 2026-11-30
---

# Phase 6: GraphQL Support

**Status:** TO-BE

## Purpose and scope

Build on the HTTP client to support GraphQL queries, mutations, and schema introspection. GraphQL is not a prerequisite for OpenAPI or request chaining.

## Approval requirements

For the dedicated GraphQL path, require confirmation for mutations and operations that cannot be established as read-only, regardless of HTTP method. The [generic HTTP approval rules](200_spec-design-phase-2-general-http-client-and-user-approval.md#require-human-approval-before-exposing-writes) still apply to the generic tool.
