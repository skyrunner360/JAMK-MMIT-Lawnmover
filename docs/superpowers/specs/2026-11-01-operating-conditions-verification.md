# Operating conditions verification

Verified locally against a dedicated, freshly migrated PostgreSQL 18 database and the built Node receiver.

- Complete Bun suite with `RUN_DB_TESTS=1`, `MOWER_ACCEPTANCE_TESTS=1` and `MOWER_FLEET_TEST_URL` enabled: **56 passed, 1 skipped, 0 failed**. The skipped test is the optional legacy demo streaming test (`MOWER_TEST_URL` was unset).
- Acceptance killed a real receiver process after commit/before acknowledgement, retained 61 disk envelopes, restarted the receiver and sender, and verified unchanged first-arrival/capture timestamps, exact reading counts and receipt deduplication.
- Sixty-machine acceptance covered all sixty zones, out-of-order readings, replay requests, exact coverage/counters and concurrent session/seasonal queries.
- Full-day acceptance uploaded 8,640 buffered readings plus two baseline readings on a separate machine. UTC summary sample counts were exactly **4,320 and 4,322**, anomaly counts **432 and 433**, and the next day remained null. Final HTTP session counts, first/last reading pages and every seasonal day were checked independently of direct database verification.
- Durable-outbox acceptance simulated 24 hours of capped network retry backoff, retained 8,640 envelopes on disk, recovered them after sender restart, and checked original run identity and all sixty zones.
- Recovery-deadline regression proved that failed recovery stops retries, releases the owner lock and retains pending telemetry. Query regressions proved that empty readings, missing seasonal observations and stale final counts fail verification.

The final CLI smoke workload used 60 machines, 60 backlog samples per machine, one baseline sample and two query workers. It reported 3,600 unique backlog readings, 60 replays, 370 concurrent query rounds, zero HTTP errors and exact raw/summary totals of 3,660. Measured reconnect throughput was approximately 751 readings/second versus a normal fleet cadence of 6 readings/second. Another CLI run exercised a complete 24-hour backlog on one machine: 8,640 backlog readings, 144 replays, zero HTTP errors and exact raw/summary totals of 8,642. These are local measurements, not production capacity guarantees.

The default **60-machine × 24-hour = 518,400-reading** capacity workload is implemented and documented but was not run in full during this change. The normal acceptance suite combines a sixty-machine shorter burst with a separate full-day backlog to keep it repeatable in about a minute.

`bun run check`, `bun run check:workload`, `bun run build`, `bunx prisma validate`, changed-file Prettier checks and `git diff --check` passed. Repository-wide `bun run lint` still reports pre-existing formatting in `prisma.config.ts`, `src/lib/server/auth.ts`, `tests/simulator.test.ts` and a parser error in an existing documentation example containing `+++` markup. Those unrelated files were not changed.

Review identified two issues, both fixed with failing-then-passing regression tests: insufficient HTTP query value validation, and unbounded recovery waits that could bypass test cleanup.
