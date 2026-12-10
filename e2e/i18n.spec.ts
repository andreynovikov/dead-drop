/**
 * Languages (M11): the page picks one from the browser's language list, lays Arabic out right to
 * left as the mirror of English, keeps codes and keys left to right, isolates names in sentences,
 * and fits a phone in every language. Screenshots of each language, light and dark, for review.
 */
import type { Browser, Locator, Page } from '@playwright/test';
import { ar } from '../web/src/ui/i18n/ar.ts';
import { en, type Messages } from '../web/src/ui/i18n/en.ts';
import { es } from '../web/src/ui/i18n/es.ts';
import { ru } from '../web/src/ui/i18n/ru.ts';
import { zhHans } from '../web/src/ui/i18n/zh-Hans.ts';
import { uploadKey } from './env.ts';
import { expect, type PageWatch, test } from './fixtures.ts';
import {
  bytes,
  chooseFiles,
  fileList,
  isolated,
  openDrop,
  readDownload,
  sha256,
  uploadFromNode,
  uploadItems,
} from './helpers.ts';

interface Language {
  readonly tag: string;
  readonly lang: string;
  readonly messages: Messages;
  /** The drop's code as someone with this language's keyboard might type it. */
  readonly typed: (code: string) => string;
}

const asTyped = (code: string): string => code;
/** A Chinese input method in full-width mode. */
const fullWidth = (code: string): string =>
  [...code].map((ch) => String.fromCodePoint((ch.codePointAt(0) ?? 0) + 0xfee0)).join('');
const arabicIndic = (code: string): string =>
  code.replace(/[0-9]/g, (d) => String.fromCodePoint(0x0660 + Number(d)));
/** Latin capitals of the code that Cyrillic has look-alikes for, in Cyrillic. */
const CYRILLIC: Readonly<Record<string, string>> = {
  A: 'А',
  B: 'В',
  C: 'С',
  E: 'Е',
  H: 'Н',
  K: 'К',
  M: 'М',
  P: 'Р',
  T: 'Т',
  X: 'Х',
};
const cyrillic = (code: string): string => code.replace(/[A-Z]/g, (ch) => CYRILLIC[ch] ?? ch);

const LANGUAGES: readonly Language[] = [
  { tag: 'en-US', lang: 'en', messages: en, typed: asTyped },
  { tag: 'es-ES', lang: 'es', messages: es, typed: (code) => code.toLowerCase() },
  { tag: 'zh-CN', lang: 'zh-Hans', messages: zhHans, typed: fullWidth },
  { tag: 'ar-EG', lang: 'ar', messages: ar, typed: arabicIndic },
  { tag: 'ru-RU', lang: 'ru', messages: ru, typed: cyrillic },
];

const LONG_NAME = `${'Квартальный отчёт отдела продаж и маркетинга '.repeat(3)}final.pdf`;
const ARABIC_NAME = 'تقرير الربع الثالث.pdf';
const LATIN_NAME = 'quarterly-report.pdf';
const MIXED_NAME = 'تقرير Q3 report.txt';

/** A page in a context of its own, with the browser set to `locale`. */
async function pageIn(browser: Browser, pageWatch: PageWatch, locale: string): Promise<Page> {
  const context = await browser.newContext({ locale });
  const page = await context.newPage();
  pageWatch.watch(page);
  return page;
}

const ARABIC_DECIMAL_SEPARATOR = String.fromCodePoint(0x66b);
const ARABIC_GROUP_SEPARATOR = String.fromCodePoint(0x66c);

/**
 * Text as `toHaveText` compares it (whitespace collapsed), with Latin digits. A browser writes
 * numbers in the digits its own locale data gives the language: Playwright's WebKit on Linux uses
 * the system's ICU, and Ubuntu 24.04's (ICU 74, the CI runner) still gives `ar` Arabic-Indic digits
 * ("٣ ملفات · ٦٫٢ كيلوبايت"), where Node, Chromium, Firefox and newer systems give Latin ones. The
 * page is right either way (the plan: "in whatever digits it uses for the language").
 */
