// Timestamps are stored as ISO-8601 UTC strings. Display is always in IST.

let frozen = null;

export const clock = {
  now() {
    return frozen ? new Date(frozen.getTime()) : new Date();
  },
  /** Tests only: freeze time (pass null to unfreeze). */
  set(d) {
    frozen = d ? new Date(d) : null;
  },
  advanceDays(n) {
    frozen = addDays(clock.now(), n);
  },
};

export const nowIso = () => clock.now().toISOString();

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

/**
 * End of an IST calendar day: 23:59:59.999 IST on (IST date of `date`) + plusDays.
 * Due dates and return deadlines are calendar days, not "exactly N×24h after a timestamp".
 */
export function endOfIstDay(date, plusDays = 0) {
  const t = new Date(date).getTime() + IST_MS;
  const dayStart = Math.floor(t / DAY_MS) * DAY_MS;
  return new Date(dayStart + (plusDays + 1) * DAY_MS - 1 - IST_MS);
}

/** Days since epoch in IST (for whole-day differences such as "3 days late"). */
export function istDayIndex(date) {
  return Math.floor((new Date(date).getTime() + IST_MS) / DAY_MS);
}

/** "YYYY-MM-DD" of the IST calendar date. */
export function istDateInput(date) {
  return new Date(new Date(date).getTime() + IST_MS).toISOString().slice(0, 10);
}

export function addDays(date, n) {
  return new Date(new Date(date).getTime() + n * 86_400_000);
}

export function daysBetween(a, b) {
  return Math.floor((new Date(b).getTime() - new Date(a).getTime()) / 86_400_000);
}

const dFmt = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
const dtFmt = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

export const fmtDate = (iso) => (iso ? dFmt.format(new Date(iso)) : '—');
export const fmtDateTime = (iso) => (iso ? dtFmt.format(new Date(iso)) : '—');

/** Indian financial year (Apr–Mar) in IST, short form: "26-27". */
export function financialYear(date) {
  const ist = new Date(new Date(date).getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  const two = (n) => String(n % 100).padStart(2, '0');
  return `${two(start)}-${two(start + 1)}`;
}

/** Human "in 5 days" / "3 days ago" / "today". */
export function relDays(iso, from = clock.now()) {
  if (!iso) return '';
  const d = daysBetween(startOfIstDay(from), startOfIstDay(iso));
  if (d === 0) return 'today';
  if (d === 1) return 'tomorrow';
  if (d === -1) return 'yesterday';
  return d > 0 ? `in ${d} days` : `${-d} days ago`;
}

function startOfIstDay(date) {
  const t = new Date(date).getTime() + 330 * 60_000;
  return new Date(Math.floor(t / 86_400_000) * 86_400_000 - 330 * 60_000);
}
