import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const CAPTURE_INTERVAL_MS = 10_000;
export const CAPTURE_START = Date.parse('2026-04-01T12:00:00Z');
const configSchema = z
	.object({
		fleetSize: z.number().int().min(1).max(1000).default(60),
		outageHours: z.number().positive().max(168).default(24),
		concurrency: z.number().int().min(1).max(1000).default(60),
		queryWorkers: z.number().int().min(1).max(100).default(2),
		baselineSamples: z.number().int().min(1).max(60).default(2),
		baselineIntervalMs: z.number().int().min(0).max(60_000).default(CAPTURE_INTERVAL_MS)
	})
	.strict();

export function workloadConfig(input: z.input<typeof configSchema> = {}) {
	const config = configSchema.parse(input);
	const backlogSamples = config.outageHours * 360;
	if (!Number.isInteger(backlogSamples) || backlogSamples < 1)
		throw new Error('Outage must contain a positive whole number of ten-second readings');
	return { ...config, backlogSamples };
}
export type WorkloadConfig = ReturnType<typeof workloadConfig>;
export type FleetMachine = { id: string; token: string; runId: string; sessionId: string };

export function zoneMessage() {
	return {
		type: 'zones' as const,
		data: Array.from({ length: 60 }, (_, i) => ({
			zone_id: i + 1,
			area_m2: 150,
			grass_density: 0.5,
			avg_slope_deg: 0,
			avg_motor_current_a: 0,
			avg_speed_mps: 0,
			time_spent_s: 0,
			anomaly_count: 0,
			obstacle_events: 0,
			coverage_pct: 0
		}))
	};
}
export function sessionMessage() {
	return {
		type: 'session_start' as const,
		data: {
			session_id: 1,
			start_time: new Date(CAPTURE_START).toISOString(),
			weather: 'synthetic',
			bearing_wear: 0
		}
	};
}
export function readingMessage(index: number) {
	return {
		type: 'reading' as const,
		data: {
			timestamp: new Date(CAPTURE_START + index * CAPTURE_INTERVAL_MS).toISOString(),
			session_id: 1,
			zone_id: (index % 60) + 1,
			latitude: 62.24,
			longitude: 25.74,
			speed_mps: 0.4,
			heading_deg: 0,
			mode: 'mowing' as const,
			battery_pct: 80,
			voltage_v: 24,
			current_a: 2,
			battery_temp_c: 30,
			motor_current_a: 2,
			motor_rpm: 3000,
			slope_deg: 0,
			grass_load: 0.5,
			ambient_temp_c: 20,
			humidity_pct: 50,
			rain: false,
			is_anomaly: index % 10 === 0
		}
	};
}

