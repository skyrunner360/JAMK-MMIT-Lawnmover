import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { FleetFixture } from './lib/fleet-fixture';
import {
	MeasuredClient,
	concurrent,
	workloadConfig,
	readingMessage,
	reconnectFleet,
	queryMachine
} from './lib/fleet-workload';

const { values } = parseArgs({
	args: process.argv.slice(2),
	options: {
		url: { type: 'string' },
		'fleet-size': { type: 'string' },
		'outage-hours': { type: 'string' },
		concurrency: { type: 'string' },
		'query-workers': { type: 'string' },
		'baseline-samples': { type: 'string' },
		'baseline-interval-ms': { type: 'string' }
	}
});
if (!process.env.DATABASE_URL || !values.url)
	throw new Error(
		'Set DATABASE_URL to a dedicated migrated database and supply --url for the server using it'
	);
const number = (value: string | undefined) => (value === undefined ? undefined : Number(value));
const config = workloadConfig({
	fleetSize: number(values['fleet-size']),
	outageHours: number(values['outage-hours']),
	concurrency: number(values.concurrency),
	queryWorkers: number(values['query-workers']),
	baselineSamples: number(values['baseline-samples']),
	baselineIntervalMs: number(values['baseline-interval-ms'])
});
const client = new MeasuredClient(values.url),
	db = new PrismaClient();
const fixture = new FleetFixture(db, config.fleetSize);
const report: Record<string, unknown> = {
	config,
	capture_interval_ms: 10000,
	outage_clock: 'simulated',
	backlog_delivery: 'unpaced, one in-flight request per active machine',
	expected_backlog_readings: config.fleetSize * config.backlogSamples
};
try {
	await fixture.create();
	await fixture.initialize(client, config.concurrency);
	const baselineStart = performance.now();
	for (let i = 0; i < config.baselineSamples; i++) {
		if (i) await Bun.sleep(config.baselineIntervalMs);
		await concurrent(fixture.machines, config.concurrency, async (machine) => {
			if (!(await client.post(machine, readingMessage(i))).inserted)
				throw new Error('Baseline reading was not inserted');
		});
	}
	report.baseline_duration_ms = performance.now() - baselineStart;
	report.reconnect = await reconnectFleet(client, fixture.machines, config);
	report.correctness = await fixture.verify(config.baselineSamples + config.backlogSamples);
	await concurrent(fixture.machines, config.concurrency, (machine) =>
		queryMachine(client, machine, config.baselineSamples + config.backlogSamples)
	);
	report.passed = true;
} catch (error) {
	report.passed = false;
	report.error = error instanceof Error ? error.message : String(error);
	process.exitCode = 1;
} finally {
	try {
		await fixture.cleanup();
	} catch (error) {
		report.passed = false;
		report.cleanup_error = error instanceof Error ? error.message : String(error);
		process.exitCode = 1;
	} finally {
		await db.$disconnect();
		report.http = client.report();
		console.log(JSON.stringify(report, null, 2));
	}
}
