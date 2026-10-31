# Operating conditions acceptance and load testing

Approved workload: 60 machines, all 60 property zones, 24 hours of buffered readings at a ten-second capture interval. Reconnect uploads run without capture-cadence pacing while session and seasonal queries run concurrently.

Extend the existing durable outbox, HTTP ingestion, transactional receipts and daily summaries. A replacement delivery architecture would duplicate existing guarantees; query-only SQL benchmarks cannot exercise reconnect contention. The chosen approach adds repeatable acceptance scenarios plus a configurable HTTP workload runner.

Acceptance covers a full day of disk buffering with virtual retry time, sender recovery, real receiver process termination/restart with unacknowledged telemetry, delayed/out-of-order uploads and duplicates, all 60 zones, exact raw/summary counts, capture/arrival timestamps and concurrent bounded session/seasonal queries. Database/process scenarios are opt-in against a dedicated migrated database and an owned server process. The normal test suite remains fast.

The load runner provisions an isolated fixture property using the same database as the target HTTP server. Defaults are 60 machines, 24 outage hours, two baseline samples at ten-second intervals, 60 concurrent senders and two query workers. It streams synthetic backlog rather than retaining half a million disk files. The separate outbox acceptance test verifies actual disk durability. Each machine sends newest backlog data before older data and replays selected envelopes. All machines use all 60 zones. Reports include configuration, expected/actual counts, phase duration, throughput, HTTP errors and per-endpoint latency percentiles. Correctness failures exit nonzero. Only fixture-owned rows are removed in finally; credentials never appear in reports.

No production SLA is assumed. No schema changes, retention policy or UI changes are needed. Full load runs are explicitly invoked; small smoke workloads verify the runner locally.