function withLatinDigits(text: string): string {
  return text
    .replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (digit) => String((digit.codePointAt(0) ?? 0) & 0xf))
    .replaceAll(ARABIC_DECIMAL_SEPARATOR, '.')
    .replaceAll(ARABIC_GROUP_SEPARATOR, ',')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Waits until `el` reads `expected`, in whichever digits the browser writes numbers. */
async function expectReading(el: Locator, expected: string): Promise<void> {
  await expect
    .poll(async () => withLatinDigits((await el.textContent()) ?? ''))
    .toBe(withLatinDigits(expected));
}

/** How far the page scrolls sideways: 0 when nothing sticks out. */
async function sidewaysOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

/** The password field by its label, in any language. */
const passwordField = (page: Page, m: Messages): Locator =>
  page.getByLabel(m.passwordLabel, { exact: true });

const fileRowIn = (page: Page, name: string): Locator =>
  fileList(page)
    .locator('.file-row')
    .filter({ has: page.locator('.file-name').getByText(name, { exact: true }) });

/** Distance from `el`'s start edge to `box`'s start edge: the left in English, the right in Arabic. */
async function fromStart(el: Locator, box: Locator, rtl: boolean): Promise<number> {
  const [a, b] = await Promise.all([el.boundingBox(), box.boundingBox()]);
  if (!a || !b) throw new Error('not laid out');
  return rtl ? b.x + b.width - (a.x + a.width) : a.x - b.x;
}

/** Distance from `el`'s end edge to `box`'s end edge. */
async function fromEnd(el: Locator, box: Locator, rtl: boolean): Promise<number> {
  return fromStart(el, box, !rtl);
}

test.describe('the page picks its language from the browser', () => {
  const cases: [string, string, Messages][] = [
    ['es-ES', 'es', es],
    ['es-MX', 'es', es],
    ['zh-CN', 'zh-Hans', zhHans],
    ['ar-EG', 'ar', ar],
    ['ru-RU', 'ru', ru],
    ['zh-TW', 'en', en], // Traditional characters: we have none
    ['fr-FR', 'en', en], // no French: English
  ];
  for (const [tag, lang, messages] of cases) {
    test(`${tag} → ${lang}`, async ({ browser, pageWatch }) => {
      const page = await pageIn(browser, pageWatch, tag);
      await page.goto('./');
      await expect(page.getByRole('heading', { name: messages.unlockTitle })).toBeVisible();
      await expect(page.getByRole('button', { name: messages.openDrop })).toBeVisible();
      const html = page.locator('html');
      await expect(html).toHaveAttribute('lang', lang);
      await expect(html).toHaveAttribute('dir', lang === 'ar' ? 'rtl' : 'ltr');
      await pageWatch.closeContext(page.context());
    });
  }
});

