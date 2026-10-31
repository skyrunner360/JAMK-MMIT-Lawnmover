import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { newCredential } from '../../src/lib/server/mower/fleet';
import {
	CAPTURE_START,
	CAPTURE_INTERVAL_MS,
	concurrent,
	zoneMessage,
	sessionMessage,
	type FleetMachine,
	type MeasuredClient
} from './fleet-workload';

/** Owns only its generated UUIDs, including when setup fails partway through. */
export class FleetFixture {
	readonly propertyId = randomUUID();
	readonly machines: FleetMachine[];
	private hashes: string[];
	constructor(
		private db: PrismaClient,
		fleetSize: number
	) {
		this.hashes = [];
		this.machines = Array.from({ length: fleetSize }, () => {
			const credential = newCredential();
			this.hashes.push(credential.token_hash);
			return { id: randomUUID(), token: credential.token, runId: randomUUID(), sessionId: '' };
		});
	}
	async create() {
		await this.db.property.create({
			data: { id: this.propertyId, name: 'Operating conditions fixture' }
		});
		await this.db.propertyZone.createMany({
			data: zoneMessage().data.map((z) => ({
				property_id: this.propertyId,
				zone_id: z.zone_id,
				area_m2: z.area_m2
			}))
		});
		await this.db.mowingCycle.create({
			data: {
				property_id: this.propertyId,
				started_at: new Date(CAPTURE_START - CAPTURE_INTERVAL_MS)
			}
		});
		await this.db.machine.createMany({
			data: this.machines.map((m, i) => ({
				id: m.id,
				property_id: this.propertyId,
				name: `Load mower ${i + 1}`,
				token_hash: this.hashes[i]
			}))
		});
	}
	async initialize(client: MeasuredClient, concurrency: number) {
		await concurrent(this.machines, concurrency, async (machine) => {
			await client.post(machine, zoneMessage());
			await client.post(machine, sessionMessage());
			const sessions = await client.get(`/api/sessions?machine_id=${machine.id}`);
			if (sessions.data?.length !== 1) throw new Error('Fixture session not found through HTTP');
			machine.sessionId = sessions.data[0].id;
		});
	}
	async verify(samplesPerMachine: number) {
		let raw = 0,
			summaries = 0;
		for (const machine of this.machines) {
			const [readings, days, state, progress, zones] = await Promise.all([
				this.db.reading.groupBy({
					by: ['zone_id'],
					where: { session: { run_id: machine.runId } },
					_count: true
				}),
				this.db.dailySummary.findMany({
					where: { machine_id: machine.id },
					orderBy: { day: 'asc' }
				}),
				this.db.machine.findUniqueOrThrow({ where: { id: machine.id } }),
				this.db.zoneProgress.findMany({ where: { machine_id: machine.id } }),
				this.db.zone.findMany({ where: { run_id: machine.runId } })
			]);
			const count = readings.reduce((sum, r) => sum + r._count, 0);
			const expectedDays = new Map<string, { samples: number; anomalies: number }>();
			for (let i = 0; i < samplesPerMachine; i++) {
				const day = new Date(CAPTURE_START + i * CAPTURE_INTERVAL_MS).toISOString().slice(0, 10);
				const value = expectedDays.get(day) ?? { samples: 0, anomalies: 0 };
				value.samples++;
				if (i % 10 === 0) value.anomalies++;
				expectedDays.set(day, value);
			}
			if (
				count !== samplesPerMachine ||
				readings.length !== Math.min(60, samplesPerMachine) ||
				progress.length !== Math.min(60, samplesPerMachine) ||
				zones.length !== 60 ||
				zones.reduce((sum, z) => sum + z.time_spent_s, 0) !== samplesPerMachine * 10 ||
				state.last_observed_at?.getTime() !==
					CAPTURE_START + (samplesPerMachine - 1) * CAPTURE_INTERVAL_MS ||
				!state.last_received_at ||
				days.length !== expectedDays.size
			)
				throw new Error('Fleet raw/zone/freshness correctness check failed');
			for (const day of days) {
				const expected = expectedDays.get(day.day.toISOString().slice(0, 10));
				if (
					!expected ||
					day.sample_count !== expected.samples ||
					day.anomaly_count !== expected.anomalies ||
					day.motor_current_sum !== expected.samples * 2 ||
					day.battery_sum !== expected.samples * 80 ||
					day.motor_current_max !== 2 ||
					day.temperature_max !== 30 ||
					day.battery_min !== 80
				)
					throw new Error('Capture-day summary correctness check failed');
			}
			for (const zone of progress) {
				const definition = await this.db.propertyZone.findUniqueOrThrow({
					where: { id: zone.zone_ref }
				});
				const observations = readings.find((r) => r.zone_id === definition.zone_id)!._count;
				const lastIndex =
					definition.zone_id - 1 + Math.floor((samplesPerMachine - definition.zone_id) / 60) * 60;
				const expectedCoverage = Math.min(100, (observations * 100 * 0.4 * 10 * 0.25) / 150);
				if (
					Math.abs(zone.coverage_pct - expectedCoverage) > 1e-8 ||
					zone.observed_at?.getTime() !== CAPTURE_START + lastIndex * CAPTURE_INTERVAL_MS
				)
					throw new Error('Zone coverage/observation correctness check failed');
			}
			raw += count;
			summaries += days.reduce((sum, day) => sum + day.sample_count, 0);
		}
		return {
			expected_readings: samplesPerMachine * this.machines.length,
			raw_readings: raw,
			summary_samples: summaries,
			zones_per_property: 60
		};
	}
	async cleanup() {
		const ids = this.machines.map((m) => m.id);
		await this.db.zoneProgress.deleteMany({ where: { machine_id: { in: ids } } });
		await this.db.dailySummary.deleteMany({ where: { machine_id: { in: ids } } });
		await this.db.simulationRun.deleteMany({ where: { machine_id: { in: ids } } });
		await this.db.machine.deleteMany({ where: { id: { in: ids }, property_id: this.propertyId } });
		await this.db.propertyZone.deleteMany({ where: { property_id: this.propertyId } });
		await this.db.mowingCycle.deleteMany({ where: { property_id: this.propertyId } });
		await this.db.property.deleteMany({ where: { id: this.propertyId } });
	}
}
