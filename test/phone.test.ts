import { describe, expect, it } from 'vitest';
import {
  isSameMobile,
  maskPhone,
  normalizeTzMobile,
  normalizeTzPhone,
  zContactPhone,
  zTzMobile,
} from '../src/lib/phone.js';

describe('Tanzanian phone numbers', () => {
  it.each([
    '+255712345678',
    '255712345678',
    '0712345678',
    '712345678',
    '0712 345 678',
    '+255 712-345-678',
    '(0712) 345.678',
    '00255712345678',
    '+255 0712 345 678',
    ' 0712345678 ',
  ])('%j becomes +255712345678', (raw) => {
    expect(normalizeTzMobile(raw)).toBe('+255712345678');
  });

  it('accepts 06x mobiles', () => {
    expect(normalizeTzMobile('0621 234 567')).toBe('+255621234567');
  });

  it.each([
    '',
    '12345',
    '07123456789', // too long
    '071234567', // too short
    '+254712345678', // Kenya
    '0812345678', // not a Tanzanian prefix
    '0712abc678',
    '+255+712345678',
  ])('refuses %j', (raw) => {
    expect(normalizeTzMobile(raw)).toBeNull();
  });

  it('landlines are Tanzanian numbers but not mobiles', () => {
    expect(normalizeTzPhone('022 212 3456')).toBe('+255222123456');
    expect(normalizeTzMobile('022 212 3456')).toBeNull();
  });

  it('masks numbers for logs', () => {
    expect(maskPhone('+255712345678')).toBe('+255 7** *** 678');
    expect(maskPhone('+254712345678')).toBe('+254 *** 678');
    expect(maskPhone('123')).toBe('***');
  });

  it('zod: customer phones are Tanzanian mobiles; contacts may be any number', () => {
    expect(zTzMobile.parse('0712 345 678')).toBe('+255712345678');
    expect(zTzMobile.safeParse('+254712345678').success).toBe(false);
    expect(zContactPhone.parse('022 212 3456')).toBe('+255222123456');
    expect(zContactPhone.parse('+254 712 345 678')).toBe('+254712345678');
    expect(zContactPhone.safeParse('12345').success).toBe(false);
  });
});

describe('isSameMobile', () => {
  it('matches the stored number in any common form, and nothing else', () => {
    for (const raw of ['0712345678', '+255712345678', '255 712 345 678'])
      expect(isSameMobile('+255712345678', raw)).toBe(true);
    for (const raw of ['0712345679', '', 'abc', null, 712345678])
      expect(isSameMobile('+255712345678', raw)).toBe(false);
  });
});
