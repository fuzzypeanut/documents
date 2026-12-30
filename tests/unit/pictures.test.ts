import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import { AppState } from '../../src/state/app.svelte';
import { schema } from '../../src/model/schema';
import { doc, p, posOf } from './helpers';

const PNG = 'data:image/png;base64,' + btoa('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x0a\0\0\0\x0a');
/** The pictures that wait for the worker. */
let workers: { asked: { id: number }[]; ended: boolean; answer(): void }[] = [];
let app: AppState, mount: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ClipboardEvent', class extends Event { clipboardData = null; });
  workers = [];
  vi.stubGlobal('Worker', class {
    asked: { id: number }[] = [];
    ended = false;
    onmessage = (_event: unknown) => {};
    constructor() { workers.push(this); }
    postMessage(message: { id: number }) { this.asked.push(message); }
    terminate() { this.ended = true; }
    answer() { this.onmessage({ data: { id: this.asked.shift()!.id, picture: { src: PNG, width: 10, height: 10, across: 10 } } }); }
  });
  app = new AppState({ native: true, user: { id: 'ana', name: 'You' }, formats: [], documents: {}, revisions: {} } as never);
  document.body.append(mount = document.createElement('div'));
  app.attachEditor(mount, [], () => {});
  app.editor!.setDocument(doc(p('first text'), p('second text')));
});
afterEach(async () => {
  await vi.advanceTimersByTimeAsync(11_000);
  app.editor!.destroy();
  mount.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const photo = () => new File(['x'], 'photo.jpg', { type: 'image/jpeg' });
const text = () => app.editor!.state.doc.textBetween(0, app.editor!.state.doc.content.size, '|', '*');
const cursor = (at: string) => { const { view, state } = app.editor!; view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, posOf(state.doc, at)))); };
const type = (typed: string) => { const { view, state } = app.editor!; view.dispatch(state.tr.insertText(typed)); };
const paste = () => app.editor!.view.pasteHTML('<p>a<img src="data:image/jpeg;base64,QUJD">b</p>');
const said = () => app.toasts.map(toast => toast.text).join();
const settle = () => vi.advanceTimersByTimeAsync(0);
const ways = [
  ['inserted', (): unknown => app.insertImageFiles([photo()], null), '*'],
  ['dropped', (): unknown => app.insertImageFiles([photo()], posOf(app.editor!.state.doc, 'text')), '*'],
  ['pasted', paste, 'a*b'],
] as const;

it.each(ways)('puts a picture that was %s where the member wanted it, and leaves the cursor of a member who went on', async (way, start, put) => {
  cursor('text');
  start();
  await settle();
  cursor('first');
  type('NEW ');
  cursor('second');
  type('more ');
  workers[0].answer();
  await settle();
  expect([way, text()]).toEqual([way, 'NEW first ' + put + 'text|more second text']);
  type('and ');
  expect(text()).toBe('NEW first ' + put + 'text|more and second text');
  expect(said()).toBe('');
});

it.each(ways)('never puts a picture that was %s into another document', async (_way, start) => {
  cursor('text');
  start();
  await settle();
  app.editor!.setDocument(doc(p('another first text')));
  workers[0].answer();
  await settle();
  expect(text()).toBe('another first text');
  expect(said()).toContain('was not inserted');
});

it.each(ways)('does not put in a picture that was %s when the member may no longer edit', async (_way, start) => {
  cursor('text');
  start();
  await settle();
  app.role = 'viewer';
  workers[0].answer();
  await settle();
  expect(text()).toBe('first text|second text');
  expect(said()).toContain('was not inserted');
});

it('ends a worker that does not answer within a minute, and the next picture gets a new one', async () => {
  vi.stubGlobal('createImageBitmap', async () => { throw new Error('damaged'); });
  cursor('text');
  const first = app.insertImageFiles([photo()], null);
  await vi.advanceTimersByTimeAsync(59_000);
  expect([workers.length, workers[0].ended, said()]).toEqual([1, false, '']);
  await vi.advanceTimersByTimeAsync(1000);
  await first;
  // The page has tried it itself.
  expect(workers[0].ended).toBe(true);
  expect(said()).toContain('could not be read');
  void app.insertImageFiles([photo()], null);
  await settle();
  workers[1].answer();
  await settle();
  expect(text()).toBe('first *text|second text');
});