test('an Arabic drop, end to end, laid out as the mirror of English', async ({
  page,
  browser,
  pageWatch,
}) => {
  test.setTimeout(120_000);
  const arabic = await pageIn(browser, pageWatch, 'ar-EG');
  await arabic.goto('./');
  await expect(arabic.locator('html')).toHaveAttribute('dir', 'rtl');

  // ── A new code reads left to right in its field ──
  await arabic.getByRole('button', { name: ar.generate }).click();
  const field = passwordField(arabic, ar);
  const code = await field.inputValue();
  expect(code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
  expect(await field.evaluate((el) => getComputedStyle(el).direction)).toBe('ltr');
  await arabic.getByRole('button', { name: ar.openDrop }).click();
  await expect(arabic.getByRole('heading', { name: ar.dropTitle })).toBeVisible({
    timeout: 30_000,
  });

  // ── Upload names in Arabic, in Latin and in both ──
  const key = arabic.getByLabel(ar.keyLabel, { exact: true });
  await expect(key).toHaveAttribute('dir', 'ltr');
  await key.fill(uploadKey());
  await key.blur();
  await expect(arabic.getByText(/^تم قبول المفتاح/)).toBeVisible();
  await arabic.getByLabel(ar.burnLabel).uncheck();
  const files = [ARABIC_NAME, LATIN_NAME, MIXED_NAME].map((name, i) => ({
    name,
    mimeType: 'application/octet-stream',
    buffer: bytes(2000 + i * 100, 40 + i),
  }));
  await chooseFiles(arabic, files);
  for (const item of await uploadItems(arabic).all()) {
    await expect(item).toHaveAttribute('data-state', 'done', { timeout: 60_000 });
  }
  for (const file of files) await expect(fileRowIn(arabic, file.name)).toBeVisible();
  await expectReading(arabic.locator('[data-usage]'), ar.dropUsage(3, 6300, 50));

  // ── The same drop in English, for the mirror ──
  await openDrop(page, code);
  for (const file of files) await expect(fileRowIn(page, file.name)).toBeVisible();

  // The header: the logo and the title sit at the start, so on the right in Arabic.
  for (const part of ['.header img', '.header .title']) {
    const [english, mirrored] = await Promise.all([
      fromStart(page.locator(part), page.locator('#app'), false),
      fromStart(arabic.locator(part), arabic.locator('#app'), true),
    ]);
    expect(Math.abs(english - mirrored), part).toBeLessThanOrEqual(1);
  }
  const [logo, title] = await Promise.all([
    arabic.locator('.header img').boundingBox(),
    arabic.locator('.header .title').boundingBox(),
  ]);
  expect(logo && title && logo.x > title.x).toBe(true);

  // A file row: its icon at the start, its actions at the end.
  for (const name of [LATIN_NAME, ARABIC_NAME]) {
    const [rowEn, rowAr] = [fileRowIn(page, name), fileRowIn(arabic, name)];
    const icon = await Promise.all([
      fromStart(rowEn.locator('.file-icon'), rowEn, false),
      fromStart(rowAr.locator('.file-icon'), rowAr, true),
    ]);
    expect(Math.abs(icon[0] - icon[1]), `${name}: icon`).toBeLessThanOrEqual(1);
    const actions = await Promise.all([
      fromEnd(rowEn.locator('.file-actions'), rowEn, false),
      fromEnd(rowAr.locator('.file-actions'), rowAr, true),
    ]);
    expect(Math.abs(actions[0] - actions[1]), `${name}: actions`).toBeLessThanOrEqual(1);
  }

  // Each name keeps its own direction, whatever the page's: Latin on the Arabic page, Arabic on
  // the English one.
  const direction = (p: Page, name: string): Promise<string> =>
    fileRowIn(p, name)
      .locator('.file-name')
      .evaluate((el) => getComputedStyle(el).direction);
  expect(await direction(arabic, LATIN_NAME)).toBe('ltr');
  expect(await direction(page, ARABIC_NAME)).toBe('rtl');

  // ── Download one: the same bytes ──
  const saved = arabic.waitForEvent('download', { timeout: 60_000 });
  await fileRowIn(arabic, ARABIC_NAME)
    .getByRole('button', { name: ar.downloadFile(ARABIC_NAME) })
    .click();
  const got = await readDownload(await saved);
  expect(sha256(got.bytes)).toBe(sha256(files[0]?.buffer ?? Buffer.alloc(0)));
  await expect(fileRowIn(arabic, ARABIC_NAME).getByText(ar.downloaded)).toBeVisible();

  // ── Delete one: the dialog and the toast isolate its name ──
  await fileRowIn(arabic, MIXED_NAME)
    .getByRole('button', { name: ar.deleteFile(MIXED_NAME) })
    .click();
  const dialog = arabic.getByRole('dialog', { name: `حذف «${isolated(MIXED_NAME)}»؟` });
  await expect(dialog).toBeVisible();
  await pageWatch.screenshot(arabic, 'ar-delete');
  await dialog.getByRole('button', { name: ar.deleteConfirm, exact: true }).click();
  await expect(arabic.getByText(`تم حذف «${isolated(MIXED_NAME)}»`)).toBeVisible();
  await expect(fileRowIn(arabic, MIXED_NAME)).toHaveCount(0);

  // ── Lock both: the toast sits at the end corner, so bottom left in Arabic ──
  await arabic.getByRole('button', { name: ar.lock }).click();
  await expect(arabic.getByRole('heading', { name: ar.unlockTitle })).toBeVisible();
  await page.getByRole('button', { name: en.lock }).click();
  await expect(page.getByRole('heading', { name: en.unlockTitle })).toBeVisible();
  const toastEn = page.locator('.toaster').getByText(en.locked);
  const toastAr = arabic.locator('.toaster').getByText(ar.locked);
  await expect(toastEn).toBeVisible();
  await expect(toastAr).toBeVisible();
  const [boxEn, boxAr, width] = await Promise.all([
    page.locator('.toaster').boundingBox(),
    arabic.locator('.toaster').boundingBox(),
    arabic.evaluate(() => document.documentElement.clientWidth),
  ]);
  if (!boxEn || !boxAr) throw new Error('no toaster');
  const widthEn = await page.evaluate(() => document.documentElement.clientWidth);
  expect(Math.abs(widthEn - (boxEn.x + boxEn.width) - boxAr.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(boxEn.width - boxAr.width)).toBeLessThanOrEqual(1);
  expect(boxAr.x + boxAr.width).toBeLessThanOrEqual(width);
  await pageWatch.screenshot(arabic, 'ar-locked');
  await pageWatch.closeContext(arabic.context());
});

for (const language of LANGUAGES) {
  test(`${language.lang}: fits the screen, light and dark (screenshots for review)`, async ({
    browser,
    pageWatch,
  }) => {
    test.setTimeout(90_000);
    const m = language.messages;
    const password = await uploadFromNode(
      [
        { name: LONG_NAME, buffer: bytes(5000, 50) },
        { name: ARABIC_NAME, buffer: bytes(300, 51) },
        { name: LATIN_NAME, buffer: bytes(70_000, 52) },
      ],
      { burn: false },
    );
    const page = await pageIn(browser, pageWatch, language.tag);
    await page.goto('./');
    await expect(page.getByRole('heading', { name: m.unlockTitle })).toBeVisible();
    expect(await sidewaysOverflow(page), 'unlock view').toBeLessThanOrEqual(0);
    await pageWatch.screenshot(page, `${language.lang}-unlock`);

    // Typed on this language's keyboard, the code still opens its drop.
    await passwordField(page, m).fill(language.typed(password));
    await page.getByRole('button', { name: m.openDrop }).click();
    await expect(page.getByRole('heading', { name: m.dropTitle })).toBeVisible({
      timeout: 30_000,
    });
    await expect(fileRowIn(page, LONG_NAME)).toBeVisible();
    await expectReading(page.locator('[data-usage]'), m.dropUsage(3, 75_300, 50));
    expect(await sidewaysOverflow(page), 'drop view').toBeLessThanOrEqual(0);
    await pageWatch.screenshot(page, `${language.lang}-drop`);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(250); // the colour transitions
    await pageWatch.screenshot(page, `${language.lang}-drop-dark`);
    await page.emulateMedia({ colorScheme: 'light' });

    await fileRowIn(page, LONG_NAME)
      .getByRole('button', { name: m.deleteFile(LONG_NAME) })
      .click();
    const dialog = page.getByRole('dialog', { name: m.deleteTitle(LONG_NAME) });
    await expect(dialog).toBeVisible();
    expect(await sidewaysOverflow(page), 'delete dialog').toBeLessThanOrEqual(0);
    const [box, viewport] = [await dialog.boundingBox(), page.viewportSize()];
    expect(box && viewport && box.x >= 0 && box.x + box.width <= viewport.width).toBe(true);
    await pageWatch.screenshot(page, `${language.lang}-delete`);
    await dialog.getByRole('button', { name: m.cancel, exact: true }).click();
    await expect(dialog).toBeHidden();
    await pageWatch.closeContext(page.context());
  });
}
