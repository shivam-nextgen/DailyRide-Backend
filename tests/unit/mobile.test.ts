import { maskMobile, normalizeMobile } from '../../src/utils/mobile.js';

describe('normalizeMobile', () => {
  it.each([
    '9876543210',
    '09876543210',
    '919876543210',
    '+919876543210',
    '+91 98765 43210',
    '98765-43210',
    '(+91) 98765 43210',
    '  9876543210  ',
  ])('accepts %j as +919876543210', (input) => {
    expect(normalizeMobile(input)).toBe('+919876543210');
  });

  it.each([
    '',
    '12345',
    '5876543210', // Indian mobiles start with 6-9
    '98765432101', // too long
    '+449876543210', // plus sign means another country code
    '98765abc10',
    '9876543210; DROP TABLE',
    '+91+9876543210',
    '9'.repeat(40),
  ])('rejects %j', (input) => {
    expect(normalizeMobile(input)).toBeNull();
  });

  it('rejects non-strings without throwing', () => {
    expect(normalizeMobile(9876543210 as unknown as string)).toBeNull();
  });
});

describe('maskMobile', () => {
  it('keeps only the last four digits', () => {
    expect(maskMobile('+919876543210')).toBe('*********3210');
  });

  it('hides very short values completely', () => {
    expect(maskMobile('123')).toBe('****');
  });
});