type Metric = { requests: number; errors: number; durations: number[] };
/** Request timings include body transfer/JSON decoding. No credentials or payloads are logged. */
export class MeasuredClient {
	private metrics = new Map<string, Metric>();
	constructor(
		private base: string,
		private timeoutMs = 30_000
	) {
		const url = new URL(base);
		if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Use an HTTP(S) server URL');
	}
	async get(path: string) {
		return this.request(path);
	}
	async post(machine: FleetMachine, message: unknown, messageId: string = randomUUID()) {
		const ack = await this.request(
			'/api/ingest',
			{
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${machine.token}`,
					'x-machine-id': machine.id,
					'x-run-id': machine.runId,
					'x-message-id': messageId
				},
				body: JSON.stringify(message)
			},
			(ack) =>
				ack.accepted === true &&
				ack.run_id === machine.runId &&
				ack.message_id === messageId &&
				typeof ack.inserted === 'boolean'
		);
		return ack as { accepted: true; inserted: boolean; run_id: string; message_id: string };
	}
	private async request(path: string, init?: RequestInit, validate?: (body: any) => boolean) {
		const endpoint = path
			.split('?')[0]
			.replace(/\/api\/sessions\/[\da-f-]{36}$/, '/api/sessions/:id');
		const key = `${init?.method ?? 'GET'} ${endpoint}`;
		const metric = this.metrics.get(key) ?? { requests: 0, errors: 0, durations: [] };
		this.metrics.set(key, metric);
		metric.requests++;
		const start = performance.now();
		try {
			const response = await fetch(new URL(path, this.base), {
				...init,
				signal: AbortSignal.timeout(this.timeoutMs)
			});
			if (!response.ok) {
				await response.text();
				throw new Error(`${key}: HTTP ${response.status}`);
			}
			const body = await response.json();
			if (validate && !validate(body)) throw new Error(`${key}: Invalid ingestion acknowledgement`);
			return body;
		} catch (error) {
			metric.errors++;
			throw error;
		} finally {
			metric.durations.push(performance.now() - start);
		}
	}
	report() {
		return Object.fromEntries(
			[...this.metrics].map(([key, metric]) => {
				const sorted = [...metric.durations].sort((a, b) => a - b);
				const percentile = (p: number) =>
					sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
				return [
					key,
					{
						requests: metric.requests,
						errors: metric.errors,
						p50_ms: percentile(0.5),
						p95_ms: percentile(0.95),
						p99_ms: percentile(0.99),
						max_ms: sorted.at(-1) ?? 0
					}
				];
			})
		);
	}
}

/** All workers settle before an error escapes, so fixture cleanup never races requests. */
export async function concurrent<T>(items: T[], count: number, work: (item: T) => Promise<void>) {
	let next = 0;
	let failure: unknown;
	await Promise.all(
		Array.from({ length: Math.min(items.length, count) }, async () => {
			while (!failure && next < items.length) {
				const item = items[next++];
				try {
					await work(item);
				} catch (error) {
					failure = error;
				}
			}
		})
	);
	if (failure) throw failure;
}

export async function queryMachine(
	client: MeasuredClient,
	machine: FleetMachine,
	expectedSamples?: number
) {
	const results = await Promise.allSettled([
		client.get(`/api/sessions?machine_id=${machine.id}&limit=50`),
		client.get(`/api/readings?machine_id=${machine.id}&session_id=${machine.sessionId}&limit=200`),
		client.get(`/api/trends?machine_id=${machine.id}&from=2026-04-01&to=2026-09-27`)
	]);
	for (const result of results) if (result.status === 'rejected') throw result.reason;
	const [sessions, readings, trends] = results.map((r) => (r as PromiseFulfilledResult<any>).value);
	if (
		!Array.isArray(sessions.data) ||
		sessions.data.length !== 1 ||
		sessions.data[0].id !== machine.sessionId ||
		!Array.isArray(readings.data) ||
		readings.data.length === 0 ||
		readings.data.length > 200 ||
		readings.data.some((r: any) => r.session_ref !== machine.sessionId) ||
		trends.source !== 'daily_summary' ||
		!Array.isArray(trends.data) ||
		trends.data.length !== 180 ||
		trends.data[0].day !== '2026-04-01' ||
		!(trends.data[0].sample_count > 0)
	)
		throw new Error('Session/seasonal query contract failed');
	if (expectedSamples === undefined) return;
	const offset = Math.max(0, expectedSamples - 200);
	const final = await Promise.allSettled([
		client.get(`/api/sessions/${machine.sessionId}?machine_id=${machine.id}`),
		client.get(
			`/api/readings?machine_id=${machine.id}&session_id=${machine.sessionId}&limit=200&offset=${offset}`
		)
	]);
	for (const result of final) if (result.status === 'rejected') throw result.reason;
	const [detail, tail] = final.map((r) => (r as PromiseFulfilledResult<any>).value);
	const validPage = (page: any, skip: number) =>
		Array.isArray(page.data) &&
		page.data.length === Math.min(200, expectedSamples - skip) &&
		page.pagination?.limit === 200 &&
		page.pagination?.offset === skip &&
		page.pagination?.has_more === expectedSamples - skip > 200 &&
		page.data.every((row: any, i: number) => {
			const index = expectedSamples - skip - i - 1;
			return (
				row.session_ref === machine.sessionId &&
				row.zone_id === (index % 60) + 1 &&
				row.timestamp === new Date(CAPTURE_START + index * CAPTURE_INTERVAL_MS).toISOString()
			);
		});
	if (
		detail.data?._count?.readings !== expectedSamples ||
		!validPage(readings, 0) ||
		!validPage(tail, offset)
	)
		throw new Error('Final session query contract failed');
	for (let dayIndex = 0; dayIndex < 180; dayIndex++) {
		const dayStart = Date.UTC(2026, 3, 1) + dayIndex * 86400000;
		const first = Math.max(0, Math.ceil((dayStart - CAPTURE_START) / CAPTURE_INTERVAL_MS));
		const end = Math.min(
			expectedSamples,
			Math.ceil((dayStart + 86400000 - CAPTURE_START) / CAPTURE_INTERVAL_MS)
		);
		const count = Math.max(0, end - first);
		const anomalies = count ? Math.floor((end - 1) / 10) - Math.ceil(first / 10) + 1 : 0;
		const day = trends.data[dayIndex];
		if (
			day.day !== new Date(dayStart).toISOString().slice(0, 10) ||
			day.sample_count !== (count || null) ||
			day.anomaly_rate !== (count ? anomalies / count : null) ||
			day.motor_current_mean !== (count ? 2 : null) ||
			day.temperature_max !== (count ? 30 : null)
		)
			throw new Error('Final seasonal query contract failed');
	}
}

export async function reconnectFleet(
	client: MeasuredClient,
	machines: FleetMachine[],
	config: WorkloadConfig
) {
	let finished = false;
	let queryFailure: unknown;
	let queryRounds = 0;
	const start = performance.now();
	const readers = Array.from({ length: config.queryWorkers }, async (_, worker) => {
		let index = worker;
		try {
			do {
				await queryMachine(client, machines[index++ % machines.length]);
				queryRounds++;
				// Bound query pressure and yield between rounds, including on fast local servers.
				if (!finished) await Bun.sleep(10);
			} while (!finished);
		} catch (error) {
			queryFailure = error;
		}
	});
	let replays = 0;
	try {
		await concurrent(machines, config.concurrency, async (machine) => {
			const last = config.baselineSamples + config.backlogSamples - 1;
			// Newest first makes subsequent uploads genuinely delayed/out of observation order.
			for (let step = 0; step < config.backlogSamples; step++) {
				if (queryFailure) throw queryFailure;
				const index = step === 0 ? last : config.baselineSamples + step - 1;
				const message = readingMessage(index),
					id = randomUUID();
				if (!(await client.post(machine, message, id)).inserted)
					throw new Error('Unique reading was not inserted');
				if (step % 60 === 0) {
					if ((await client.post(machine, message, id)).inserted)
						throw new Error('Replay inserted duplicate telemetry');
					replays++;
				}
			}
		});
	} finally {
		finished = true;
		await Promise.all(readers);
	}
	if (queryFailure) throw queryFailure;
	const durationMs = performance.now() - start;
	return {
		duration_ms: durationMs,
		unique_readings: machines.length * config.backlogSamples,
		replays,
		query_rounds: queryRounds,
		readings_per_second: (machines.length * config.backlogSamples) / (durationMs / 1000),
		normal_fleet_readings_per_second: machines.length / 10
	};
}
