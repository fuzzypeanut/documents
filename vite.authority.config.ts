import { defineConfig } from 'vite';
import { notices } from './notices.mjs';

export default defineConfig({
  plugins: [notices()],
  build: {
    outDir: 'dist-authority',
    target: 'es2022',
    lib: { entry: 'src/step-authority.ts', name: 'DocumentsAuthority', formats: ['iife'], fileName: () => 'authority.js' },
  },
});
