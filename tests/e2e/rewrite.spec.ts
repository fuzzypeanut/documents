import { test, expect, type Page } from '@playwright/test';
import { MOD, blank, docText, menu } from './fixtures';

/** SHELL_CSP of components/gateway/src/browser.rs in the platform. */
const POLICY = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

let errors: string[] = [];
test.beforeEach(async ({ page }) => {
  await page.route('**/*', async (route) => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': POLICY } });
  });
  errors = await blank(page);
  await page.keyboard.type('Please be so kind as to come.');
});
test.afterEach(() => expect(errors).toEqual([]));

/** The window of the AI application answers when the test says so. */
const offer = (page: Page) => page.evaluate(async () => {
  const app = (window as any).fpDocs;
  const state = (window as any).ai = { asked: [] as string[], active: false, answer: (_: string | null) => {} };
  app.services.rewriter = { available: async () => true, rewrite: (text: string) => {
    state.asked.push(text);
    state.active = navigator.userActivation.isActive;
    return new Promise((resolve) => { state.answer = resolve; });
  } };
  await app.findRewriter();
});
const answer = (page: Page, text: string | null) => page.evaluate((text) => (window as any).ai.answer(text), text);
async function ask(page: Page) {
  await page.locator('.fp-editor').press(MOD + '+a');
  await page.getByRole('navigation', { name: 'Menu bar' }).getByRole('button', { name: 'Tools', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Rewrite with AI…' }).click();
  expect(await page.evaluate(() => [(window as any).ai.asked.at(-1), (window as any).ai.active])).toEqual(['Please be so kind as to come.', true]);
}

test('there is no command without an AI application', async ({ page }) => {
  await page.locator('.fp-editor').press(MOD + '+a');
  await page.getByRole('navigation', { name: 'Menu bar' }).getByRole('button', { name: 'Tools', exact: true }).dispatchEvent('mousedown');
  await expect(page.getByRole('menu')).toContainText('Word count');
  await expect(page.getByRole('menu')).not.toContainText('AI');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Alt+/');
  await page.getByRole('combobox', { name: 'Search the menus' }).fill('rewrite');
  await expect(page.getByText('No matching commands.')).toBeVisible();
});

test('the accepted text replaces the selection, and Undo restores it', async ({ page }) => {
  await offer(page);
  await ask(page);
  await answer(page, '<img src=x onerror=alert(1)> Please come.');
  await expect(page.locator('.fp-editor')).toContainText('<img src=x onerror=alert(1)> Please come.');
  await expect(page.locator('.fp-editor')).toBeFocused();
  await expect(page.locator('.fp-editor img[src=x]')).toHaveCount(0);
  await page.keyboard.press(MOD + '+z');
  expect(await docText(page)).toBe('Please be so kind as to come.');
});

test('the accepted text is a suggestion in suggesting mode', async ({ page }) => {
  await offer(page);
  await menu(page, 'View', 'Mode', 'Suggesting');
  await ask(page);
  await answer(page, 'Please come.');
  await expect.poll(() => docText(page)).toBe('Please be so kind as to come.Please come.');
  await page.keyboard.press(MOD + '+z');
  expect(await docText(page)).toBe('Please be so kind as to come.');
});

test('a passage that somebody changed stays, and the new text can be copied', async ({ page }) => {
  await offer(page);
  await ask(page);
  await page.evaluate(() => { const { view } = (window as any).fpDocs.editor; view.dispatch(view.state.tr.insertText('very ', 14)); });
  const changed = await docText(page);
  // Another dialog that is open by then comes first.
  await page.evaluate(() => { (window as any).fpDocs.dialog = { kind: 'wordCount' }; });
  await answer(page, 'Please come.');
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await page.getByRole('dialog', { name: 'Word count' }).press('Escape');
  const dialog = page.getByRole('dialog', { name: 'The text was not replaced' });
  await expect(dialog).toContainText('Somebody changed the passage in the meantime.');
  await expect(dialog.getByRole('textbox', { name: 'New text' })).toHaveValue('Please come.');
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('no'); } } }); });
  await dialog.getByRole('button', { name: 'Copy' }).click();
  await expect(dialog.getByRole('alert')).toContainText('The browser blocked copying.');
  await expect(dialog.getByRole('textbox', { name: 'New text' })).toBeFocused();
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { (window as any).copied = text; } } }); });
  await dialog.getByRole('button', { name: 'Copy' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).copied)).toBe('Please come.');
  expect(await docText(page)).toBe(changed);
  // The member can go on writing.
  await expect(page.locator('.fp-editor')).toBeFocused();
  await page.keyboard.press(MOD + '+End');
  await page.keyboard.type('!');
  expect(await docText(page)).toBe(changed + '!');
});
