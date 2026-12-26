import { formatGrouped } from '../../lib/codes.js';
import type { BuyerTemplate, StaffTemplate } from '../../shared/notifications.js';

export type Language = 'sw' | 'en';

export interface Rendered {
  subject: string;
  text: string;
}

export interface BuyerData {
  shopName: string;
  customerName: string;
  publicCode: string;
  total: number;
  amount?: number;
  courierName?: string | null;
  trackingReference?: string | null;
  pickupAddress?: string | null;
  /** Custom quote: the day it expires (shop time zone). */
  quoteExpires?: string | null;
}

/** Whole TZS with thousands separators: 25,000 (never decimals; rule 1). */
export const tzs = (n: number): string => `TZS ${n.toLocaleString('en-US')}`;

const buyer: Record<BuyerTemplate, Record<Language, (d: BuyerData, code: string) => Rendered>> = {
  ORDER_CONFIRMED: {
    sw: (d, c) => ({
      subject: `Oda ${c} imethibitishwa`,
      text: `${d.shopName}: Habari ${d.customerName}, oda yako ${c} imethibitishwa. Jumla ${tzs(d.total)}, utalipa wakati wa kupokea.`,
    }),
    en: (d, c) => ({
      subject: `Order ${c} confirmed`,
      text: `${d.shopName}: Hi ${d.customerName}, your order ${c} is confirmed. Total ${tzs(d.total)}, paid on delivery.`,
    }),
  },
  PAYMENT_RECEIVED: {
    sw: (d, c) => ({
      subject: `Malipo ya oda ${c} yamepokelewa`,
      text: `${d.shopName}: Tumepokea ${tzs(d.amount ?? d.total)} kwa oda ${c}. Asante! Oda yako imethibitishwa.`,
    }),
    en: (d, c) => ({
      subject: `Payment received for order ${c}`,
      text: `${d.shopName}: We received ${tzs(d.amount ?? d.total)} for order ${c}. Thank you! Your order is confirmed.`,
    }),
  },
  SHIPPED: {
    sw: (d, c) => ({
      subject: `Oda ${c} imetumwa`,
      text: `${d.shopName}: Oda ${c} iko njiani${d.courierName ? ` na ${d.courierName}` : ''}${d.trackingReference ? ` (kumbukumbu ${d.trackingReference})` : ''}.`,
    }),
    en: (d, c) => ({
      subject: `Order ${c} shipped`,
      text: `${d.shopName}: Order ${c} is on its way${d.courierName ? ` with ${d.courierName}` : ''}${d.trackingReference ? ` (reference ${d.trackingReference})` : ''}.`,
    }),
  },
  READY_FOR_PICKUP: {
    sw: (d, c) => ({
      subject: `Oda ${c} iko tayari kuchukuliwa`,
      text: `${d.shopName}: Oda ${c} iko tayari dukani${d.pickupAddress ? `: ${d.pickupAddress}` : ''}. Leta namba ya oda.`,
    }),
    en: (d, c) => ({
      subject: `Order ${c} is ready for pickup`,
      text: `${d.shopName}: Order ${c} is ready at the shop${d.pickupAddress ? `: ${d.pickupAddress}` : ''}. Bring your order code.`,
    }),
  },
  CANCELLED: {
    sw: (d, c) => ({
      subject: `Oda ${c} imeghairiwa`,
      text: `${d.shopName}: Oda ${c} imeghairiwa. Kama ulilipa, tutakurudishia pesa.`,
    }),
    en: (d, c) => ({
      subject: `Order ${c} cancelled`,
      text: `${d.shopName}: Order ${c} has been cancelled. If you paid, we will refund you.`,
    }),
  },
  CUSTOM_QUOTED: {
    sw: (d, c) => ({
      subject: `Bei ya oda maalum ${c} iko tayari`,
      text: `${d.shopName}: Bei ya oda yako maalum ${c} ni ${tzs(d.total)}. Angalia picha ya mfano na ukubali kabla ya ${d.quoteExpires ?? ''}.`,
    }),
    en: (d, c) => ({
      subject: `Quote for custom order ${c} is ready`,
      text: `${d.shopName}: Your custom order ${c} costs ${tzs(d.total)}. Check the preview and approve it before ${d.quoteExpires ?? ''}.`,
    }),
  },
  REFUNDED: {
    sw: (d, c) => ({
      subject: `Pesa ya oda ${c} imerudishwa`,
      text: `${d.shopName}: Tumekurudishia ${tzs(d.amount ?? d.total)} kwa oda ${c}.`,
    }),
    en: (d, c) => ({
      subject: `Refund for order ${c}`,
      text: `${d.shopName}: We refunded ${tzs(d.amount ?? d.total)} for order ${c}.`,
    }),
  },
};

export function renderBuyer(
  template: BuyerTemplate,
  language: Language,
  data: BuyerData,
): Rendered {
  return buyer[template][language](data, formatGrouped(data.publicCode));
}

export interface StaffData {
  orderNumber?: string;
  total?: number;
  amount?: number;
  why?: string;
  sku?: string;
  available?: number;
}

/** Staff alerts are short and in both languages (staff have no language setting). */
const staff: Record<StaffTemplate, (d: StaffData) => { sw: Rendered; en: Rendered }> = {
  NEW_ORDER: (d) => ({
    sw: {
      subject: `Oda mpya ${d.orderNumber}`,
      text: `Oda mpya ${d.orderNumber}: ${tzs(d.total ?? 0)}.`,
    },
    en: {
      subject: `New order ${d.orderNumber}`,
      text: `New order ${d.orderNumber}: ${tzs(d.total ?? 0)}.`,
    },
  }),
  REFUND_DUE: (d) => ({
    sw: {
      subject: `Rudisha pesa: ${d.orderNumber}`,
      text: `Oda ${d.orderNumber}: ${tzs(d.amount ?? 0)} zinatakiwa kurudishwa (${d.why}).`,
    },
    en: {
      subject: `Refund due: ${d.orderNumber}`,
      text: `Order ${d.orderNumber}: ${tzs(d.amount ?? 0)} must be refunded (${d.why}).`,
    },
  }),
  CUSTOM_SUBMITTED: (d) => ({
    sw: {
      subject: `Oda maalum mpya ${d.orderNumber}`,
      text: `Oda maalum ${d.orderNumber} inasubiri bei.`,
    },
    en: {
      subject: `New custom order ${d.orderNumber}`,
      text: `Custom order ${d.orderNumber} is waiting for a quote.`,
    },
  }),
  LOW_STOCK: (d) => ({
    sw: { subject: `Stoku inaisha: ${d.sku}`, text: `${d.sku}: zimebaki ${d.available}.` },
    en: { subject: `Low stock: ${d.sku}`, text: `${d.sku}: ${d.available} left.` },
  }),
};

export function renderStaff(template: StaffTemplate, data: StaffData): Rendered {
  const { sw, en } = staff[template](data);
  return { subject: `${sw.subject} / ${en.subject}`, text: `${sw.text}\n\n${en.text}` };
}
