/**
 * BOBO NFL file date vs send day (America/New_York).
 * Board is generated Thursday / Sunday; inmates get it Friday / Monday.
 */

const WEEKDAYS = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);

function weekdayFromNyDate(isoDate) {
  const raw = String(isoDate || '').trim();
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
  return WEEKDAYS[new Date(utc).getUTCDay()] || null;
}

function shiftNyDate(isoDate, deltaDays) {
  const raw = String(isoDate || '').trim();
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
  const next = new Date(utc + Number(deltaDays) * 86400000);
  const y = next.getUTCFullYear();
  const mo = String(next.getUTCMonth() + 1).padStart(2, '0');
  const d = String(next.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

/**
 * Friday send → Thursday file. Monday send → Sunday file.
 * Other days: most recent Thursday or Sunday.
 */
function bobosFileDateForSend(sendNyDate) {
  const day = weekdayFromNyDate(sendNyDate);
  if (!day) return sendNyDate || null;
  if (day === 'fri' || day === 'mon') return shiftNyDate(sendNyDate, -1);
  // Walk back to the latest Thu/Sun board.
  for (let i = 0; i < 7; i += 1) {
    const candidate = shiftNyDate(sendNyDate, -i);
    const wd = weekdayFromNyDate(candidate);
    if (wd === 'thu' || wd === 'sun') return candidate;
  }
  return sendNyDate;
}

module.exports = {
  WEEKDAYS,
  weekdayFromNyDate,
  shiftNyDate,
  bobosFileDateForSend,
};
