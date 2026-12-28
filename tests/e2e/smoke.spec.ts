import { test, expect } from '@playwright/test';
import { blank, docText, sample } from './fixtures';

test('opens the sample report without errors and keeps the menus keyboard-accessible', async ({ page }) => {
  const errors = await sample(page);
  await expect(page.locator('.fp-editor table')).toHaveCount(1);
  await expect(page.locator('.fp-editor .fp-image img')).toHaveCount(2);
  await expect(page.locator('.fp-comments-col .card')).toHaveCount(1);
  // Second page shows the running header; the first page uses its own first-page footer.
  await expect(page.locator('.fp-page').nth(1).locator('.fp-hf').first()).toContainText('Quarterly Operations Review');
  await expect(page.locator('.fp-page').first().locator('.fp-hf').last()).toContainText('Internal');
  // Keyboard navigation through the menu bar.
  const fileBtn = page.getByRole('navigation', { name: 'Menu bar' }).getByRole('button', { name: 'File', exact: true });
  await fileBtn.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu', { name: 'File' })).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('menu', { name: 'Edit' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.fp-menu')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/sample-report.png' });
  expect(errors).toEqual([]);
});

test('the keyboard leaves the document text after Escape', async ({ page }) => {
  await blank(page);
  const text = page.locator('.fp-editor');
  await expect(text).toHaveAccessibleDescription(/Escape and then Tab/);
  await page.keyboard.type('One');
  await page.keyboard.press('Tab');
  await expect(text).toBeFocused();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  await expect(text).not.toBeFocused();
  await text.focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Shift+Tab');
  await expect(text).not.toBeFocused();
  // Without Escape directly before it, Tab edits the text again.
  await text.focus();
  await page.keyboard.press('Escape');
  await page.keyboard.type('x');
  await page.keyboard.press('Tab');
  await expect(text).toBeFocused();
  expect((await docText(page)).split('\t')).toHaveLength(3);
  await page.keyboard.press('Escape');
  await text.locator('p').first().click();
  await page.keyboard.press('Tab');
  await expect(text).toBeFocused();
});

test('the arrow keys move the ruler handles', async ({ page }) => {
  await blank(page);
  await page.keyboard.type('One');
  const handle = (name: string) => page.locator('.fp-ruler').getByRole('slider', { name, exact: true });
  for (const name of ['Left indent', 'Right indent', 'First line indent', 'Left margin', 'Right margin']) {
    const left = async () => (await handle(name).boundingBox())!.x;
    const before = await left();
    await handle(name).focus();
    const inward = name.startsWith('Right') ? 'ArrowLeft' : 'ArrowRight';
    await page.keyboard.press(inward);
    await page.keyboard.press(inward);
    await expect.poll(async () => Math.sign((await left()) - before)).toBe(name.startsWith('Right') ? -1 : 1);
    await expect(handle(name)).toBeFocused();
    const start = name.endsWith('margin') ? 1 : 0;
    await expect(handle(name)).toHaveAttribute('aria-valuenow', String(start + 0.25));
    await expect(handle(name)).toHaveAttribute('aria-valuetext', `${start + 0.25} inches`);
    expect(Number(await handle(name).getAttribute('aria-valuemax'))).toBeGreaterThan(start + 0.25);
  }
  await page.locator('.fp-editor').focus();
  await page.keyboard.type('Two');
  expect(await docText(page)).toContain('Two');
});

test('opens the Zoom toolbar menu from the keyboard', async ({ page }) => {
  await page.goto('/#new');
  await page.locator('.fp-editor').waitFor();
  const zoom = page.locator('button[title="Zoom"]');
  await zoom.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();
});
