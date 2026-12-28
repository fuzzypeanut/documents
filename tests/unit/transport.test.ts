import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { request } from '../../../sdk-typescript/src/transport';
import { createCollabConnector } from '../../src/engine/collab';
import { untilAvailable } from '../../src/integration/native/availability';
import { NativeCollaboration } from '../../src/integration/native/collaboration';
import { NativeDocumentRepository } from '../../src/integration/native/documents';
import { timedRequest } from '../../src/integration/native/request';
import { createStoredDocument } from '../../src/model/document';
import { schema } from '../../src/model/schema';

// The editor on the platform's own transport. Only `fetch` is simulated.
const base = '/api/v1/plugins/org.fuzzypeanut.documents';
const send = timedRequest((path, options) => request(base + path, options));
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
const page = () => new Response('<!doctype html><title>Please wait</title>', { headers: { 'Content-Type': 'text/html' } });

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('waits while a proxy answers for the service as a document opens', async () => {
  const stored = { ...createStoredDocument('Report'), id: 'file', role: 'owner', revision: 1 };
  const answers = [page, page, () => json(stored)];
  vi.stubGlobal('fetch', vi.fn(async () => answers.shift()!()));
  const documents = new NativeDocumentRepository(send);
  const opened = untilAvailable(() => documents.load('file'), () => true);
  await vi.advanceTimersByTimeAsync(4000);
  expect((await opened)!.title).toBe('Report');
});

/** An editor with one unsent edit, on a service that never confirms it. */
function unconfirmed(version: unknown, accepted: boolean) {
  const pushes: number[] = [];
  const pulls: number[] = [];
  const start = Date.now();
  vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
    if (init.method !== 'POST') { pulls.push(Date.now() - start); return json({ steps: [], clientIDs: [], version, role: 'owner', presence: [] }); }
    pushes.push(Date.now() - start);
    return json({ accepted });
  });
  const failed = vi.fn();
  const connector = createCollabConnector(new NativeCollaboration(send), 'file', 0, 'a', { updated() {}, failed });
  const view = {
    state: EditorState.create({ schema, plugins: [connector.plugin, connector.presencePlugin] }), hasFocus: () => false,
    dispatch(tr: any) { view.state = view.state.apply(tr); },
  };
  view.dispatch(view.state.tr.insertText('Edit', 1));
  connector.start(view as unknown as EditorView);
  return { pushes, pulls, failed, connector };
}

for (const accepted of [true, false]) {
  for (const version of [null, 0, 'one']) {
    it(`repeats an unconfirmed edit less and less often and then stops (version ${version}, accepted ${accepted})`, async () => {
      const { pushes, pulls, failed, connector } = unconfirmed(version, accepted);
      await vi.advanceTimersByTimeAsync(3000);
      expect(pushes.length).toBeLessThanOrEqual(3);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(failed.mock.calls).toEqual([[expect.objectContaining({ status: 409 }), true]]);
      const [sent, asked] = [pushes.length, pulls.length];
      expect(sent).toBeLessThanOrEqual(8);
      await vi.advanceTimersByTimeAsync(120_000);
      expect([pushes.length, pulls.length, connector.pending()]).toEqual([sent, asked, true]);
      connector.stop();
    });
  }
}
