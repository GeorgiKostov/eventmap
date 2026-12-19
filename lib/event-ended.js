// Same rule as expireFinished() in lib/db.js, evaluated in the event's own
// timezone: a date-only end lives to the end of that day, a timed start without
// an end lives 6 hours. Wall-clock strings compare lexically as YYYY-MM-DDTHH:mm.
// Cached rows outlive their status column, so cached readers ask here instead.
const COUNTRY_TZ = { AT: 'Europe/Vienna', BG: 'Europe/Sofia', DE: 'Europe/Berlin' };
const WALL = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?/;

function shiftWall(wall, hours) {
  const ms = Date.parse(`${wall.slice(0, 10)}T${wall.slice(11, 16) || '00:00'}:00Z`) + hours * 3600000;
  return new Date(ms).toISOString().slice(0, 16);
}

export function eventWallNow(ev, now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: ev.tz || COUNTRY_TZ[ev.country] || 'UTC',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now).replace(' ', 'T');
}

export function hasEnded(ev, now = new Date()) {
  const end = String(ev.ends_at || '');
  const start = String(ev.starts_at || '');
  let until = null;
  if (WALL.test(end)) until = end.length === 10 ? shiftWall(end, 24) : end.slice(0, 16);
  else if (WALL.test(start)) {
    until = ev.all_day || start.length === 10 ? shiftWall(start.slice(0, 10), 24) : shiftWall(start, 6);
  }
  if (!until) return false;
  return until < eventWallNow(ev, now);
}

// A list shows each series once, by its earliest date. While the list is cached
// that date may end: the next one (`later`, from seoEvents) then takes its place
// in the list's order, and a series with none left drops out. `exhausted` means
// the stored rows may no longer be enough to fill the list, so read it afresh.
export const SERIES_LATER = 4;

// Same order as seoEvents().
const listOrder = (a, b) => (b.in_city - a.in_city) || (a.ongoing - b.ongoing)
  || (a.starts_at < b.starts_at ? -1 : a.starts_at > b.starts_at ? 1 : 0) || (a.distance_km - b.distance_km);

export function currentSeries({ events, total }, limit, now = new Date()) {
  const current = [];
  let exhausted = false;
  for (const { later = [], ...ev } of events) {
    const next = [ev, ...later].find((date) => !hasEnded(date, now));
    if (next) current.push(next);
    else if (later.length === SERIES_LATER) exhausted = true;
  }
  current.sort(listOrder);
  const shown = current.slice(0, limit);
  // Matches beyond the stored rows sort after the last stored one, so they are
  // only missing here once the page reaches past that point.
  if (total > events.length && (shown.length < limit || listOrder(shown[limit - 1], events[events.length - 1]) > 0)) {
    exhausted = true;
  }
  return { events: shown, total: total - (events.length - current.length), exhausted };
}
