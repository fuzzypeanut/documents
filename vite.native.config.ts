import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { jszip } from './vite.jszip';
import { notices } from './notices.mjs';
import pkg from './package.json' with { type: 'json' };

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(pkg.version), __FP_NATIVE__: 'true' },
  plugins: [svelte(), jszip(), {
    name: 'documents-signed-styles',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const entry = bundle['main.js'];
      const assets = Object.values(bundle).filter(asset => asset.type === 'asset' && asset.fileName.endsWith('.css'));
      const css = assets[0];
      if (entry?.type !== 'chunk' || assets.length !== 1 || css.type !== 'asset') throw new Error('Expected a single Documents module and stylesheet.');
      entry.code += '\nconst documentsStyles = ' + JSON.stringify(String(css.source) +
        '\n:scope:not(.fp-documents-library-host) { height: calc(100dvh - 5rem); min-height: 25rem; color: var(--text, var(--fp-text)); font: inherit; }\n.fp-app { --fp-accent: var(--accent, #125b50); --fp-on-accent: var(--on-accent, #fff); --fp-border: var(--divider, #d5dfe5); }') + ';\n';
      delete bundle[css.fileName];
      // The worker for pictures is in the same signed module. It runs alone, without the code of the page.
      const worker = Object.values(bundle).find(asset => asset.type === 'asset' && /convert\.worker[^/]*\.js$/.test(asset.fileName));
      if (worker?.type !== 'asset' || /\b(?:import|export)\b/.test(String(worker.source)) || entry.code.includes(worker.fileName)) throw new Error('Expected the worker for pictures as one script');
      delete bundle[worker.fileName];
      const exported = /export\s*\{\s*([\w$]+)\s+as\s+mount\s*\};?/g;
      const found = [...entry.code.matchAll(exported)];
      if (found.length !== 1) throw new Error('Expected one mount export');
      entry.code = 'let mount;\nif (typeof document === "undefined") {\n' + worker.source + '\n} else {\n' +
        entry.code.replace(found[0][0], () => '') + '\nmount = ' + found[0][1] + ';\n}\nexport { mount };\n';
      if (Object.keys(bundle).length !== 1) throw new Error('Unexpected unsigned Documents asset');
    },
  }, notices()],
  build: {
    rollupOptions: { output: { inlineDynamicImports: true } },
    outDir: 'dist-native', target: 'es2022',
    lib: { entry: 'src/native.ts', formats: ['es'], fileName: () => 'main.js' },
  },
});
