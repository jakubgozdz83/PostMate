---
title: 'Phase 5: Request Chaining, Assertions & Session State'
date_created: 2026-11-30
---

# Phase 5: Request Chaining, Assertions & Session State

**Status:** TO-BE

## Purpose and scope

Support multi-step API workflows without returning server-side session values to the model.

## Response assertions

Check status, JSONPath expressions, and latency without copying sensitive response values into assertion failures.

## Request chaining with scoped state

Extract named IDs or tokens into bounded, expiring in-memory state scoped to the workflow and approved destination. Expose only references to the model. Obtain any required approval for each step. Clear chain state when the workflow ends or expires.

## Cookie-based sessions

Start with an in-memory cookie jar isolated by profile and session. Enforce cookie scope and expiry, and keep cookie values out of model-visible output and logs. Decide separately whether sessions should survive a restart. Choose a library and a protected storage format before adding opt-in persistence.
