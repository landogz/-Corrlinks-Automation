#!/usr/bin/env node
/**
 * Mechanical check: send status must not treat session-lost / leaked sent as ok.
 */
const {
  freshSendStatusReset,
  statusLooksSessionLost,
  statusLooksGood,
  composeSendConfirmed,
} = require('../shared/sendStatus');

function assert(cond, msg) {
  if (!cond) {
    console.error(`smoke-send-status: ${msg}`);
    process.exit(1);
  }
}

const leaked = {
  ...freshSendStatusReset(),
  state: 'error',
  message: 'Session lost — landed on CorrLinks login (not logged in)',
  sessionLost: true,
  // Prior recipient leftover — must NOT count as success.
  sent: true,
  sendSummary: { total: 1, sent: 1, failed: 0 },
  sentParts: [{ part: 1, filename: 'old.txt' }],
};
assert(statusLooksSessionLost(leaked), 'sessionLost flag should match');
assert(!statusLooksGood(leaked, { requireSend: true }), 'leaked sent + sessionLost must fail');
assert(!composeSendConfirmed(leaked), 'composeSendConfirmed must reject sessionLost');

const wrongId = {
  state: 'success',
  sendSummary: { total: 1, sent: 1, failed: 0 },
  sentParts: [{ part: 1 }],
  sendResult: { ok: true, via: 'success-dialog' },
  recipientIdMatched: false,
};
assert(!statusLooksGood(wrongId, { requireSend: true }), 'wrong To inmate id must fail');

const confirmed = {
  state: 'success',
  sendSummary: { total: 1, sent: 1, failed: 0 },
  sentParts: [{ part: 1, filename: 'cfb-weekly.txt' }],
  sendResult: { ok: true, via: 'success-dialog' },
  recipientIdMatched: true,
  sessionLost: false,
  sent: true,
};
assert(statusLooksGood(confirmed, { requireSend: true }), 'fresh success-dialog should pass');

const bareSentOnly = {
  state: 'success',
  sent: true,
  sendSummary: null,
  sentParts: [],
  sendResult: null,
};
assert(
  !statusLooksGood(bareSentOnly, { requireSend: true }),
  'bare status.sent without confirmation must fail'
);

const reset = freshSendStatusReset({ state: 'compose', message: 'starting' });
assert(reset.sent === false && reset.sendSummary === null, 'fresh reset clears send fields');
assert(!statusLooksGood(reset, { requireSend: true }), 'fresh reset is not a confirmed send');

console.log('smoke-send-status: ok');
