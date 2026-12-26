import { randomInt } from 'node:crypto';

/** No 0/O, 1/I/L: easy to read out over the phone and to type from an SMS. */
export const READABLE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** A random code from `alphabet`, drawn with crypto randomness. */
export function randomCode(length: number, alphabet = READABLE_ALPHABET): string {
  let code = '';
  for (let i = 0; i < length; i++) code += alphabet[randomInt(alphabet.length)];
  return code;
}

/** "K7M4Q2PX" -> "K7M4-Q2PX". */
export const formatGrouped = (code: string, group = 4): string =>
  code.match(new RegExp(`.{1,${group}}`, 'g'))?.join('-') ?? code;

/** What a buyer typed back to the stored form: case, spaces and dashes ignored. */
export const normalizeCode = (raw: string): string => raw.toUpperCase().replace(/[\s-]/g, '');

/** 1 -> "W-000001". */
export const formatSequence = (prefix: string, n: number, digits = 6): string =>
  `${prefix}-${String(n).padStart(digits, '0')}`;
