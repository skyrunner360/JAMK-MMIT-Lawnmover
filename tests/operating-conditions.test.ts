import { expect, test } from 'bun:test';
import { PrismaClient } from '@prisma/client';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetFixture } from '../scripts/lib/fleet-fixture';
import {
	MeasuredClient,
	concurrent,
	queryMachine,
	readingMessage,
	reconnectFleet,
	workloadConfig
} from '../scripts/lib/fleet-workload';
import { createDurableSink } from '../src/lib/sim/durable-sink.js';
import { flushOutbox, recoveryDeadline } from './helpers/outbox';

const enabled = process.env.MOWER_ACCEPTANCE_TESTS === '1';

test.skipIf(!enabled)(
	'sixty-machine recovery survives a receiver crash with pending telemetry and concurrent history queries',
	async () => {
		if (!process.env.DATABASE_URL)
			throw new Error('Set DATABASE_URL to a dedicated migrated test database');
		const db = new PrismaClient(),
			fixture = new FleetFixture(db, 60);
		const directory = mkdtempSync(join(tmpdir(), 'mower-restart-'));
		// Reserve an ephemeral local port; the owned Node process reuses it after its crash.
		const reservation = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
		const port = reservation.port!;
		reservation.stop(true);
		const base = `http://127.0.0.1:${port}`,
			client = new MeasuredClient(base);
		let server: ReturnType<typeof Bun.spawn> | undefined;
		let output: Promise<string> | undefined;
		let sender: ReturnType<typeof createDurableSink> | undefined;
		let releaseRetry = () => {};
		async function stopServer() {
			if (server) {
				server.kill('SIGKILL');
				await server.exited;
				await output;
				server = undefined;
			}
		}
		async function startServer() {
			const child = Bun.spawn(['node', 'build'], {
				env: {
					...process.env,
					HOST: '127.0.0.1',
					PORT: String(port),
					ORIGIN: base,
					BETTER_AUTH_SECRET: 'acceptance-test-only-secret-at-least-32-characters'
				},
				stdout: 'pipe',
				stderr: 'pipe'
			});
			server = child;
			output = Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text()
			]).then((s) => s.join('\n'));
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline) {
				if (server.exitCode !== null) throw new Error(`Acceptance server exited: ${await output}`);
				try {
					if ((await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) })).ok) return;
				} catch {
					/* startup */
				}
				await Bun.sleep(50);
			}
			throw new Error('Acceptance server failed to become ready; run bun run build first');
		}
		try {
			await fixture.create();
			await startServer();
			await fixture.initialize(client, 10);
			const machine = fixture.machines[0];
			let crashed = () => {};
			const crashReached = new Promise<void>((resolve) => {
				crashed = resolve;
			});
			let firstId: string | null = null;
			sender = createDurableSink({
				directory,
				url: base + '/api/ingest',
				machineId: machine.id,
				token: machine.token,
				runId: machine.runId,
				transport: async (url: any, init: any) => {
					const response = await fetch(url, init);
					expect(response.status).toBe(200);
					await response.text(); // Commit happened, but the sender never receives its acknowledgement.
					firstId = new Headers(init.headers).get('x-message-id');
					await stopServer();
					throw new Error('receiver crashed after commit, acknowledgement lost');
				},
				sleep: async () => {
					await new Promise<void>((resolve) => {
						releaseRetry = resolve;
						crashed();
					});
				}
			});
			for (let i = 0; i <= 60; i++) sender(readingMessage(i));
			await recoveryDeadline(crashReached);
			expect(readdirSync(directory).filter((f) => f.endsWith('.json'))).toHaveLength(61);
			expect(await db.reading.count({ where: { session_ref: machine.sessionId } })).toBe(1);
			const committed = await db.reading.findFirstOrThrow({
				where: { session_ref: machine.sessionId }
			});
			const closing = sender.close();
			releaseRetry();
			await closing;
			await startServer();
			sender = createDurableSink({
				directory,
				url: base + '/api/ingest',
				machineId: machine.id,
				token: machine.token,
				runId: crypto.randomUUID()
			});
			await flushOutbox(sender);
			await sender.close();
			expect(readdirSync(directory).filter((f) => f.endsWith('.json'))).toHaveLength(0);
			expect(await db.reading.count({ where: { session_ref: machine.sessionId } })).toBe(61);
			expect(
				await db.deliveryReceipt.count({ where: { machine_id: machine.id, message_id: firstId! } })
			).toBe(1);
			const first = await db.reading.findFirstOrThrow({
				where: { session_ref: machine.sessionId },
				orderBy: { timestamp: 'asc' }
			});
			expect(first.timestamp.toISOString()).toBe('2026-04-01T12:00:00.000Z');
			expect(first.id).toBe(committed.id);
			expect(first.received_at).toEqual(committed.received_at);
			expect(first.received_at!.getTime()).toBeGreaterThan(first.timestamp.getTime());
			// Replaying the acknowledged first delivery after an actual process restart is idempotent.
			expect((await client.post(machine, readingMessage(0), firstId!)).inserted).toBe(false);
			const others = fixture.machines.slice(1);
			await concurrent(others, 10, async (m) => {
				await client.post(m, readingMessage(0));
			});
			const result = await reconnectFleet(
				client,
				others,
				workloadConfig({
					fleetSize: 60,
					outageHours: 1 / 6,
					baselineSamples: 1,
					concurrency: 10
				})
			);
			expect(result.unique_readings).toBe(3540);
			expect(result.replays).toBe(59);
			expect(result.query_rounds).toBeGreaterThan(0);
			await queryMachine(client, machine);
			expect(await fixture.verify(61)).toEqual({
				expected_readings: 3660,
				raw_readings: 3660,
				summary_samples: 3660,
				zones_per_property: 60
			});
			await concurrent(fixture.machines, 10, (m) => queryMachine(client, m, 61));
			const fleet = await client.get(`/api/fleet?property_id=${fixture.propertyId}&limit=100`);
			expect(fleet.zones).toHaveLength(60);
			expect(fleet.machines).toHaveLength(60);
			// Full-day backlog is a separate fixture so routine acceptance avoids
			// the 518,400-reading capacity run while still checking UTC rollover exactly.
			const dayFixture = new FleetFixture(db, 1);
			try {
				await dayFixture.create();
				await dayFixture.initialize(client, 1);
				const dayMachine = dayFixture.machines[0];
				await client.post(dayMachine, readingMessage(0));
				await client.post(dayMachine, readingMessage(1));
				const dayResult = await reconnectFleet(
					client,
					dayFixture.machines,
					workloadConfig({ fleetSize: 1 })
				);
				expect(dayResult.unique_readings).toBe(8640);
				expect(dayResult.replays).toBe(144);
				expect((await dayFixture.verify(8642)).raw_readings).toBe(8642);
				await queryMachine(client, dayMachine, 8642);
				const trends = await client.get(
					`/api/trends?machine_id=${dayMachine.id}&from=2026-04-01&to=2026-04-03`
				);
				expect(trends.data.map((day: any) => day.sample_count)).toEqual([4320, 4322, null]);
				const summary = await db.dailySummary.findMany({
					where: { machine_id: dayMachine.id },
					orderBy: { day: 'asc' }
				});
				expect(summary.map((day) => day.anomaly_count)).toEqual([432, 433]);
			} finally {
				await dayFixture.cleanup();
			}
		} finally {
			const closing = sender?.close();
			releaseRetry();
			await closing;
			await stopServer();
			try {
				await fixture.cleanup();
			} finally {
				await db.$disconnect();
			}
			rmSync(directory, { recursive: true, force: true });
		}
	},
	180000
);
