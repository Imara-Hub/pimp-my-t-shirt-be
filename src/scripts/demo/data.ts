/** What the demo shop sells and who buys from it. Every name, number and place here is made up. */
import type { ColourFamily } from '../../shared/catalogue.js';
import type { DesignKey } from './images.js';

export type Size = 'S' | 'M' | 'L' | 'XL' | 'XXL' | 'XXXL';
export const ADULT_SIZES: Size[] = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'];
export const KIDS_SIZES: Size[] = ['S', 'M', 'L'];
export const OVERSIZED_SIZES: Size[] = ['M', 'L', 'XL', 'XXL', 'XXXL'];

export interface DemoColour {
  key: string;
  sw: string;
  en: string;
  family: ColourFamily;
  hex: string;
}

export const COLOURS: Record<string, DemoColour> = Object.fromEntries(
  (
    [
      ['black', 'Nyeusi', 'Black', 'BLACK', '#111111'],
      ['white', 'Nyeupe', 'White', 'WHITE', '#ffffff'],
      ['grey', 'Kijivu', 'Heather grey', 'GREY', '#9e9e9e'],
      ['charcoal', 'Kijivu kilichokolea', 'Charcoal', 'GREY', '#424242'],
      ['navy', 'Bluu iliyokolea', 'Navy', 'NAVY', '#1a2a5a'],
      ['royal', 'Bluu', 'Royal blue', 'BLUE', '#1f4fbf'],
      ['sky', 'Bluu ya anga', 'Sky blue', 'BLUE', '#64b5f6'],
      ['red', 'Nyekundu', 'Red', 'RED', '#c62828'],
      ['maroon', 'Rangi ya divai', 'Maroon', 'MAROON', '#6d1b2b'],
      ['green', 'Kijani', 'Green', 'GREEN', '#2e7d32'],
      ['olive', 'Kijani cha mzeituni', 'Olive', 'GREEN', '#6b7a2a'],
      ['yellow', 'Njano', 'Yellow', 'YELLOW', '#f9c80e'],
      ['mustard', 'Haradali', 'Mustard', 'YELLOW', '#d4a017'],
      ['orange', 'Machungwa', 'Orange', 'ORANGE', '#ef6c00'],
      ['pink', 'Waridi', 'Pink', 'PINK', '#ec7fa9'],
      ['purple', 'Zambarau', 'Purple', 'PURPLE', '#5e35b1'],
      ['brown', 'Kahawia', 'Brown', 'BROWN', '#6d4c41'],
      ['beige', 'Krimu', 'Beige', 'BEIGE', '#efe3c8'],
    ] as const
  ).map(([key, sw, en, family, hex]) => [key, { key, sw, en, family, hex }]),
);

export type CategoryKey = 'PLAIN' | 'PRINTED' | 'OVERSIZED' | 'LONG' | 'KIDS' | 'HOLIDAY';

export interface DemoCategory {
  key: CategoryKey;
  sw: string;
  en: string;
  descriptionSw: string;
  descriptionEn: string;
  background: string;
  /** Holiday is switched off: its products stay drafts. */
  active: boolean;
}

export const CATEGORIES: DemoCategory[] = [
  {
    key: 'PLAIN',
    sw: 'Fulana za kawaida',
    en: 'Plain T-shirts',
    descriptionSw: 'Pamba laini kwa kila siku, rangi nyingi na saizi zote.',
    descriptionEn: 'Soft cotton for every day, in many colours and every size.',
    background: '#eef2f6',
    active: true,
  },
  {
    key: 'PRINTED',
    sw: 'Fulana zilizochapishwa',
    en: 'Printed T-shirts',
    descriptionSw: 'Michoro yetu ya DTF: Kilimanjaro, Bongo, Zanzibar na zaidi.',
    descriptionEn: 'Our DTF prints: Kilimanjaro, Bongo, Zanzibar and more.',
    background: '#fff4e0',
    active: true,
  },
  {
    key: 'OVERSIZED',
    sw: 'Fulana pana (oversized)',
    en: 'Oversized',
    descriptionSw: 'Mkato mpana wa mtindo wa mtaani.',
    descriptionEn: 'A relaxed street-style cut.',
    background: '#e8f5e9',
    active: true,
  },
  {
    key: 'LONG',
    sw: 'Mikono mirefu',
    en: 'Long sleeve',
    descriptionSw: 'Kwa jioni zenye baridi na safari.',
    descriptionEn: 'For cool evenings and travel.',
    background: '#ede7f6',
    active: true,
  },
  {
    key: 'KIDS',
    sw: 'Watoto',
    en: 'Kids',
    descriptionSw: 'Fulana za watoto, laini na imara.',
    descriptionEn: 'Soft, tough tees for kids.',
    background: '#fce4ec',
    active: true,
  },
  {
    key: 'HOLIDAY',
    sw: 'Msimu wa sikukuu',
    en: 'Holiday season',
    descriptionSw: 'Bado inaandaliwa.',
    descriptionEn: 'Still being prepared.',
    background: '#fff8e1',
    active: false,
  },
];

