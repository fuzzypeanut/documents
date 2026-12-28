// JSZip must be built from its sources (vite.jszip.ts): its ready-made bundle carries an older pako than the notices name.
import { readdirSync, readFileSync } from 'node:fs';

for (const directory of process.argv.slice(2)) {
  const code = readdirSync(directory, { recursive: true }).filter((name) => name.endsWith('.js')).map((name) => readFileSync(directory + '/' + name, 'utf8')).join('\n');
  if (!code.includes('Corrupted zip')) throw new Error(directory + ' does not contain JSZip, so this check says nothing');
  // Only the ready-made bundle asks for this package.
  if (code.includes('readable-stream')) throw new Error(directory + ' contains the ready-made JSZip bundle. Is the jszip() plugin missing in the Vite configuration?');
}
