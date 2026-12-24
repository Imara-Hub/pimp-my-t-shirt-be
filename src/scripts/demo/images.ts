/**
 * Demo pictures drawn on the spot (no downloaded photos, so no licences to worry about): t-shirts
 * in any colour, front or back, plain or with a printed design, plus banners, category tiles, a
 * logo and page pictures. Every picture is a PNG made from an SVG with sharp.
 */
import sharp from 'sharp';

export type DesignKey =
  | 'KILIMANJARO'
  | 'HAKUNA_MATATA'
  | 'BONGO'
  | 'DAR_255'
  | 'SERENGETI'
  | 'POLE_POLE'
  | 'ZANZIBAR'
  | 'KITENGE'
  | 'SIMBA'
  | 'MAMA_AFRIKA'
  | 'TINGA_TINGA'
  | 'SWAHILI_COAST';

export const DESIGN_KEYS: readonly DesignKey[] = [
  'KILIMANJARO',
  'HAKUNA_MATATA',
  'BONGO',
  'DAR_255',
  'SERENGETI',
  'POLE_POLE',
  'ZANZIBAR',
  'KITENGE',
  'SIMBA',
  'MAMA_AFRIKA',
  'TINGA_TINGA',
  'SWAHILI_COAST',
];

const FONT = "Arial Black, 'Segoe UI Black', Arial, Helvetica, sans-serif";

