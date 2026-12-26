/** Reports group by the shop's calendar day (rule 18). Dates are stored in UTC. */
export const SHOP_TIME_ZONE = 'Africa/Dar_es_Salaam';

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: SHOP_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** The shop day (YYYY-MM-DD) a moment falls on. */
export const shopDay = (at: Date): string => dayFormat.format(at);

/** Minutes the shop's clock is ahead of UTC at `at` (Dar es Salaam: +180, no daylight saving). */
function offsetMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SHOP_TIME_ZONE,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const local = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'));
  return Math.round((local - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/** The UTC moment a shop day (YYYY-MM-DD) starts. */
export function shopDayStart(day: string): Date {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const utcMidnight = Date.UTC(y, m - 1, d);
  return new Date(utcMidnight - offsetMinutes(new Date(utcMidnight)) * 60_000);
}

/** Every shop day from `from` up to, not including, `to`. */
export function shopDaysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  const [y, m, d] = from.split('-').map(Number) as [number, number, number];
  for (let t = Date.UTC(y, m - 1, d); ; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    if (day >= to) return days;
    days.push(day);
  }
}

/** A Mongo condition for dates from `from` (included) up to `to` (left out); either may be missing. */
export function dateRange(from?: Date | null, to?: Date | null): { $gte?: Date; $lt?: Date } {
  return { ...(from ? { $gte: from } : {}), ...(to ? { $lt: to } : {}) };
}
