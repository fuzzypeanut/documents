import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import SizeField from '../../src/ui/controls/SizeField.svelte';

let component: object, field: HTMLInputElement, next: HTMLButtonElement;
const picked = vi.fn(), left = vi.fn(), above = vi.fn();
const list = () => document.querySelector('[role="listbox"]');
const option = (size: string) => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === size)!;
const press = async (key: string) => {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  await tick();
  await tick();
};
const focus = (element: HTMLElement) => { element.focus(); flushSync(); };

beforeEach(() => {
  document.body.innerHTML = '<div id="host"></div><button id="next">Next</button>';
  component = mount(SizeField, { target: document.getElementById('host')!, props: { value: 12, onpick: picked, onleave: left } });
  field = document.querySelector('input')!;
  next = document.querySelector('#next')!;
  next.addEventListener('keydown', above);
});
afterEach(async () => {
  await unmount(component);
  vi.clearAllMocks();
});

it('closes the list as soon as the focus leaves, and leaves the focus there', async () => {
  focus(field);
  expect(list()).toBeTruthy();
  focus(next);
  expect(list()).toBeNull();
  await press('Escape');
  expect(above).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(next);
});

it('reaches a size with the arrow keys while the list stays open', async () => {
  vi.useFakeTimers();
  try {
    focus(field);
    await press('ArrowDown');
    expect(document.activeElement).toBe(option('12'));
    vi.advanceTimersByTime(5000);
    flushSync();
    await press('ArrowDown');
    expect(document.activeElement).toBe(option('14'));
    (document.activeElement as HTMLElement).click();
    flushSync();
    expect(picked).toHaveBeenCalledExactlyOnceWith(14);
    expect(list()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('returns from the list to the field, and with a second Escape to the text', async () => {
  focus(field);
  await press('ArrowDown');
  await press('Escape');
  expect(list()).toBeNull();
  expect(document.activeElement).toBe(field);
  expect(left).not.toHaveBeenCalled();
  await press('Escape');
  expect(left).toHaveBeenCalledOnce();
});

it('gives the focus back to the field when nothing had it', async () => {
  focus(field);
  field.blur();
  expect(document.activeElement).toBe(document.body);
  await press('Escape');
  expect(list()).toBeNull();
  expect(document.activeElement).toBe(field);
});

it('goes back to the field above the first size', async () => {
  focus(field);
  await press('ArrowDown');
  await press('Home');
  await press('ArrowUp');
  expect(document.activeElement).toBe(field);
  expect(list()).toBeTruthy();
});

it('applies a typed size', async () => {
  focus(field);
  field.value = '17';
  field.dispatchEvent(new InputEvent('input', { bubbles: true }));
  await press('Enter');
  expect(picked).toHaveBeenCalledExactlyOnceWith(17);
});
