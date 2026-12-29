import { describe, expect, test } from 'vitest';
import { hasKnownCoordinates, isUnspecifiedAddress } from '../../../shared/source';

describe('hasKnownCoordinates', () => {
  test.each([[52.52, 13.4], [0, 6.6], [51.5, 0], ['0', '6.6']])('accepts %j, %j', (latitude, longitude) => {
    expect(hasKnownCoordinates(latitude, longitude)).toBe(true);
  });

  test.each([[0, 0], ['0', '0.0'], [undefined, undefined], [52.52, undefined], [null, 13.4], ['', 13.4], [' ', 13.4], ['north', 13.4], [Number.NaN, 13.4]])(
    'rejects %j, %j',
    (latitude, longitude) => expect(hasKnownCoordinates(latitude, longitude)).toBe(false),
  );
});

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
