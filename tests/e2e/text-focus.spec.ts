import { expect, test } from '@playwright/test';
import { docText, sample } from './fixtures';

for (const mode of ['editing', 'viewing']) test(`the first stop of the Tab key leads into the text (${mode})`, async ({ page }) => {
  await sample(page);
  await page.evaluate(mode => { (window as unknown as { fpDocs: { mode: string } }).fpDocs.mode = mode; }, mode);
  const text = page.locator('.fp-editor'), link = page.getByRole('link', { name: 'Go to the text' }), address = page.url();
  // An existing document does not take the focus.
  await expect(text).not.toBeFocused();
  await expect(text).toHaveAttribute('contenteditable', String(mode === 'editing'));
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  await expect(link).toHaveCSS('clip-path', 'none');
  await page.keyboard.press('Enter');
  await expect(text).toBeFocused();
  expect(page.url()).toBe(address);
  const before = await docText(page);
  await page.keyboard.type('Start ');
  expect(await docText(page)).toBe((mode === 'editing' ? 'Start ' : '') + before);
  if (mode === 'editing') await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  await expect(text).not.toBeFocused();
});
