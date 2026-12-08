/** Steps the specs share: opening drops, entering the key, uploading. */
import type { Locator, Page } from '@playwright/test';
import { expect } from './fixtures.ts';

export interface UploadPayload {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Buffer;
}

/** Deterministic pseudo-random bytes (so a failure can be reproduced). */
export function bytes(size: number, seed = 1): Buffer {
  const out = Buffer.alloc(size);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

export function passwordInput(page: Page): Locator {
  return page.getByLabel('Password', { exact: true });
}

/** Generates a code on the unlock view, opens the drop and returns the code. */
export async function openNewDrop(page: Page): Promise<string> {
  await page.goto('/');
  await page.getByRole('button', { name: 'Generate' }).click();
  const password = await passwordInput(page).inputValue();
  expect(password).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
  await page.getByRole('button', { name: 'Open drop' }).click();
  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
  return password;
}

/** Opens an existing drop by typing its password. */
export async function openDrop(page: Page, password: string): Promise<void> {
  await page.goto('/');
  await passwordInput(page).fill(password);
  await page.getByRole('button', { name: 'Open drop' }).click();
  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
}

export function keyInput(page: Page): Locator {
  return page.getByLabel('Upload key', { exact: true });
}

/** Types the upload key and waits for the server to accept it. */
export async function enterKey(page: Page, key: string): Promise<void> {
  await keyInput(page).fill(key);
  await keyInput(page).blur();
  await expect(page.getByText(/^Key accepted/)).toBeVisible();
}

export async function chooseFiles(page: Page, files: readonly UploadPayload[]): Promise<void> {
  await page.locator('input[type="file"]').setInputFiles([...files]);
}

export function fileList(page: Page): Locator {
  return page.locator('[data-section="files"] .file-list');
}

export function uploadItems(page: Page): Locator {
  return page.locator('.upload-item');
}
