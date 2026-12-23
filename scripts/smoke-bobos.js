#!/usr/bin/env node
/**
 * BOBO NFL date mapping + URL rewrite (no network).
 */
const { bobosFileDateForSend, weekdayFromNyDate } = require('../main/bobos/dates');
const { rewriteBobosFileUrl } = require('../main/bobos/client');

function assert(cond, msg) {
  if (!cond) {
    console.error(`smoke-bobos: ${msg}`);
    process.exit(1);
  }
}

assert(weekdayFromNyDate('2026-12-25') === 'fri', 'friday weekday');
assert(weekdayFromNyDate('2026-12-28') === 'mon', 'monday weekday');
assert(bobosFileDateForSend('2026-12-25') === '2026-12-24', 'friday send uses thursday file');
assert(bobosFileDateForSend('2026-12-28') === '2026-12-27', 'monday send uses sunday file');
assert(bobosFileDateForSend('2026-12-22') === '2026-12-20', 'tuesday uses latest sunday');
assert(bobosFileDateForSend('2026-12-24') === '2026-12-24', 'thursday uses thursday board');

assert(
  rewriteBobosFileUrl('http://localhost/storage/bobos/2026-12-22/nfl_empty.txt', 'http://127.0.0.1:8001') ===
    'http://127.0.0.1:8001/storage/bobos/2026-12-22/nfl_empty.txt',
  'rewrite localhost storage url onto bobo host'
);

console.log('smoke-bobos: ok');
process.exit(0);
