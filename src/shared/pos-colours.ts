import type { ColourFamily } from './catalogue.js';
import type { LocalizedText } from './localized.js';

/**
 * Swahili names of the POS's listed t-shirt colours, by colour key (the POS app picks from the same list).
 * A colour typed in the POS ("Other colour") keeps its name in both languages.
 */
const SWAHILI_COLOURS: Readonly<Record<string, string>> = {
  BLACK: 'Nyeusi',
  WHITE: 'Nyeupe',
  'OFF-WHITE': 'Nyeupe hafifu',
  CREAM: 'Krimu',
  BEIGE: 'Beji',
  KHAKI: 'Kaki',
  'LIGHT-GREY': 'Kijivu hafifu',
  GREY: 'Kijivu',
  'HEATHER-GREY': 'Kijivu mchanganyiko',
  CHARCOAL: 'Kijivu iliyokolea',
  'NAVY-BLUE': 'Bluu bahari',
  'ROYAL-BLUE': 'Bluu ya kifalme',
  BLUE: 'Bluu',
  'SKY-BLUE': 'Bluu ya anga',
  'LIGHT-BLUE': 'Bluu hafifu',
  TURQUOISE: 'Feruzi',
  TEAL: 'Kijani-bluu',
  GREEN: 'Kijani',
  'BOTTLE-GREEN': 'Kijani iliyokolea',
  OLIVE: 'Kijani mzeituni',
  MINT: 'Kijani hafifu',
  LIME: 'Kijani limau',
  YELLOW: 'Njano',
  MUSTARD: 'Haradali',
  GOLD: 'Dhahabu',
  ORANGE: 'Machungwa',
  RED: 'Nyekundu',
  MAROON: 'Nyekundu iliyokolea',
  PINK: 'Waridi',
  'HOT-PINK': 'Waridi iliyokolea',
  PURPLE: 'Zambarau',
  LAVENDER: 'Zambarau hafifu',
  BROWN: 'Kahawia',
};

const COLOUR_NAME_MAX = 40;

/** A POS colour's name online: the POS's in English, and in Swahili too unless it is a listed colour. */
export function posColourName(name: string, key: string): LocalizedText {
  const en = name.trim().slice(0, COLOUR_NAME_MAX) || key;
  return { en, sw: SWAHILI_COLOURS[key] ?? en };
}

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
  [/^(GREY|GRAY|SILVER|CHARCOAL|KIJIVU)$/, 'GREY'],
  [/^(BLUE|SKY|ROYAL|TURQUOISE|TEAL|BLUU)$/, 'BLUE'],
  [/^(RED|NYEKUNDU)$/, 'RED'],
  [/^(GREEN|OLIVE|MINT|LIME|KIJANI)$/, 'GREEN'],
  [/^(YELLOW|GOLD|MUSTARD|MANJANO|NJANO)$/, 'YELLOW'],
  [/^(ORANGE|MACHUNGWA)$/, 'ORANGE'],
  [/^(PINK|ROSE)$/, 'PINK'],
  [/^(PURPLE|VIOLET|LILAC|LAVENDER|ZAMBARAU)$/, 'PURPLE'],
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

/**
 * The colour group of a picked colour (#RRGGBB), by lightness, saturation and hue. Rough on purpose:
 * it only places the colour in the storefront's colour filter.
 */
export function familyFromHex(hex: string): ColourFamily {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (l < 0.12) return 'BLACK';
  if (l > 0.92 && s < 0.5) return 'WHITE';
  if (s < 0.15) return l > 0.85 ? 'WHITE' : 'GREY';
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h < 15 || h >= 345) return l < 0.3 ? 'MAROON' : 'RED';
  if (h < 40) {
    if (l > 0.7 && s < 0.6) return 'BEIGE';
    return l < 0.4 ? 'BROWN' : 'ORANGE';
  }
  if (h < 65) {
    if (l > 0.7 && s < 0.6) return 'BEIGE';
    return l < 0.35 ? 'BROWN' : 'YELLOW';
  }
  if (h < 170) return 'GREEN';
  if (h < 255) return l < 0.3 ? 'NAVY' : 'BLUE';
  if (h < 290) return 'PURPLE';
  if (h < 330) return l > 0.6 ? 'PINK' : 'PURPLE';
  return 'PINK';
}

/**
 * The colour group and swatch of a POS colour: a picked colour gives the swatch; the group comes from the
 * name when it says one ("Navy blue" is NAVY), else from the picked colour.
 */
export function posColourLook(
  key: string,
  hex: string | null,
): { family: ColourFamily; hex: string } {
  const guess = guessColour(key);
  if (!hex) return guess;
  const swatch = hex.toLowerCase();
  return { family: guess.family === 'MULTI' ? familyFromHex(swatch) : guess.family, hex: swatch };
}
