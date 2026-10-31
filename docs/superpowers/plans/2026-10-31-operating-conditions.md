# Operating Conditions Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Reproduce operating-condition failures and measure a defined reconnect workload through real HTTP APIs.

**Architecture:** Reuse the durable sender and transactional receiver. Share synthetic workload/fixture helpers between an opt-in acceptance suite and a standalone HTTP load runner.

**Tech Stack:** TypeScript, Bun tests, Node server process, Prisma/PostgreSQL.

**Spec:** docs/superpowers/specs/2026-10-31-operating-conditions-design.md

## Global Constraints

- Default workload: 60 machines, 60 zones, 24-hour outage, ten-second capture interval.
- No pacing during backlog delivery; session and 180-day seasonal queries overlap ingestion.
- Dedicated migrated database; fixture-scoped cleanup; no credentials in output.

## Review Focus

- Reject invalid workload options before provisioning data.
- Lost acknowledgements and real receiver restarts retain envelope identity.
- Delayed data preserves newest observation state and capture-day summaries.
- Failed requests and incorrect counts fail the workload instead of reporting success.
- Every subprocess, query worker and fixture is cleaned up after failure.

### Task 1: Define and validate reusable workload

Files: scripts/lib/fleet-workload.ts, tests/fleet-workload.test.ts.

- [x] Write and run failing tests for default backlog size, all zones, ten-second timestamps, invalid parameters and measured HTTP failures.
- [x] Implement validated config, synthetic messages, HTTP measurements and bounded concurrent workload helpers.
- [x] Run the focused tests.

### Task 2: Exercise delivery operating conditions

Files: tests/operating-conditions.test.ts, tests/durable-sink.test.ts, scripts/lib/fleet-fixture.ts.

- [x] Add a virtual 24-hour outage test producing 8,640 durable readings and recovering them after sender restart.
- [x] Add opt-in real server crash/restart tests with pending disk telemetry, lost acknowledgements, all zones, delayed duplicates and overlapping queries.
- [x] Assert exact raw/summary counts, monotonic observation time, receipt identity and coverage.
- [x] Run unit and dedicated-database acceptance tests.

### Task 3: Run and document fleet load

Files: scripts/load-fleet.ts, package.json, README.md.

- [x] Add configurable HTTP baseline/reconnect runner with concurrent queries and per-endpoint metrics.
- [x] Verify resulting counts/zone coverage and return nonzero on HTTP/correctness errors.
- [x] Document full workload, smoke overrides, setup, commands and measurement limits.
- [x] Run smoke workload, full test suite, formatting, type check and build; review final diff.
