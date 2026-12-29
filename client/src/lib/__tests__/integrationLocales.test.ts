import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const directory = join(process.cwd(), 'client/src/locales');
const locales = Object.fromEntries(readdirSync(directory).map((file) => [
  file.replace('.json', ''), JSON.parse(readFileSync(join(directory, file), 'utf8')) as Record<string, string>,
]));
const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();

describe.each([
  { name: 'Telegram', pattern: /telegram/i, minimum: 100 },
  { name: 'MQTT', pattern: /mqtt/i, minimum: 30 },
  { name: 'CrowdSec CTI', pattern: /\.cti\./, minimum: 25 },
])('$name locale coverage', ({ pattern, minimum }) => {
  test.each(Object.entries(locales))('%s has every string with the same placeholders', (_language, locale) => {
    const keys = Object.keys(locales.en).filter((key) => pattern.test(key));
    expect(keys.length).toBeGreaterThan(minimum);
    expect(Object.keys(locale).filter((key) => pattern.test(key)).sort()).toEqual([...keys].sort());
    for (const key of keys) expect(placeholders(locale[key]), key).toEqual(placeholders(locales.en[key]));
  });
});
