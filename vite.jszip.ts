import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const none = '\0jszip-node-only';

/**
 * Builds JSZip from its sources. Its ready-made browser bundle contains an older pako than package-lock.json names.
 * Node streams stay out, as in that bundle: a browser has none, and JSZip then does not offer them.
 */
export function jszip(): Plugin {
  return {
    name: 'jszip-from-source',
    enforce: 'pre',
    config: () => ({ resolve: { alias: [{ find: /^jszip$/, replacement: fileURLToPath(new URL('node_modules/jszip/lib/index.js', import.meta.url)) }] } }),
    resolveId(source, importer) {
      if (importer && /\/node_modules\/jszip\/lib\//.test(importer) && (source === 'readable-stream' || source === 'util')) return none;
    },
    load: (id) => (id === none ? 'module.exports = {};' : undefined),
  };
}
