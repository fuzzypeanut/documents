import { expect, it, vi } from 'vitest';
import { AppState } from '../../src/state/app.svelte';

it('ends a save when the editor is closed while it runs', async () => {
  const app = new AppState({} as never);
  const connector = { pending: () => true, stop: () => {}, sync: async () => { app.disconnectCollaboration(); return false; } };
  (app as unknown as { connector: unknown }).connector = connector;
  await expect(app.flushSave()).resolves.toBe(false);
});

it('keeps the draft when the connection ends while the name is saved', async () => {
  for (const status of [undefined, 412]) {
    const confirmed = vi.fn();
    const app = new AppState({ documents: { rename: async () => {
      // A stopped connection reports no pending edits, whatever it held.
      app.disconnectCollaboration();
      if (status) throw Object.assign(new Error('refused'), { status });
    } } } as never);
    Object.assign(app as object, {
      connector: { pending: () => false, stop: () => {}, sync: async () => true }, titlePending: true, journal: { confirmed },
    });
    await expect(app.flushSave()).resolves.toBe(false);
    expect([confirmed.mock.calls.length, app.toasts.length]).toEqual([0, 0]);
  }
});
