import type { ClientSession, Types } from 'mongoose';
import type { LocalizedText } from '../../shared/localized.js';
import { z } from 'zod';
import { logger } from '../../lib/logger.js';
import { type Connection, newestFirst } from '../../lib/pagination.js';
import { maskPhone } from '../../lib/phone.js';
import { parseInput } from '../../lib/validate.js';
import { emailAvailable, getEmail } from '../../providers/email/index.js';
import { getSms } from '../../providers/sms/index.js';
import {
  MAX_SEND_ATTEMPTS,
  NotificationChannel,
  NotificationStatus,
  RETRY_DELAYS_SECONDS,
  SEND_CLAIM_SECONDS,
  SHOP_TIME_ZONE,
  StaffTemplate,
  type BuyerTemplate,
  type NotificationTemplate,
} from '../../shared/notifications.js';
import { zPageArgs } from '../../shared/schemas.js';
import type { StaffRole } from '../../shared/roles.js';
import type { VariantRecord } from '../catalogue/model.js';
import type { OrderRecord } from '../orders/model.js';
import { getSettings } from '../settings/service.js';
import { StaffModel, type StaffRecord } from '../staff/model.js';
import { onAvailableDropped, thresholdOf, availableOf } from '../stock/service.js';
import { OutboxModel, type OutboxRecord } from './model.js';
import { renderBuyer, renderStaff, type BuyerData, type StaffData } from './templates.js';

// --- queueing (inside the caller's transaction) -------------------------------------------------

interface QueueItem {
  key: string;
  template: NotificationTemplate;
  channel: NotificationChannel;
  to: string;
  subject: string | null;
  text: string;
  entityType: string;
  entityId: string;
}

/**
 * Saves one message in the outbox, in the caller's transaction. The key is unique and the write is
 * an upsert that only inserts, so the same event is never queued twice (also when two transactions
 * try at once: one of them conflicts, is retried and finds the row).
 */
async function enqueue(item: QueueItem, session: ClientSession): Promise<void> {
  const now = new Date();
  await OutboxModel.updateOne(
    { key: item.key },
    {
      $setOnInsert: {
        ...item,
        status: NotificationStatus.PENDING,
        attempts: 0,
        nextAttemptAt: now,
        claimedUntil: null,
        lastError: null,
        sentAt: null,
        createdAt: now,
        updatedAt: now,
      },
    },
    { upsert: true, session, timestamps: false },
  );
}

/**
 * A message to the buyer about their order: an SMS, and an email too when they gave one. `event`
 * makes the key unique per event (e.g. the status-history position for a second SHIPPED).
 */
/** What a buyer message needs: an order, or a custom order (Feature 15). */
export interface BuyerSubject {
  _id: Types.ObjectId;
  language: 'sw' | 'en';
  customer: { name: string; phone: string; email: string | null };
  publicCode: string;
  total: number;
  delivery: { pickupAddress: LocalizedText | null };
}

export async function notifyBuyer(
  order: BuyerSubject,
  template: BuyerTemplate,
  event: string,
  session: ClientSession,
  extra: Partial<BuyerData> = {},
  entityType = 'order',
): Promise<void> {
  const settings = await getSettings(session);
  const language = order.language;
  const rendered = renderBuyer(template, language, {
    shopName: settings.name[language],
    customerName: order.customer.name,
    publicCode: order.publicCode,
    total: order.total,
    pickupAddress: order.delivery.pickupAddress?.[language] ?? null,
    ...extra,
  });
  const base = { template, entityType, entityId: order._id.toHexString() };
  const key = `${entityType}:${order._id.toHexString()}:${template}:${event}`;
  await enqueue(
    {
      ...base,
      key: `${key}:sms`,
      channel: 'SMS',
      to: order.customer.phone,
      subject: null,
      text: rendered.text,
    },
    session,
  );
  if (order.customer.email) {
    await enqueue(
      {
        ...base,
        key: `${key}:email`,
        channel: 'EMAIL',
        to: order.customer.email,
        subject: rendered.subject,
        text: rendered.text,
      },
      session,
    );
  }
}

const STAFF_ALERTS: Record<StaffTemplate, StaffRole[]> = {
  NEW_ORDER: ['OWNER', 'MANAGER', 'ORDER_STAFF'],
  CUSTOM_SUBMITTED: ['OWNER', 'MANAGER'],
  REFUND_DUE: ['OWNER', 'MANAGER'],
  LOW_STOCK: ['OWNER', 'MANAGER'],
};

/** An alert by email to every active staff member whose role gets it. */
export async function alertStaff(
  template: StaffTemplate,
  eventKey: string,
  entity: { type: string; id: string },
  data: StaffData,
  session: ClientSession,
): Promise<void> {
  const recipients = await StaffModel.find(
    { role: { $in: STAFF_ALERTS[template] }, status: 'ACTIVE' },
    { email: 1 },
    { session },
  ).lean<Pick<StaffRecord, '_id' | 'email'>[]>();
  const rendered = renderStaff(template, data);
  for (const staff of recipients) {
    await enqueue(
      {
        key: `${eventKey}:${template}:${staff._id.toHexString()}`,
        template,
        channel: 'EMAIL',
        to: staff.email,
        subject: rendered.subject,
        text: rendered.text,
        entityType: entity.type,
        entityId: entity.id,
      },
      session,
    );
  }
}

/** New confirmed order (pay on delivery confirmed, or paid online). */
export function alertNewOrder(order: OrderRecord, session: ClientSession): Promise<void> {
  return alertStaff(
    StaffTemplate.NEW_ORDER,
    `order:${order._id.toHexString()}`,
    { type: 'order', id: order._id.toHexString() },
    { orderNumber: order.number, total: order.total },
    session,
  );
}

