import { expect, test } from '@playwright/test';
import { blank } from './fixtures';

test('the size list never takes the focus back from the text', async ({ page }) => {
  // Slow timers must not matter.
  await page.addInitScript(() => {
    const later = window.setTimeout.bind(window);
    (window as any).setTimeout = (run: () => void, ms = 0, ...rest: unknown[]) => later(run, ms > 100 ? ms + 1500 : ms, ...rest);
  });
  const errors = await blank(page);
  const sizes = page.getByRole('listbox', { name: 'Font sizes' });
  await page.locator('.size-input').focus();
  await expect(sizes).toBeVisible();
  await page.locator('.fp-editor').focus();
  await expect(sizes).toHaveCount(0, { timeout: 500 });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')).not.toMatch(/font size/i);
  expect(errors).toEqual([]);
});

for (const [name, label] of [['Text colour', 'color'], ['Insert table', 'table']])
  test(`Escape returns to ${name} after a click on an empty part of its popover`, async ({ page }) => {
    await blank(page);
    const button = page.getByRole('button', { name, exact: true });
    await button.click();
    const popover = page.getByRole('dialog', { name: label, exact: true });
    await popover.click({ position: { x: 2, y: 2 } });
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);
    await expect(button).toBeFocused();
  });

test('a size is chosen with the keyboard and with the mouse', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('word');
  await page.keyboard.press('ControlOrMeta+a');
  const field = page.locator('.size-input');
  const sizes = page.getByRole('listbox', { name: 'Font sizes' });
  await field.focus();
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(400);
  await page.keyboard.press('End');
  const last = await sizes.getByRole('option').last().textContent();
  await page.keyboard.press('Enter');
  await expect(field).toHaveValue(last!);
  await expect(page.locator('.fp-editor')).toBeFocused();
  await field.click();
  await sizes.getByRole('option', { name: '18', exact: true }).click();
  await expect(field).toHaveValue('18');
  await expect(sizes).toHaveCount(0);
  await expect(page.locator('.fp-editor')).toBeFocused();
  await field.focus();
  await page.keyboard.press('Tab');
  await expect(sizes).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Increase font size' })).toBeFocused();
});
