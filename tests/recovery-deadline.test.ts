import { expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDurableSink } from '../src/lib/sim/durable-sink.js';
import { flushOutbox } from './helpers/outbox';

test('recovery deadline closes retries and retains unacknowledged telemetry', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'mower-deadline-'));
	const run = crypto.randomUUID();
	const sink = createDurableSink({
		directory,
		url: 'http://local',
		machineId: run,
		runId: run,
		token: 'x',
		transport: async () => new Response('', { status: 503 })
	});
	try {
		sink({ type: 'reading', data: 1 });
		await expect(flushOutbox(sink, 20)).rejects.toThrow('Recovery deadline');
		expect(readdirSync(directory).filter((name) => name.endsWith('.json'))).toHaveLength(1);
		expect(readdirSync(directory)).not.toContain('owner.lock');
	} finally {
		await sink.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