export interface DemoProduct {
  sw: string;
  en: string;
  category: CategoryKey;
  price: number;
  compareAtPrice?: number;
  cost: number;
  colours: string[];
  sizes: Size[];
  design?: DesignKey;
  long?: boolean;
  vNeck?: boolean;
  status?: 'DRAFT' | 'ARCHIVED';
  descriptionSw: string;
  descriptionEn: string;
}

const plain = (
  sw: string,
  en: string,
  price: number,
  colours: string[],
  extra: Partial<DemoProduct> = {},
): DemoProduct => ({
  sw,
  en,
  category: 'PLAIN',
  price,
  cost: Math.round((price * 0.42) / 500) * 500,
  colours,
  sizes: ADULT_SIZES,
  descriptionSw: `${sw}: pamba 100%, mshono imara, haipotezi umbo ikifuliwa.`,
  descriptionEn: `${en}: 100% cotton, strong seams, keeps its shape in the wash.`,
  ...extra,
});

const DESIGN_NAMES: Record<DesignKey, [string, string]> = {
  KILIMANJARO: ['Kilimanjaro', 'Kilimanjaro'],
  HAKUNA_MATATA: ['Hakuna Matata', 'Hakuna Matata'],
  BONGO: ['Bongo Flava', 'Bongo Flava'],
  DAR_255: ['Dar 255', 'Dar 255'],
  SERENGETI: ['Machweo Serengeti', 'Serengeti Sunset'],
  POLE_POLE: ['Pole Pole', 'Pole Pole'],
  ZANZIBAR: ['Mawimbi ya Zanzibar', 'Zanzibar Waves'],
  KITENGE: ['Kitenge', 'Kitenge Vibes'],
  SIMBA: ['Simba', 'Simba'],
  MAMA_AFRIKA: ['Mama Afrika', 'Mama Afrika'],
  TINGA_TINGA: ['Tinga Tinga', 'Tinga Tinga'],
  SWAHILI_COAST: ['Pwani ya Kiswahili', 'Swahili Coast'],
};

const printed = (
  design: DesignKey,
  price: number,
  colours: string[],
  extra: Partial<DemoProduct> = {},
): DemoProduct => {
  const [sw, en] = DESIGN_NAMES[design];
  return {
    sw: `Fulana ${sw}`,
    en: `${en} Tee`,
    category: 'PRINTED',
    price,
    cost: Math.round((price * 0.4) / 500) * 500,
    colours,
    sizes: ADULT_SIZES,
    design,
    descriptionSw: `Mchoro wa "${sw}" uliochapishwa kwa DTF: rangi zinadumu, hauvunjiki.`,
    descriptionEn: `The "${en}" design printed with DTF: colours that last, a print that does not crack.`,
    ...extra,
  };
};

