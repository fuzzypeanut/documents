import { expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { createCollabConnector } from '../../src/engine/collab';
import { schema } from '../../src/model/schema';

it('ends a run after 16 rounds, keeps the edits pending and goes on at the next tick', async () => {
  let accept = false;
  let tick = () => {};
  const authority = {
    stepsSince: vi.fn(async (_id: string, version: number) => accept && version === 0 && pushed
      ? { steps: pushed.steps, clientIDs: pushed.steps.map(() => 'a'), version: pushed.steps.length } : { steps: [], clientIDs: [], version }),
    push: vi.fn(async (_id: string, _version: number, steps: unknown[]) => { if (accept) pushed = { steps }; return accept; }),
    subscribe: (_id: string, onSteps: () => void) => { tick = onSteps; return () => {}; },
  };
  let pushed: { steps: unknown[] } | undefined;
  const updated = vi.fn();
  const failed = vi.fn();
  const connector = createCollabConnector(authority as never, 'file', 0, 'a', { updated, failed });
  const view = {
    state: EditorState.create({ schema, plugins: [connector.plugin, connector.presencePlugin] }),
    dispatch(tr: any) { view.state = view.state.apply(tr); },
  };
  view.dispatch(view.state.tr.insertText('Edit', 1));
  connector.start(view as unknown as EditorView);
  // Another member is always faster, so the service accepts nothing.
  await expect(connector.sync()).resolves.toBe(false);
  expect(authority.stepsSince).toHaveBeenCalledTimes(16);
  expect(authority.push).toHaveBeenCalledTimes(16);
  expect(connector.pending()).toBe(true);
  expect(failed).not.toHaveBeenCalled();
  // Every update reports pending edits, so the editor never shows them as saved.
  expect(updated.mock.calls.map(([, pending]) => pending)).toEqual(Array(16).fill(true));
  accept = true;
  tick();
  await vi.waitFor(() => expect(connector.pending()).toBe(false));
  expect(authority.push).toHaveBeenCalledTimes(17);
  expect(updated.mock.lastCall![1]).toBe(false);
  expect(failed).not.toHaveBeenCalled();
  connector.stop();
});
