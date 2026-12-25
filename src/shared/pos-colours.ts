import type { ColourFamily } from './catalogue.js';

/** The swatch shown for each colour group until staff set the exact one. */
const FAMILY_HEX: Record<ColourFamily, string> = {
  BLACK: '#111111',
  WHITE: '#ffffff',
  GREY: '#8c8c8c',
  NAVY: '#1f2a44',
  BLUE: '#2f6fd6',
  RED: '#c62828',
  MAROON: '#6d1a2a',
  GREEN: '#2e7d32',
  YELLOW: '#f5c518',
  ORANGE: '#ef6c00',
  PINK: '#e78aa8',
  PURPLE: '#6a3d9a',
  BROWN: '#6d4c41',
  BEIGE: '#d9c7a7',
  MULTI: '#9e9e9e',
};

/** Words in a POS colour key (e.g. NAVY-BLUE), first match wins, in English and Swahili. */
const WORDS: [RegExp, ColourFamily][] = [
  [/^(NAVY)$/, 'NAVY'],
  [/^(MAROON|BURGUNDY|WINE)$/, 'MAROON'],
  [/^(BLACK|NYEUSI)$/, 'BLACK'],
  [/^(WHITE|NYEUPE)$/, 'WHITE'],
  [/^(GREY|GRAY|SILVER|KIJIVU)$/, 'GREY'],
  [/^(BLUE|SKY|ROYAL|TURQUOISE|BLUU)$/, 'BLUE'],
  [/^(RED|NYEKUNDU)$/, 'RED'],
  [/^(GREEN|OLIVE|MINT|KIJANI)$/, 'GREEN'],
  [/^(YELLOW|GOLD|MANJANO)$/, 'YELLOW'],
  [/^(ORANGE|MACHUNGWA)$/, 'ORANGE'],
  [/^(PINK|ROSE)$/, 'PINK'],
  [/^(PURPLE|VIOLET|LILAC|ZAMBARAU)$/, 'PURPLE'],
  [/^(BROWN|CHOCOLATE|KAHAWIA)$/, 'BROWN'],
  [/^(BEIGE|CREAM|KHAKI|SAND|NUDE)$/, 'BEIGE'],
];

/**
 * A first guess of the colour group and swatch for a colour that comes from the POS, from its key.
 * "Navy blue" is NAVY (the more exact word wins); an unknown colour is MULTI. Staff can change both.
 */
export function guessColour(colourKey: string): { family: ColourFamily; hex: string } {
  const words = colourKey
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter(Boolean);
  for (const [pattern, family] of WORDS) {
    if (words.some((w) => pattern.test(w))) return { family, hex: FAMILY_HEX[family] };
  }
  return { family: 'MULTI', hex: FAMILY_HEX.MULTI };
}