export const PRODUCTS: DemoProduct[] = [
  // Plain basics: many colours, every size.
  plain('Fulana ya Kawaida', 'Classic Crew Tee', 15_000, [
    'black',
    'white',
    'grey',
    'navy',
    'red',
    'green',
    'yellow',
    'royal',
  ]),
  plain('Fulana Nzito', 'Heavyweight Tee', 22_000, [
    'black',
    'white',
    'charcoal',
    'olive',
    'beige',
  ]),
  plain('Fulana ya Kubana', 'Slim Fit Tee', 17_000, ['black', 'white', 'navy', 'maroon', 'sky']),
  plain('Fulana ya Msingi', 'Essential Tee', 14_000, ['white', 'black', 'grey', 'pink', 'orange'], {
    compareAtPrice: 18_000,
  }),
  plain('Fulana ya Pima', 'Premium Pima Tee', 28_000, ['white', 'black', 'navy', 'beige']),
  plain('Fulana yenye Mfuko', 'Pocket Tee', 19_000, ['olive', 'mustard', 'charcoal', 'white']),
  plain('Fulana ya V', 'V-Neck Tee', 17_000, ['white', 'black', 'grey', 'navy'], { vNeck: true }),
  plain('Fulana ya Michezo', 'Sport Dry Tee', 20_000, ['royal', 'red', 'black', 'green'], {
    compareAtPrice: 25_000,
  }),
  plain('Fulana ya Rangi Angavu', 'Bright Colour Tee', 15_500, [
    'yellow',
    'orange',
    'pink',
    'sky',
    'green',
  ]),
  plain('Fulana ya Kahawia', 'Earth Tone Tee', 18_000, ['brown', 'beige', 'olive', 'mustard']),
  plain('Fulana ya Shule', 'School Day Tee', 12_000, ['white', 'navy', 'maroon'], {
    compareAtPrice: 15_000,
  }),
  plain('Fulana ya Kazi', 'Workwear Tee', 16_000, ['charcoal', 'navy', 'orange']),
  // Printed designs (some designs come in two cuts).
  printed('KILIMANJARO', 32_000, ['black', 'navy', 'beige']),
  printed('HAKUNA_MATATA', 30_000, ['white', 'black', 'yellow']),
  printed('BONGO', 30_000, ['royal', 'black', 'red']),
  printed('DAR_255', 28_000, ['red', 'black', 'white'], { compareAtPrice: 35_000 }),
  printed('SERENGETI', 33_000, ['green', 'brown', 'black']),
  printed('POLE_POLE', 28_000, ['mustard', 'white', 'sky']),
  printed('ZANZIBAR', 32_000, ['brown', 'navy', 'sky']),
  printed('KITENGE', 35_000, ['grey', 'white', 'beige']),
  printed('SIMBA', 30_000, ['maroon', 'black', 'mustard']),
  printed('MAMA_AFRIKA', 34_000, ['olive', 'black', 'maroon']),
  printed('TINGA_TINGA', 33_000, ['orange', 'purple', 'royal']),
  printed('SWAHILI_COAST', 31_000, ['purple', 'navy', 'white']),
  printed('KILIMANJARO', 26_000, ['white', 'grey'], {
    sw: 'Fulana Kilimanjaro Ndogo',
    en: 'Kilimanjaro Mini Print Tee',
    compareAtPrice: 30_000,
  }),
  printed('SIMBA', 27_000, ['yellow', 'white'], {
    sw: 'Fulana Simba Njano',
    en: 'Simba Gold Tee',
  }),
  printed('HAKUNA_MATATA', 29_000, ['pink', 'sky'], {
    sw: 'Fulana Hakuna Matata Rangi',
    en: 'Hakuna Matata Pastel Tee',
  }),
  printed('BONGO', 25_000, ['charcoal', 'olive'], {
    sw: 'Fulana Bongo Mtaa',
    en: 'Bongo Street Tee',
  }),
  // Oversized.
  plain('Fulana Pana', 'Oversized Plain Tee', 30_000, ['black', 'beige', 'charcoal', 'olive'], {
    category: 'OVERSIZED',
    sizes: OVERSIZED_SIZES,
  }),
  plain('Fulana Pana Nzito', 'Oversized Heavy Tee', 36_000, ['white', 'brown', 'navy'], {
    category: 'OVERSIZED',
    sizes: OVERSIZED_SIZES,
  }),
  printed('DAR_255', 38_000, ['black', 'charcoal'], {
    sw: 'Fulana Pana Dar 255',
    en: 'Oversized Dar 255 Tee',
    category: 'OVERSIZED',
    sizes: OVERSIZED_SIZES,
  }),
  printed('ZANZIBAR', 38_000, ['beige', 'sky'], {
    sw: 'Fulana Pana Zanzibar',
    en: 'Oversized Zanzibar Tee',
    category: 'OVERSIZED',
    sizes: OVERSIZED_SIZES,
  }),
  printed('KITENGE', 40_000, ['black', 'olive'], {
    sw: 'Fulana Pana Kitenge',
    en: 'Oversized Kitenge Tee',
    category: 'OVERSIZED',
    sizes: OVERSIZED_SIZES,
  }),
  printed('MAMA_AFRIKA', 39_000, ['brown', 'black'], {
    sw: 'Fulana Pana Mama Afrika',
    en: 'Oversized Mama Afrika Tee',
    category: 'OVERSIZED',
    sizes: OVERSIZED_SIZES,
  }),
  // Long sleeve.
  plain(
    'Fulana ya Mikono Mirefu',
    'Long Sleeve Tee',
    26_000,
    ['black', 'white', 'navy', 'maroon'],
    {
      category: 'LONG',
      long: true,
    },
  ),
  plain(
    'Fulana Nzito ya Mikono Mirefu',
    'Heavy Long Sleeve',
    32_000,
    ['charcoal', 'olive', 'beige'],
    {
      category: 'LONG',
      long: true,
    },
  ),
  printed('KILIMANJARO', 35_000, ['navy', 'black'], {
    sw: 'Kilimanjaro Mikono Mirefu',
    en: 'Kilimanjaro Long Sleeve',
    category: 'LONG',
    long: true,
  }),
  printed('SERENGETI', 35_000, ['olive', 'brown'], {
    sw: 'Serengeti Mikono Mirefu',
    en: 'Serengeti Long Sleeve',
    category: 'LONG',
    long: true,
  }),
  printed('SWAHILI_COAST', 34_000, ['white', 'sky'], {
    sw: 'Pwani Mikono Mirefu',
    en: 'Swahili Coast Long Sleeve',
    category: 'LONG',
    long: true,
  }),
  // Kids.
  plain(
    'Fulana ya Mtoto',
    'Kids Classic Tee',
    10_000,
    ['white', 'red', 'royal', 'yellow', 'pink'],
    {
      category: 'KIDS',
      sizes: KIDS_SIZES,
    },
  ),
  plain('Fulana ya Mtoto Rangi', 'Kids Bright Tee', 11_000, ['orange', 'green', 'sky', 'purple'], {
    category: 'KIDS',
    sizes: KIDS_SIZES,
  }),
  printed('SIMBA', 15_000, ['yellow', 'orange', 'sky'], {
    sw: 'Simba Mdogo',
    en: 'Little Simba Tee',
    category: 'KIDS',
    sizes: KIDS_SIZES,
  }),
  printed('TINGA_TINGA', 15_000, ['white', 'pink', 'green'], {
    sw: 'Tinga Tinga ya Mtoto',
    en: 'Kids Tinga Tinga Tee',
    category: 'KIDS',
    sizes: KIDS_SIZES,
  }),
  printed('HAKUNA_MATATA', 14_000, ['sky', 'white'], {
    sw: 'Hakuna Matata ya Mtoto',
    en: 'Kids Hakuna Matata Tee',
    category: 'KIDS',
    sizes: KIDS_SIZES,
  }),
  printed('POLE_POLE', 14_000, ['mustard', 'pink'], {
    sw: 'Pole Pole ya Mtoto',
    en: 'Kids Pole Pole Tee',
    category: 'KIDS',
    sizes: KIDS_SIZES,
  }),
  // Not on sale: drafts and archived (the dashboard shows them, the shop does not).
  printed('SIMBA', 36_000, ['red', 'white'], {
    sw: 'Fulana ya Krismasi',
    en: 'Holiday Simba Tee',
    category: 'HOLIDAY',
    status: 'DRAFT',
  }),
  plain('Fulana ya Mwaka Mpya', 'New Year Tee', 25_000, ['white', 'mustard'], {
    category: 'HOLIDAY',
    status: 'DRAFT',
  }),
  printed('BONGO', 29_000, ['white'], {
    sw: 'Bongo Toleo Jipya',
    en: 'Bongo Next Edition Tee',
    status: 'DRAFT',
  }),
  plain('Fulana ya Zamani', 'Old Basic Tee', 12_000, ['grey', 'white'], { status: 'ARCHIVED' }),
  printed('DAR_255', 25_000, ['grey'], {
    sw: 'Dar 255 Toleo la Kwanza',
    en: 'Dar 255 First Edition',
    status: 'ARCHIVED',
  }),
];

