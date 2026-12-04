/**
 * Send / loop status helpers.
 * setStatus merges into lastStatus — these fields must be cleared per recipient
 * so a prior successful send cannot make a later session-lost look "ok".
 */

const FRESH_SEND_FIELDS = {
  sent: false,
  sendSummary: null,
  sentParts: [],
  failedParts: [],
  sendResult: null,
  recipient: null,
  subjectResult: null,
  bodyResult: null,
  pastedPart: null,
  pendingParts: [],
  sessionLost: false,
  sendProgress: null,
  recipientIdMatched: null,
};

function freshSendStatusReset(extra = {}) {
  return { ...FRESH_SEND_FIELDS, ...extra };
}

function statusLooksSessionLost(status) {
  if (!status) return false;
  if (status.sessionLost) return true;
  const blob = `${status.message || ''} ${status.recipient?.reason || ''}`;
  return /session lost|landed on CorrLinks login|not logged in/i.test(blob);
}

function sendResultLooksConfirmed(sendResult) {
  if (!sendResult?.ok) return false;
  return /success-dialog|body-|sent-folder|dev-skip/i.test(String(sendResult.via || ''));
}

/**
 * Loop / IPC "ok" for a send attempt.
 * Never trusts bare status.sent alone (can leak across setStatus merges).
 * Session-lost is always failure.
 */
function statusLooksGood(status, { requireSend = false } = {}) {
  if (!status) return false;
  if (statusLooksSessionLost(status)) return false;
  if (status.recipientIdMatched === false) return false;
  if (requireSend) {
    const confirmedCount = Number(status.sendSummary?.sent) || 0;
    const partsOk = Array.isArray(status.sentParts) && status.sentParts.length > 0;
    const thisSendOk = sendResultLooksConfirmed(status.sendResult);
    // Fresh confirmation only — never bare status.sent (leaks across setStatus merges).
    return confirmedCount > 0 || partsOk || thisSendOk;
  }
  return Boolean(
    status.state === 'success' ||
      (status.state === 'locked' && status.loggedIn) ||
      status.recipient?.ok ||
      status.bodyResult?.ok
  );
}

/** True when compose reported at least one freshly confirmed send and no hard fail. */
function composeSendConfirmed(status) {
  return statusLooksGood(status, { requireSend: true });
}

module.exports = {
  FRESH_SEND_FIELDS,
  freshSendStatusReset,
  statusLooksSessionLost,
  sendResultLooksConfirmed,
  statusLooksGood,
  composeSendConfirmed,
};
