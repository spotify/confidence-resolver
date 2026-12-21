import { defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { config, parse } from 'dotenv';
import { existsSync, readFileSync } from 'fs';

export default defineConfig({
  // Compiles the Svelte binding and its test fixtures; the browser build is what mount() needs.
  plugins: [svelte()],
  resolve: { conditions: ['browser'] },
  define: {
    __TEST__: 'true',
    __ASSERT__: 'true',
  },
  test: {
    environment: 'node',
    globals: false,
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    silent: false,
    watch: false,
  },
});