export interface DemoZone {
  sw: string;
  en: string;
  areasSw: string;
  areasEn: string;
  fee: number;
  min: number;
  max: number;
  payOnDelivery: boolean;
  active: boolean;
  areas: string[];
}

export const ZONES: DemoZone[] = [
  {
    sw: 'Dar - Kinondoni',
    en: 'Dar - Kinondoni',
    areasSw: 'Sinza, Mwenge, Mikocheni, Kijitonyama, Msasani',
    areasEn: 'Sinza, Mwenge, Mikocheni, Kijitonyama, Msasani',
    fee: 4_000,
    min: 1,
    max: 1,
    payOnDelivery: true,
    active: true,
    areas: ['Sinza', 'Mwenge', 'Mikocheni', 'Kijitonyama', 'Msasani', 'Mbezi Beach'],
  },
  {
    sw: 'Dar - Ilala',
    en: 'Dar - Ilala',
    areasSw: 'Kariakoo, Upanga, Buguruni, Tabata',
    areasEn: 'Kariakoo, Upanga, Buguruni, Tabata',
    fee: 3_500,
    min: 1,
    max: 1,
    payOnDelivery: true,
    active: true,
    areas: ['Kariakoo', 'Upanga', 'Buguruni', 'Tabata', 'Kisutu'],
  },
  {
    sw: 'Dar - Ubungo',
    en: 'Dar - Ubungo',
    areasSw: 'Ubungo, Kimara, Mbezi, Goba',
    areasEn: 'Ubungo, Kimara, Mbezi, Goba',
    fee: 5_000,
    min: 1,
    max: 2,
    payOnDelivery: true,
    active: true,
    areas: ['Ubungo', 'Kimara', 'Mbezi Luis', 'Goba', 'Makuburi'],
  },
  {
    sw: 'Dar - Temeke na Kigamboni',
    en: 'Dar - Temeke and Kigamboni',
    areasSw: 'Mbagala, Kurasini, Chang\u2019ombe, Kigamboni',
    areasEn: 'Mbagala, Kurasini, Chang\u2019ombe, Kigamboni',
    fee: 6_000,
    min: 1,
    max: 2,
    payOnDelivery: true,
    active: true,
    areas: ['Mbagala', 'Kurasini', 'Chang\u2019ombe', 'Kigamboni', 'Temeke'],
  },
  {
    sw: 'Arusha na Moshi',
    en: 'Arusha and Moshi',
    areasSw: 'Kwa basi, kuchukua stendi',
    areasEn: 'By bus, collected at the bus station',
    fee: 10_000,
    min: 2,
    max: 3,
    payOnDelivery: false,
    active: true,
    areas: ['Arusha mjini', 'Njiro', 'Moshi mjini', 'Sakina'],
  },
  {
    sw: 'Mwanza',
    en: 'Mwanza',
    areasSw: 'Kwa basi, kuchukua stendi',
    areasEn: 'By bus, collected at the bus station',
    fee: 12_000,
    min: 2,
    max: 4,
    payOnDelivery: false,
    active: true,
    areas: ['Ilemela', 'Nyamagana', 'Kirumba'],
  },
  {
    sw: 'Dodoma',
    en: 'Dodoma',
    areasSw: 'Kwa basi, kuchukua stendi',
    areasEn: 'By bus, collected at the bus station',
    fee: 9_000,
    min: 1,
    max: 2,
    payOnDelivery: false,
    active: true,
    areas: ['Area D', 'Makole', 'Kisasa'],
  },
  {
    sw: 'Zanzibar',
    en: 'Zanzibar',
    areasSw: 'Kwa boti, Stone Town na karibu',
    areasEn: 'By ferry, Stone Town and nearby',
    fee: 12_000,
    min: 2,
    max: 3,
    payOnDelivery: false,
    active: true,
    areas: ['Stone Town', 'Mwanakwerekwe', 'Amani'],
  },
  {
    sw: 'Mbeya',
    en: 'Mbeya',
    areasSw: 'Imesimamishwa kwa sasa',
    areasEn: 'Paused for now',
    fee: 13_000,
    min: 3,
    max: 4,
    payOnDelivery: false,
    active: false,
    areas: ['Mbeya mjini'],
  },
];

