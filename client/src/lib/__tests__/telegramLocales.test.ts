import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const directory = join(process.cwd(), 'client/src/locales');
const locales = Object.fromEntries(readdirSync(directory).map((file) => [
  file.replace('.json', ''), JSON.parse(readFileSync(join(directory, file), 'utf8')) as Record<string, string>,
]));
const TELEGRAM = /telegram/i;
const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();

describe('Telegram locale coverage', () => {
  test.each(Object.entries(locales))('%s has every string with the same placeholders', (_language, locale) => {
    const keys = Object.keys(locales.en).filter((key) => TELEGRAM.test(key));
    expect(keys.length).toBeGreaterThan(100);
    expect(Object.keys(locale).filter((key) => TELEGRAM.test(key)).sort()).toEqual([...keys].sort());
    for (const key of keys) expect(placeholders(locale[key]), key).toEqual(placeholders(locales.en[key]));
  });
});