/** Money that must go back. `event` tells refund reasons of one order apart. */
export function alertRefundDue(
  order: OrderRecord,
  amount: number,
  why: string,
  event: string,
  session: ClientSession,
): Promise<void> {
  return alertStaff(
    StaffTemplate.REFUND_DUE,
    `order:${order._id.toHexString()}:${event}`,
    { type: 'order', id: order._id.toHexString() },
    { orderNumber: order.number, amount, why },
    session,
  );
}

/** The day in the shop's time zone, e.g. 2026-12-23 (rule 18). */
const shopDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: SHOP_TIME_ZONE });

// Low stock: when what is available drops to the threshold or below (at most once a day per variant).
onAvailableDropped(async (variant: VariantRecord, availableBefore: number, session) => {
  const settings = await getSettings(session);
  const threshold = thresholdOf(variant, settings.lowStockThreshold);
  const available = availableOf(variant);
  if (!(availableBefore > threshold && available <= threshold)) return;
  await alertStaff(
    StaffTemplate.LOW_STOCK,
    `variant:${variant._id.toHexString()}:${shopDay(new Date())}`,
    { type: 'variant', id: variant._id.toHexString() },
    { sku: variant.sku, available },
    session,
  );
});

// --- sending (the job) ----------------------------------------------------------------------------

const masked = (m: Pick<OutboxRecord, 'channel' | 'to'>) =>
  m.channel === 'SMS' ? maskPhone(m.to) : m.to.replace(/^(.).*(@.*)$/, '$1***$2');

async function deliver(m: OutboxRecord): Promise<void> {
  if (m.channel === NotificationChannel.SMS) await getSms().send(m.to, m.text);
  else {
    await getEmail().send({
      id: m._id.toHexString(),
      to: m.to,
      subject: m.subject ?? '',
      text: m.text,
    });
  }
}

/**
 * Sends due messages. Each one is claimed with a conditional update first, so two servers never send
 * the same one; a crashed sender's claim runs out after SEND_CLAIM_SECONDS. A failure waits longer
 * each time (RETRY_DELAYS_SECONDS) and is given up after MAX_SEND_ATTEMPTS. Never throws for one
 * message: a failed SMS never breaks anything else.
 */
export async function sendDueNotifications(
  now = new Date(),
  batch = 50,
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  const emailOn = emailAvailable();
  for (let i = 0; i < batch; i++) {
    const m = await OutboxModel.findOneAndUpdate(
      {
        status: NotificationStatus.PENDING,
        nextAttemptAt: { $lte: now },
        $or: [{ claimedUntil: null }, { claimedUntil: { $lte: now } }],
        // No email provider yet (EMAIL_DRIVER=none): emails wait, untouched, until one is set.
        ...(emailOn ? {} : { channel: { $ne: NotificationChannel.EMAIL } }),
      },
      { $set: { claimedUntil: new Date(now.getTime() + SEND_CLAIM_SECONDS * 1000) } },
      { sort: { nextAttemptAt: 1 }, returnDocument: 'after' },
    ).lean<OutboxRecord>();
    if (!m) break;
    try {
      await deliver(m);
      await OutboxModel.updateOne(
        { _id: m._id },
        {
          $set: { status: NotificationStatus.SENT, sentAt: new Date(), claimedUntil: null },
          $inc: { attempts: 1 },
        },
      );
      sent++;
    } catch (err) {
      failed++;
      const attempts = m.attempts + 1;
      const giveUp = attempts >= MAX_SEND_ATTEMPTS;
      const delay = RETRY_DELAYS_SECONDS[Math.min(attempts - 1, RETRY_DELAYS_SECONDS.length - 1)]!;
      const message = err instanceof Error ? err.message.slice(0, 300) : 'send failed';
      await OutboxModel.updateOne(
        { _id: m._id },
        {
          $set: {
            status: giveUp ? NotificationStatus.FAILED : NotificationStatus.PENDING,
            attempts,
            lastError: message,
            claimedUntil: null,
            nextAttemptAt: new Date(now.getTime() + delay * 1000),
          },
        },
      );
      logger.warn(
        { template: m.template, channel: m.channel, to: masked(m), attempts, giveUp },
        'notification not sent',
      );
    }
  }
  return { sent, failed };
}

// --- staff reads ----------------------------------------------------------------------------------

const ListArgs = zPageArgs
  .extend({ status: z.enum(Object.values(NotificationStatus) as [NotificationStatus]).nullish() })
  .strict();

/** Outbox, newest first (OWNER, MANAGER): to see what went out and what failed. */
export async function listOutbox(rawArgs: unknown): Promise<Connection<OutboxRecord>> {
  const args = parseInput(ListArgs, rawArgs);
  return newestFirst(
    OutboxModel,
    {
      ...(args.status ? { status: args.status } : {}),
    },
    args,
  );
}

/** A FAILED message is tried again (OWNER, MANAGER), e.g. after fixing the SMS account. */
export async function retryNotification(rawId: unknown): Promise<OutboxRecord | null> {
  const { id } = parseInput(z.object({ id: z.string().regex(/^[0-9a-f]{24}$/i) }), { id: rawId });
  return OutboxModel.findOneAndUpdate(
    { _id: id, status: NotificationStatus.FAILED },
    { $set: { status: NotificationStatus.PENDING, nextAttemptAt: new Date(), attempts: 0 } },
    { returnDocument: 'after' },
  ).lean<OutboxRecord>();
}
