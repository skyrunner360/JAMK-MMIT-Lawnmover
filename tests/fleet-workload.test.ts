import { expect, test } from 'bun:test';
import {
	workloadConfig,
	readingMessage,
	zoneMessage,
	MeasuredClient,
	reconnectFleet,
	queryMachine
} from '../scripts/lib/fleet-workload';
import { parseMessage } from '../src/lib/server/mower/validation';

test('default fleet buffers 518400 readings and captures all sixty zones at ten-second intervals', () => {
	const config = workloadConfig();
	expect(config.fleetSize * config.backlogSamples).toBe(518400);
	expect(zoneMessage().data).toHaveLength(60);
	const zones = new Set<number>();
	for (let i = 0; i < 8640; i++) {
		const row = parseMessage(readingMessage(i));
		if (row.type !== 'reading') throw new Error('Expected reading');
		zones.add(row.data.zone_id);
	}
	expect(zones.size).toBe(60);
	expect(readingMessage(0).data.timestamp).toBe('2026-04-01T12:00:00.000Z');
	expect(readingMessage(8639).data.timestamp).toBe('2026-04-02T11:59:50.000Z');
});

test('invalid fleet, outage and concurrency options reject before creating fixtures', () => {
	for (const options of [
		{ fleetSize: 0 },
		{ fleetSize: 1.5 },
		{ fleetSize: NaN },
		{ outageHours: 0 },
		{ outageHours: Infinity },
		{ outageHours: 0.0001 },
		{ concurrency: -1 },
		{ queryWorkers: 0 },
		{ baselineSamples: 0 },
		{ baselineIntervalMs: -1 }
	])
		expect(() => workloadConfig(options)).toThrow();
});

test('HTTP failures fail a reconnect workload and retain metrics', async () => {
	const server = Bun.serve({
		port: 0,
		fetch: () => new Response('unavailable', { status: 503 })
	});
	try {
		const client = new MeasuredClient(server.url.toString());
		await expect(client.get('/api/sessions')).rejects.toThrow('503');
		expect(client.report()['GET /api/sessions'].errors).toBe(1);
		expect(client.report()['GET /api/sessions'].requests).toBe(1);
		await expect(
			reconnectFleet(
				client,
				[
					{
						id: crypto.randomUUID(),
						token: 'x',
						runId: crypto.randomUUID(),
						sessionId: crypto.randomUUID()
					}
				],
				workloadConfig({ fleetSize: 1, outageHours: 1 / 60 })
			)
		).rejects.toThrow();
	} finally {
		server.stop(true);
	}
});

test('mismatched successful acknowledgements are counted as failures', async () => {
	const server = Bun.serve({
		port: 0,
		fetch: () =>
			Response.json({
				accepted: true,
				inserted: true,
				run_id: crypto.randomUUID(),
				message_id: crypto.randomUUID()
			})
	});
	try {
		const client = new MeasuredClient(server.url.toString());
		await expect(
			client.post(
				{ id: crypto.randomUUID(), token: 'x', runId: crypto.randomUUID(), sessionId: '' },
				readingMessage(0)
			)
		).rejects.toThrow('Invalid ingestion acknowledgement');
		expect(client.report()['POST /api/ingest'].errors).toBe(1);
	} finally {
		server.stop(true);
	}
});

test('reconnect query validation rejects empty readings and missing seasonal observations', async () => {
	const machine = {
		id: crypto.randomUUID(),
		token: 'x',
		runId: crypto.randomUUID(),
		sessionId: crypto.randomUUID()
	};
	let emptyReadings = true;
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === '/api/sessions') return Response.json({ data: [{ id: machine.sessionId }] });
			if (path === '/api/readings')
				return Response.json({ data: emptyReadings ? [] : [{ session_ref: machine.sessionId }] });
			return Response.json({
				source: 'daily_summary',
				data: Array.from({ length: 180 }, (_, i) => ({
					day: new Date(Date.UTC(2026, 3, 1) + i * 86400000).toISOString().slice(0, 10),
					sample_count: null
				}))
			});
		}
	});
	try {
		const client = new MeasuredClient(server.url.toString());
		await expect(queryMachine(client, machine)).rejects.toThrow('query contract');
		emptyReadings = false;
		await expect(queryMachine(client, machine)).rejects.toThrow('query contract');
	} finally {
		server.stop(true);
	}
});

test('final HTTP verification rejects stale counts even when all query shapes are valid', async () => {
	const machine = {
		id: crypto.randomUUID(),
		token: 'x',
		runId: crypto.randomUUID(),
		sessionId: crypto.randomUUID()
	};
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === '/api/sessions') return Response.json({ data: [{ id: machine.sessionId }] });
			if (path.startsWith('/api/sessions/'))
				return Response.json({ data: { _count: { readings: 1 } } });
			if (path === '/api/readings')
				return Response.json({
					data: [
						{ session_ref: machine.sessionId, timestamp: '2026-04-01T12:00:00.000Z', zone_id: 1 }
					],
					pagination: { limit: 200, offset: 0, has_more: false }
				});
			return Response.json({
				source: 'daily_summary',
				data: Array.from({ length: 180 }, (_, i) => ({
					day: new Date(Date.UTC(2026, 3, 1) + i * 86400000).toISOString().slice(0, 10),
					sample_count: i === 0 ? 1 : null,
					anomaly_rate: i === 0 ? 1 : null,
					motor_current_mean: i === 0 ? 2 : null,
					temperature_max: i === 0 ? 30 : null
				}))
			});
		}
	});
	try {
		await expect(
			queryMachine(new MeasuredClient(server.url.toString()), machine, 2)
		).rejects.toThrow('Final');
	} finally {
		server.stop(true);
	}
});
