import tailwindcss from '@tailwindcss/vite';
import cloudflare from '@sveltejs/adapter-cloudflare';
import node from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig, loadEnv } from 'vite';
import { loadDataset } from './src/lib/server/mower-simulator.js';

export default defineConfig(({ mode }) => ({
	define:
		mode === 'cloudflare'
			? { __MOWER_WORKER_DATASET__: JSON.stringify(loadDataset()) }
			: undefined,
	plugins: [
		tailwindcss(),
		sveltekit({
			// Node adapter 6 uses paths.origin rather than the old runtime ORIGIN option.
			paths: { origin: loadEnv(mode, process.cwd(), '').ORIGIN || undefined },
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			adapter: mode === 'cloudflare' ? cloudflare() : node()
		})
	]
}));
