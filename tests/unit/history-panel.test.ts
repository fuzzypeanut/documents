import { afterEach, expect, it, vi } from 'vitest';
import { mount, unmount } from 'svelte';
import SidePanel from '../../src/ui/panels/SidePanel.svelte';

let component: object | undefined;
afterEach(async () => { if (component) await unmount(component); component = undefined; document.body.innerHTML = ''; });

const open = (paused: boolean) => {
  const list = vi.fn(async () => [{ id: 'one/1', docId: 'one', auto: true, author: { id: 'ana', name: 'You' }, createdAt: 0 }]);
  const revisions = { paused, list, get: vi.fn(async () => null) };
  const app = { rightPanel: 'history', docId: 'one', comments: [], flushSave: async () => true, services: { revisions } };
  component = mount(SidePanel, { target: document.body, props: { app: app as never } });
  return revisions;
};

it('says in the version history when versions before large changes find no space', async () => {
  open(true);
  await vi.waitFor(() => expect(document.querySelector('[role="status"]')?.textContent).toMatch(/not always kept/));
});

it('says nothing otherwise, and loads the list again when a version has changed meanwhile', async () => {
  const revisions = open(false);
  await vi.waitFor(() => expect(document.querySelector('.rev-main')).toBeTruthy());
  expect(document.querySelector('[role="status"]')).toBeNull();
  document.querySelector<HTMLElement>('.rev-main')!.click();
  await vi.waitFor(() => expect(revisions.list).toHaveBeenCalledTimes(2));
});
