import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decodePage, Preferences } from '../../src/preferences';

const prefix = 'org.fuzzypeanut.documents.';
const page = prefix + 'page-setup';
const letter = 'letter portrait 72 72 72 72 #ffffff';
const defaults = { showOutline: false, showRuler: true, theme: 'system' };

function server(values: Record<string, unknown> = {}, inherited: Record<string, unknown> = {}, offline = false) {
  const writes: Record<string, unknown>[] = [];
  let revision = 0;
  const request = async (path: string, options?: RequestInit) => {
    if (offline) throw new Error('offline');
    if (path === '/settings/effective') {
      return { values: { ...inherited, ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, source: 'personal' }])) } };
    }
    if (options?.body) {
      const update = JSON.parse(String(options.body));
      expect(update.revision).toBe(revision++);
      writes.push(update.values);
      Object.assign(values, update.values);
    }
    return { revision, values: { ...values } };
  };
  const host = { ownerDocument: { createElement: () => ({ setAttribute() {}, remove() {} }) }, prepend() {} };
  const preferences = new Preferences(request as never, 'example', 'one', host as never);
  return { preferences, writes };
}

describe('hosted preferences', () => {
  beforeEach(() => {
    const items = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    });
  });

  it('stores a changed preference without storing the defaults', async () => {
    const { preferences, writes } = server();
    await preferences.load();
    await preferences.save({ ...defaults, showOutline: true }, defaults);
    expect(writes).toEqual([{ [prefix + 'show-outline']: true }]);
  });

  it('saves the last of two quick changes', async () => {
    const { preferences, writes } = server();
    await preferences.load();
    void preferences.save({ ...defaults, showOutline: true }, defaults);
    await preferences.save({ ...defaults }, defaults);
    expect(writes).toEqual([{ [prefix + 'show-outline']: true }, { [prefix + 'show-outline']: false }]);
  });

  it('stores an explicit page default that equals the inherited one', async () => {
    const { preferences, writes } = server({}, { [page]: { value: letter, source: 'organization', locked: false } });
    await preferences.load();
    await preferences.save({ pageSetup: letter });
    await preferences.save({ pageSetup: letter });
    expect(writes).toEqual([{ [page]: { value: letter, locked: false } }]);
  });

  it('does not send a locked page default, and keeps the browser value until it can be saved', async () => {
    localStorage.setItem('fp-default-page', JSON.stringify(decodePage(letter)));
    const { preferences, writes } = server({}, { [page]: { value: letter, source: 'server', locked: true } });
    await preferences.load();
    await preferences.save({ pageSetup: 'a4 portrait 72 72 72 72 #ffffff' });
    expect(preferences.locked('pageSetup')).toBe('server');
    expect(writes).toEqual([]);
    expect(localStorage.getItem('fp-default-page')).not.toBeNull();
  });

  it('migrates every browser preference once', async () => {
    localStorage.setItem('fp-docs-prefs', JSON.stringify({ theme: 'dark', zoom: 1.5, showRuler: false }));
    localStorage.setItem('fp.documents.library', 'grid');
    localStorage.setItem('fp-default-page', JSON.stringify(decodePage(letter)));
    const { preferences, writes } = server({ [prefix + 'theme']: 'light' });
    await preferences.load();
    expect(writes).toEqual([{ [prefix + 'zoom']: '1.5', [prefix + 'show-ruler']: false,
      [prefix + 'library-layout']: 'grid', [page]: { value: letter, locked: false } }]);
    expect(preferences.read('theme', 'system')).toBe('light');
    for (const key of ['fp-docs-prefs', 'fp.documents.library', 'fp-default-page']) expect(localStorage.getItem(key)).toBeNull();
  });

  it('uses and keeps a browser choice while the server cannot be reached', async () => {
    localStorage.setItem('fp-docs-prefs', JSON.stringify({ theme: 'dark', zoom: 1 }));
    const { preferences } = server({}, {}, true);
    await preferences.load();
    expect(preferences.read('theme', 'system')).toBe('dark');
    expect(localStorage.getItem('fp-docs-prefs')).not.toBeNull();
  });
});