export const FIRST_NAMES = [
  'Asha',
  'Baraka',
  'Neema',
  'Juma',
  'Rehema',
  'Hamisi',
  'Zawadi',
  'Daudi',
  'Faraji',
  'Upendo',
  'Salma',
  'Emmanuel',
  'Mwanaidi',
  'Joseph',
  'Grace',
  'Athumani',
  'Halima',
  'Peter',
  'Amina',
  'John',
  'Fatuma',
  'Godfrey',
  'Mariam',
  'Ibrahim',
  'Rose',
  'Khamis',
  'Saida',
  'Michael',
  'Witness',
  'Said',
  'Esther',
  'Abdallah',
  'Agnes',
  'Yusuph',
  'Happiness',
  'Hassan',
  'Lucy',
  'Omari',
  'Doreen',
  'Kelvin',
  'Mwajuma',
  'Frank',
  'Pendo',
  'Shabani',
  'Glory',
  'Rashidi',
  'Imani',
  'Elia',
  'Tumaini',
  'Selemani',
];

export const LAST_NAMES = [
  'Mwakyusa',
  'Juma',
  'Mushi',
  'Kimaro',
  'Massawe',
  'Mrema',
  'Shayo',
  'Lyimo',
  'Mollel',
  'Laizer',
  'Ngowi',
  'Swai',
  'Mfinanga',
  'Komba',
  'Mbwambo',
  'Kweka',
  'Minja',
  'Temba',
  'Urio',
  'Mapunda',
  'Nyerere',
  'Hassani',
  'Bakari',
  'Salim',
  'Mohamed',
  'Mwinyi',
  'Kassim',
  'Mussa',
  'Ally',
  'Athman',
  'Mwita',
  'Chacha',
  'Marwa',
  'Wambura',
  'Magesa',
  'Mabula',
  'Masanja',
  'Kulwa',
  'Shija',
  'Ndaki',
];

