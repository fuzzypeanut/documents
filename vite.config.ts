import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { jszip } from './vite.jszip';
import pkg from './package.json' with { type: 'json' };

export default defineConfig({
  base: './',
  plugins: [svelte(), jszip()],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  build: { outDir: 'dist', target: 'es2022', chunkSizeWarningLimit: 900 },
  // Component tests need the browser form of Svelte.
  ...(process.env.VITEST ? { resolve: { conditions: ['browser'] } } : {}),
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'jsdom',
  },
} as any);
