// Pure helpers for sequence rules: conditions, send windows. No database access here.

export type Cond = {
  tags_any?: string[];
  tags_all?: string[];
  exclude_tags?: string[];
  vars_equals?: Record<string, string | number | boolean>;
  vars_set?: string[];
};

export type Day = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export const DAYS: Day[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export type Window = { from: string; to: string; timezone?: string; days?: Day[] };

const norm = (t: string) => t.trim().toLowerCase();

export function isEmptyCond(c: Cond | null | undefined): boolean {
  return !c || !(c.tags_any?.length || c.tags_all?.length || c.exclude_tags?.length || (c.vars_equals && Object.keys(c.vars_equals).length) || c.vars_set?.length);
}

/** Does a contact (tags + vars) match? An empty condition matches everyone. */
export function matches(c: Cond | null | undefined, tags: string[], vars: Record<string, unknown>): boolean {
  if (isEmptyCond(c)) return true;
  const has = new Set(tags.map(norm));
  const any = (c!.tags_any ?? []).map(norm);
  const all = (c!.tags_all ?? []).map(norm);
  const none = (c!.exclude_tags ?? []).map(norm);
  if (any.length && !any.some((t) => has.has(t))) return false;
  if (!all.every((t) => has.has(t))) return false;
  if (none.some((t) => has.has(t))) return false;
  for (const [k, v] of Object.entries(c!.vars_equals ?? {})) {
    if (vars[k] === undefined || vars[k] === null || String(vars[k]).trim().toLowerCase() !== String(v).trim().toLowerCase()) return false;
  }
  for (const k of c!.vars_set ?? []) {
    const v = vars[k];
    if (v === undefined || v === null || String(v).trim() === '') return false;
  }
  return true;
}

export function cleanCond(c: Cond | null | undefined): Cond | null {
  if (isEmptyCond(c)) return null;
  const out: Cond = {};
  if (c!.tags_any?.length) out.tags_any = c!.tags_any.map(norm);
  if (c!.tags_all?.length) out.tags_all = c!.tags_all.map(norm);
  if (c!.exclude_tags?.length) out.exclude_tags = c!.exclude_tags.map(norm);
  if (c!.vars_equals && Object.keys(c!.vars_equals).length) out.vars_equals = c!.vars_equals;
  if (c!.vars_set?.length) out.vars_set = c!.vars_set;
  return out;
}

// ---------- send windows ----------

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;
export const minutesOf = (s: string): number => {
  if (s === '24:00') return 1440;
  const m = HHMM.exec(s);
  if (!m) throw new Error(`bad time "${s}", use HH:MM (24 hour)`);
  return Number(m[1]) * 60 + Number(m[2]);
};

export function validTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

export function cleanWindow(w: Window): Window {
  const from = minutesOf(w.from);
  const to = minutesOf(w.to);
  if (from === to) throw new Error('window from and to must differ (use no window for "any time")');
  const tz = w.timezone ?? 'UTC';
  if (tz !== 'contact' && !validTimeZone(tz)) throw new Error(`unknown timezone "${tz}" (use an IANA name like America/New_York, or "contact")`);
  const out: Window = { from: w.from, to: w.to, timezone: tz };
  if (w.days?.length) out.days = [...new Set(w.days)];
  return out;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function localParts(at: Date, tz: string): { minutes: number; day: Day } {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', weekday: 'short' });
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { minutes: Number(p.hour) * 60 + Number(p.minute), day: String(p.weekday).toLowerCase().slice(0, 3) as Day };
}

/** The window's timezone for this contact: its own timezone var when the window says "contact", UTC if that is missing or wrong. */
export function zoneFor(w: Window, vars: Record<string, unknown>): string {
  if ((w.timezone ?? 'UTC') !== 'contact') return w.timezone ?? 'UTC';
  const v = String(vars.timezone ?? vars.time_zone ?? '').trim();
  return v && validTimeZone(v) ? v : 'UTC';
}

export function isOpen(w: Window, at: Date, tz: string): boolean {
  const { minutes, day } = localParts(at, tz);
  const from = minutesOf(w.from);
  const to = minutesOf(w.to);
  const inHours = from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
  return inHours && (!w.days?.length || w.days.includes(day));
}

/** The first moment at or after `at` when the window is open (at itself if it already is). */
export function nextOpen(w: Window, at: Date, tz: string): Date {
  if (isOpen(w, at, tz)) return at;
  const STEP = 15 * 60_000;
  const start = Math.floor(at.getTime() / 60_000) * 60_000;
  for (let t = start + 60_000; t <= start + 8 * 86_400_000; t += STEP) {
    if (isOpen(w, new Date(t), tz)) {
      // Refine to the exact minute inside the last step.
      let first = t;
      while (first - 60_000 > start && isOpen(w, new Date(first - 60_000), tz)) first -= 60_000;
      return new Date(first);
    }
  }
  return new Date(start + 8 * 86_400_000); // window can never open (e.g. empty days): check again in a week
}
