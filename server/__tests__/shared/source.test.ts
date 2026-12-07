import { describe, expect, test } from 'vitest';
import { isUnspecifiedAddress } from '../../../shared/source';

describe('isUnspecifiedAddress', () => {
  test.each([
    '0.0.0.0',
    '0.0.0.0/0',
    '0.0.0.0/32',
    '::',
    '::/0',
    '::/128',
    '0:0:0:0:0:0:0:0',
    '0000:0000:0000:0000:0000:0000:0000:0000',
    '0:0::0',
    '::0',
    '0::',
    ' 0:0:0:0:0:0:0:0/128 ',
    '::0.0.0.0',
    '::ffff:0.0.0.0',
    '0:0:0:0:0:FFFF:0.0.0.0',
  ])('recognizes %s', (value) => {
    expect(isUnspecifiedAddress(value)).toBe(true);
  });

  test.each([
    '',
    '1.2.3.4',
    '0.0.0.1',
    '0.0.0.0/8',
    '::1',
    '::/64',
    '0:0:0:0:0:0:0:1',
    '0:0:0:0:0:0:0',
    '0:0:0:0:0:0:0:0:0',
    '::0::',
    '::ffff:0.0.0.1',
    '::ffff:0:1',
    '2001:db8::',
    'firehol',
    'lists:firehol',
  ])('rejects %s', (value) => {
    expect(isUnspecifiedAddress(value)).toBe(false);
  });
});