/** Relative lightness 0-1 of a #rrggbb colour. */
export function lightness(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/** A darker (amount < 0) or lighter (amount > 0) version of a colour. */
function shade(hex: string, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  const f = (c: number) =>
    Math.round(amount < 0 ? c * (1 + amount) : c + (255 - c) * amount)
      .toString(16)
      .padStart(2, '0');
  return `#${f((n >> 16) & 255)}${f((n >> 8) & 255)}${f(n & 255)}`;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Centred heavy text, made smaller when it would be wider than `maxWidth` (the shirt's chest). */
const text = (
  x: number,
  y: number,
  size: number,
  fill: string,
  value: string,
  extra = '',
  maxWidth = 360,
): string => {
  const fitted = Math.min(size, Math.floor(maxWidth / (value.length * 0.78)));
  return `<text x="${x}" y="${y}" font-family="${FONT}" font-weight="900" font-size="${fitted}" fill="${fill}" text-anchor="middle" ${extra}>${esc(value)}</text>`;
};

/** The print, drawn in a 400 x 400 box centred on (500, 470): the chest of the shirt. */
function design(key: DesignKey, ink: string, accent: string): string {
  switch (key) {
    case 'KILIMANJARO':
      return `
        <circle cx="560" cy="380" r="70" fill="${accent}"/>
        <path d="M320 560 L450 380 L500 430 L560 350 L700 560 Z" fill="${ink}"/>
        <path d="M530 390 L560 350 L590 392 L572 382 L560 398 L548 380 Z" fill="${accent}" opacity="0.9"/>
        ${text(510, 630, 52, ink, 'KILIMANJARO')}
        ${text(510, 675, 26, accent, '5,895 M · TANZANIA')}`;
    case 'HAKUNA_MATATA':
      return `
        ${text(500, 420, 78, ink, 'HAKUNA')}
        ${text(500, 510, 78, accent, 'MATATA')}
        <path d="M380 560 H620" stroke="${ink}" stroke-width="8" stroke-linecap="round"/>
        ${text(500, 615, 28, ink, 'NO WORRIES')}`;
    case 'BONGO':
      return `
        <circle cx="500" cy="440" r="140" fill="none" stroke="${ink}" stroke-width="14"/>
        <path d="M385 470 q38 -40 76 0 t76 0 t76 0" fill="none" stroke="${accent}" stroke-width="14"/>
        <path d="M385 420 q38 -40 76 0 t76 0 t76 0" fill="none" stroke="${accent}" stroke-width="14" opacity="0.6"/>
        ${text(500, 650, 64, ink, 'BONGO FLAVA')}`;
    case 'DAR_255':
      return `
        ${text(500, 520, 190, ink, '255')}
        <rect x="330" y="550" width="340" height="56" fill="${accent}"/>
        ${text(500, 592, 36, ink === '#ffffff' ? '#111111' : '#ffffff', 'DAR ES SALAAM')}`;
    case 'SERENGETI':
      return `
        <circle cx="500" cy="450" r="150" fill="${accent}"/>
        <rect x="350" y="470" width="300" height="10" fill="${ink}" opacity="0.5"/>
        <rect x="350" y="500" width="300" height="10" fill="${ink}" opacity="0.5"/>
        <path d="M492 600 L500 470 L508 600 Z" fill="${ink}"/>
        <ellipse cx="500" cy="460" rx="120" ry="26" fill="${ink}"/>
        <rect x="330" y="596" width="340" height="12" fill="${ink}"/>
        ${text(500, 670, 48, ink, 'SERENGETI')}`;
    case 'POLE_POLE':
      return `
        ${text(500, 450, 96, ink, 'POLE')}
        ${text(500, 560, 96, ink, 'POLE')}
        ${text(500, 630, 30, accent, 'NDIO MWENDO')}`;
    case 'ZANZIBAR':
      return `
        ${[0, 1, 2, 3]
          .map(
            (i) =>
              `<path d="M330 ${470 + i * 34} q42 -30 85 0 t85 0 t85 0 t85 0" fill="none" stroke="${i % 2 ? ink : accent}" stroke-width="12"/>`,
          )
          .join('')}
        <circle cx="610" cy="370" r="44" fill="${accent}"/>
        ${text(500, 680, 66, ink, 'ZANZIBAR')}`;
    case 'KITENGE':
      return `
        <rect x="320" y="330" width="360" height="300" fill="${accent}"/>
        ${[0, 1, 2, 3, 4, 5]
          .map((r) =>
            [0, 1, 2, 3, 4, 5]
              .map(
                (c) =>
                  `<path d="M${350 + c * 60} ${355 + r * 50} l25 22 l-25 22 l-25 -22 Z" fill="${(r + c) % 2 ? ink : 'none'}" stroke="${ink}" stroke-width="4"/>`,
              )
              .join(''),
          )
          .join('')}
        ${text(500, 690, 44, ink, 'KITENGE VIBES')}`;
    case 'SIMBA':
      return `
        <path d="M400 360 L440 300 L470 345 L500 290 L530 345 L560 300 L600 360 Z" fill="${accent}"/>
        ${text(500, 520, 150, ink, 'SIMBA')}
        ${text(500, 590, 34, accent, 'MFALME WA MTAA')}`;
    case 'MAMA_AFRIKA':
      return `
        <circle cx="500" cy="430" r="135" fill="none" stroke="${accent}" stroke-width="18"/>
        <circle cx="500" cy="430" r="95" fill="${ink}"/>
        <circle cx="500" cy="430" r="45" fill="${accent}"/>
        ${text(500, 640, 58, ink, 'MAMA AFRIKA')}`;
    case 'TINGA_TINGA':
      return `
        <ellipse cx="500" cy="440" rx="150" ry="110" fill="${accent}"/>
        <circle cx="450" cy="420" r="26" fill="${ink}"/>
        <circle cx="560" cy="410" r="18" fill="${ink}"/>
        <path d="M400 500 q100 60 200 0" fill="none" stroke="${ink}" stroke-width="14"/>
        <path d="M350 350 l40 30 M650 350 l-40 30 M340 520 l45 -10 M660 520 l-45 -10" stroke="${ink}" stroke-width="10"/>
        ${text(500, 640, 52, ink, 'TINGA TINGA')}`;
    case 'SWAHILI_COAST':
      return `
        <path d="M360 560 L500 330 L500 560 Z" fill="${accent}"/>
        <path d="M510 560 L510 380 L620 560 Z" fill="${ink}"/>
        <path d="M340 575 H660 L620 615 H380 Z" fill="${ink}"/>
        ${text(500, 690, 44, ink, 'SWAHILI COAST')}`;
  }
}

/** The outline of a shirt (1000 x 1000). `long` adds long sleeves. */
function shirtPath(long: boolean): string {
  return long
    ? 'M330 130 L405 100 Q500 165 595 100 L670 130 L800 200 L905 700 L815 725 L720 380 L720 905 L280 905 L280 380 L185 725 L95 700 L200 200 Z'
    : 'M330 130 L405 100 Q500 165 595 100 L670 130 L885 245 L812 410 L720 368 L720 905 L280 905 L280 368 L188 410 L115 245 Z';
}

export interface ShirtOptions {
  hex: string;
  side?: 'front' | 'back';
  design?: DesignKey | null;
  long?: boolean;
  /** Draws a collar line like a polo or V-neck. */
  vNeck?: boolean;
  background?: string;
}

/** The SVG body of one shirt (no <svg> wrapper), drawn in a 1000 x 1000 box. */
export function shirtSvg(o: ShirtOptions): string {
  const light = lightness(o.hex) > 0.6;
  const edge = shade(o.hex, light ? -0.18 : 0.18);
  const ink = light ? '#151515' : '#ffffff';
  const accent = light ? '#d9480f' : '#ffc53d';
  const neck =
    o.side === 'back'
      ? '<path d="M405 100 Q500 128 595 100" fill="none" stroke="EDGE" stroke-width="14"/>'
      : o.vNeck
        ? '<path d="M405 100 L500 215 L595 100" fill="none" stroke="EDGE" stroke-width="18"/>'
        : '<path d="M405 100 Q500 175 595 100" fill="none" stroke="EDGE" stroke-width="18"/>';
  return `
    <defs>
      <linearGradient id="fold" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#ffffff" stop-opacity="${light ? 0 : 0.1}"/>
        <stop offset="0.55" stop-color="#000000" stop-opacity="0"/>
        <stop offset="1" stop-color="#000000" stop-opacity="${light ? 0.1 : 0.22}"/>
      </linearGradient>
    </defs>
    <ellipse cx="500" cy="935" rx="300" ry="26" fill="#000000" opacity="0.10"/>
    <path d="${shirtPath(Boolean(o.long))}" fill="${o.hex}" stroke="${edge}" stroke-width="6" stroke-linejoin="round"/>
    <path d="${shirtPath(Boolean(o.long))}" fill="url(#fold)"/>
    ${neck.replace('EDGE', edge)}
    <path d="M300 640 q30 120 10 250 M700 600 q-25 140 -5 290" fill="none" stroke="#000" stroke-opacity="0.06" stroke-width="10"/>
    ${o.design ? `<g opacity="0.96">${design(o.design, ink, accent)}</g>` : ''}`;
}

const wrap = (width: number, height: number, body: string, background: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${background}"/>${body}</svg>`;

const png = (svg: string) => sharp(Buffer.from(svg)).png({ compressionLevel: 6 }).toBuffer();

/** A product photo: one shirt on a light background, 1200 x 1200. */
export function shirtPhoto(o: ShirtOptions): Promise<Buffer> {
  const background = o.background ?? (lightness(o.hex) > 0.85 ? '#e9ecef' : '#f4f4f2');
  return png(wrap(1200, 1200, `<g transform="translate(100 100)">${shirtSvg(o)}</g>`, background));
}

/** A wide home banner (2400 x 900) or a phone banner (1080 x 1350) with shirts and a headline. */
export function bannerPhoto(o: {
  headline: string;
  sub: string;
  background: string;
  shirts: ShirtOptions[];
  phone?: boolean;
}): Promise<Buffer> {
  const light = lightness(o.background) > 0.6;
  const ink = light ? '#111111' : '#ffffff';
  if (o.phone) {
    const shirts = o.shirts
      .slice(0, 2)
      .map(
        (s, i) =>
          `<g transform="translate(${60 + i * 480} ${620 - i * 40}) scale(0.5)">${shirtSvg(s)}</g>`,
      )
      .join('');
    return png(
      wrap(
        1080,
        1350,
        `${text(540, 260, 96, ink, o.headline, '', 960)}${text(540, 350, 44, ink, o.sub, 'opacity="0.8"', 960)}${shirts}`,
        o.background,
      ),
    );
  }
  const shirts = o.shirts
    .slice(0, 3)
    .map(
      (s, i) =>
        `<g transform="translate(${1080 + i * 360} ${140 + (i % 2) * 70}) scale(0.58)">${shirtSvg(s)}</g>`,
    )
    .join('');
  return png(
    wrap(
      2400,
      900,
      `<text x="140" y="400" font-family="${FONT}" font-weight="900" font-size="120" fill="${ink}">${esc(o.headline)}</text>
       <text x="140" y="500" font-family="${FONT}" font-size="54" fill="${ink}" opacity="0.8">${esc(o.sub)}</text>
       ${shirts}`,
      o.background,
    ),
  );
}

/** A category tile (1200 x 800): a few shirts of the category. */
export function categoryPhoto(background: string, shirts: ShirtOptions[]): Promise<Buffer> {
  const body = shirts
    .slice(0, 3)
    .map(
      (s, i) =>
        `<g transform="translate(${60 + i * 360} ${120 + (i % 2) * 40}) scale(0.6)">${shirtSvg(s)}</g>`,
    )
    .join('');
  return png(wrap(1200, 800, body, background));
}

/** The shop logo (800 x 800). */
export function logoPhoto(): Promise<Buffer> {
  return png(
    wrap(
      800,
      800,
      `<circle cx="400" cy="400" r="360" fill="#111111"/>
       <g transform="translate(225 150) scale(0.35)">${shirtSvg({ hex: '#ffc53d' })}</g>
       ${text(400, 600, 64, '#ffffff', 'PIMP MY', '', 600)}
       ${text(400, 670, 64, '#ffc53d', 'T-SHIRT', '', 600)}`,
      '#ffffff',
    ),
  );
}

/** A picture for an info page (1600 x 900): a title and a row of shirts. */
export function pagePhoto(title: string, background: string, colours: string[]): Promise<Buffer> {
  const light = lightness(background) > 0.6;
  const shirts = colours
    .slice(0, 4)
    .map(
      (hex, i) =>
        `<g transform="translate(${130 + i * 340} 330) scale(0.5)">${shirtSvg({ hex })}</g>`,
    )
    .join('');
  return png(
    wrap(
      1600,
      900,
      `${text(800, 200, 96, light ? '#111111' : '#ffffff', title, '', 1400)}${shirts}`,
      background,
    ),
  );
}
