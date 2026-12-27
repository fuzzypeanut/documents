import { expect, it } from 'vitest';
import { AppState } from '../../src/state/app.svelte';

it('ends a save when the editor is closed while it runs', async () => {
  const app = new AppState({} as never);
  const connector = { pending: () => true, stop: () => {}, sync: async () => { app.disconnectCollaboration(); return false; } };
  (app as unknown as { connector: unknown }).connector = connector;
  await expect(app.flushSave()).resolves.toBe(false);
});
