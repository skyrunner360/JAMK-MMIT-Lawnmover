import type { createDurableSink } from '../../src/lib/sim/durable-sink.js';

/** Reject into the test's finally block instead of relying on Bun's outer timeout. */
export async function recoveryDeadline<T>(operation: Promise<T>, timeoutMs = 15_000) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() => reject(new Error('Recovery deadline exceeded; outbox retained')),
			timeoutMs
		);
	});
	try {
		return await Promise.race([operation, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

export async function flushOutbox(sink: ReturnType<typeof createDurableSink>, timeoutMs = 15_000) {
	try {
		await recoveryDeadline(sink.flush(), timeoutMs);
	} catch (error) {
		await sink.close();
		throw error;
	}
}