/** Mobile prefixes of the Tanzanian networks (the numbers after them are random). */
export const PHONE_PREFIXES = ['71', '74', '75', '76', '65', '67', '68', '69', '77', '78', '62'];

export const COURIERS = ['Boda Express', 'Dar Riders', 'Haraka Delivery', 'Bus Parcel'];

export interface DemoInfoPage {
  key: 'ABOUT' | 'DELIVERY' | 'RETURNS' | 'SIZE_GUIDE' | 'FAQ' | 'TERMS' | 'PRIVACY';
  title: [string, string];
  intro: [string, string];
  sections: { heading: [string, string] | null; body: [string, string] }[];
  image?: { title: string; background: string; colours: string[] };
}

export const INFO_PAGES: DemoInfoPage[] = [
  {
    key: 'ABOUT',
    title: ['Kuhusu sisi', 'About us'],
    intro: [
      'Pimp My T-shirt ni duka la fulana Dar es Salaam: fulana za kawaida na fulana tunazochapisha kwa DTF.',
      'Pimp My T-shirt is a t-shirt shop in Dar es Salaam: plain tees and tees we print with DTF.',
    ],
    sections: [
      {
        heading: ['Tunachofanya', 'What we do'],
        body: [
          'Tunauza fulana za pamba zenye ubora wa juu kwa rangi nyingi.\n\nPia tunachapisha michoro yako mwenyewe: tuma muundo, tunakupa bei, kisha tunachapisha.',
          'We sell quality cotton tees in many colours.\n\nWe also print your own designs: send a design, we give you a price, then we print.',
        ],
      },
      {
        heading: ['Live za TikTok', 'TikTok lives'],
        body: [
          'Kila wiki tunauza moja kwa moja TikTok kwa bei maalum. Fuata ukurasa wetu ili usikose.',
          'Every week we sell live on TikTok at special prices. Follow our page so you never miss one.',
        ],
      },
    ],
    image: {
      title: 'PIMP MY T-SHIRT',
      background: '#111111',
      colours: ['#ffc53d', '#ffffff', '#c62828', '#1f4fbf'],
    },
  },
  {
    key: 'DELIVERY',
    title: ['Usafirishaji', 'Delivery'],
    intro: [
      'Tunafikisha Dar es Salaam ndani ya siku 1-2 na mikoani kwa basi ndani ya siku 2-4.',
      'We deliver in Dar es Salaam within 1-2 days and upcountry by bus within 2-4 days.',
    ],
    sections: [
      {
        heading: ['Gharama', 'Cost'],
        body: [
          'Gharama inategemea eneo lako na inaonyeshwa kabla hujalipa. Oda kubwa husafirishwa bure.',
          'The cost depends on your area and is shown before you pay. Large orders ship free.',
        ],
      },
      {
        heading: ['Kuchukua dukani', 'Shop pickup'],
        body: [
          'Unaweza kuchukua oda yako dukani Kariakoo bila gharama yoyote.',
          'You can collect your order at our Kariakoo shop for free.',
        ],
      },
    ],
  },
  {
    key: 'RETURNS',
    title: ['Kurudisha bidhaa', 'Returns'],
    intro: [
      'Fulana isiyokufaa inaweza kurudishwa ndani ya siku 7 ikiwa haijavaliwa.',
      'A tee that does not fit can be returned within 7 days if it has not been worn.',
    ],
    sections: [
      {
        heading: null,
        body: [
          'Fulana zilizochapishwa kwa muundo wako mwenyewe hazirudishwi, isipokuwa kama kuna kasoro.',
          'Tees printed with your own design cannot be returned unless they are faulty.',
        ],
      },
    ],
  },
  {
    key: 'SIZE_GUIDE',
    title: ['Mwongozo wa saizi', 'Size guide'],
    intro: [
      'Pima kifua chako na ulinganishe na jedwali.',
      'Measure your chest and compare with the chart.',
    ],
    sections: [
      {
        heading: ['Kifua (sentimita)', 'Chest (cm)'],
        body: [
          'S: 86-91\nM: 96-101\nL: 106-111\nXL: 116-121\n2XL: 126-131\n3XL: 136-141',
          'S: 86-91\nM: 96-101\nL: 106-111\nXL: 116-121\n2XL: 126-131\n3XL: 136-141',
        ],
      },
      {
        heading: ['Fulana pana', 'Oversized'],
        body: [
          'Fulana pana zimekatwa kubwa kwa makusudi. Ukipenda ikae kawaida, chagua saizi moja chini.',
          'Oversized tees are cut big on purpose. For a regular fit, choose one size down.',
        ],
      },
    ],
    image: {
      title: 'S · M · L · XL · 2XL · 3XL',
      background: '#eef2f6',
      colours: ['#111111', '#1a2a5a', '#c62828', '#2e7d32'],
    },
  },
  {
    key: 'FAQ',
    title: ['Maswali', 'Questions'],
    intro: [
      'Majibu ya maswali tunayoulizwa mara nyingi.',
      'Answers to the questions we are asked most.',
    ],
    sections: [
      {
        heading: ['Ninaweza kulipa nikipokea?', 'Can I pay on delivery?'],
        body: [
          'Ndiyo, Dar es Salaam. Utathibitisha namba yako kwa ujumbe mfupi.',
          'Yes, in Dar es Salaam. You confirm your number with a text message.',
        ],
      },
      {
        heading: ['Mnachapisha michoro yangu?', 'Do you print my designs?'],
        body: [
          'Ndiyo. Tuma muundo wako, tutakupa bei na picha ya mfano kabla ya kuchapisha.',
          'Yes. Send your design and we give you a price and a preview before printing.',
        ],
      },
      {
        heading: ['Oda yangu iko wapi?', 'Where is my order?'],
        body: [
          'Fuatilia oda kwa namba ya oda na namba yako ya simu kwenye ukurasa wa "Fuatilia oda".',
          'Track it with your order code and phone number on the "Track order" page.',
        ],
      },
    ],
  },
  {
    key: 'TERMS',
    title: ['Masharti', 'Terms'],
    intro: ['Masharti ya kununua kwenye duka letu.', 'The terms of buying from our shop.'],
    sections: [
      {
        heading: ['Bei', 'Prices'],
        body: [
          'Bei zote ni kwa shilingi za Kitanzania na zinajumuisha kodi.',
          'All prices are in Tanzanian shillings and include tax.',
        ],
      },
    ],
  },
  {
    key: 'PRIVACY',
    title: ['Faragha', 'Privacy'],
    intro: [
      'Tunatumia jina na namba yako ya simu kushughulikia oda yako tu.',
      'We use your name and phone number only to handle your order.',
    ],
    sections: [
      {
        heading: null,
        body: [
          'Hatuuzi wala hatushirikishi taarifa zako na mtu mwingine.',
          'We never sell or share your details with anyone else.',
        ],
      },
    ],
  },
];
