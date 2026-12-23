const { shell, clipboard, app } = require('electron');
const { CORRLINKS } = require('./config');
const { buildCorrlinksSubject } = require('./subject');
const { applyContinuationPrefix } = require('./exchangeFiles');
const {
  freshSendStatusReset,
  composeSendConfirmed,
  sendResultLooksConfirmed,
} = require('../shared/sendStatus');
const {
  isParkedCorrBounds: isParkedCorrBoundsAt,
  windowFallbackCorrBounds: windowFallbackCorrBoundsAt,
  isFullPaneCorrBounds: isFullPaneCorrBoundsAt,
  pickLiveCorrBounds,
  refuseShrinkToPreview,
} = require('./corrBounds/paneBounds');
const {
  createCorrWebContentsView,
  hideCorrWebContentsView,
  showCorrWebContentsView,
  liveWebContents,
  destroyCorrWebContentsView,
} = require('./corrViews/createCorrWebContentsView');
const { matchRecentSentRows } = require('./corrlinksSentVerify');

/**
 * Unpackaged `npm start` never clicks CorrLinks Send.
 * Packaged installs send unless CORRLINKS_ALLOW_SEND=0.
 * Override: CORRLINKS_ALLOW_SEND=1 forces send even in dev.
 */
function corrlinksSendAllowed() {
  const env = String(process.env.CORRLINKS_ALLOW_SEND || '').trim().toLowerCase();
  if (env === '1' || env === 'true' || env === 'yes') return true;
  if (env === '0' || env === 'false' || env === 'no') return false;
  try {
    return Boolean(app?.isPackaged);
  } catch (_) {
    return false;
  }
}

function isDevTestRuntime() {
  return !corrlinksSendAllowed();
}

let hostWindow = null;
let corrView = null;
let corrAdapter = null;
let corrBounds = { x: 0, y: 0, width: 0, height: 0 };
/** Preparing-workspace / account-validation embed — separate from Automate #corrPane. */
let accountsView = null;
let accountsAdapter = null;
let accountsBounds = { x: 0, y: 0, width: 0, height: 0 };
/** 'loop' = Automate pane, 'accounts' = Preparing overlay slot. */
let activeCorrSlot = 'loop';
/** Bumped whenever a CorrLinks panel is created — stale force-stops must not kill a newer probe. */
let corrPanelGeneration = 0;
let lastStatus = {
  state: 'idle',
  message: 'Not started',
  url: null,
  email: null,
  attempt: null,
};

function setHostWindow(win) {
  hostWindow = win && !win.isDestroyed() ? win : null;
}

/** When true, ignore accidental 0×0 bound updates so Send/login cannot blank the pane. */
let corrBoundsHold = false;
/** When true, renderer forced the view off for a modal/menu — do not auto-revive. */
let corrViewSuppressed = false;
/**
 * When true, login/probe fill is in progress. The Preparing-workspace overlay must not
 * collapse the WebContentsView to 0×0 — Syncfusion/Angular refuse to accept values then.
 * While locked, prefer off-screen parking (sized) so the login page is not shown on top
 * of the Preparing overlay.
 */
let loginGeometryLock = false;

function setCorrBoundsHold(on) {
  corrBoundsHold = Boolean(on);
}

function hostContentSize() {
  try {
    const b = hostWindow?.getContentBounds?.() || hostWindow?.getBounds?.();
    return {
      width: Math.max(800, Number(b?.width) || 1200),
      height: Math.max(600, Number(b?.height) || 800),
    };
  } catch (_) {
    return { width: 1200, height: 800 };
  }
}

function hostContentWidth() {
  return hostContentSize().width;
}

/**
 * Park the CorrLinks view just to the right of the window (positive coords).
 * Negative x broke Syncfusion layout (email found, password missing). Keeping a
 * real width/height off the visible window still hides the login under Preparing.
 */
function parkCorrBounds(sizeSource = null) {
  const src =
    sizeSource && Number(sizeSource.width) >= 8 && Number(sizeSource.height) >= 8
      ? sizeSource
      : corrBounds.width >= 8 && corrBounds.height >= 8
        ? corrBounds
        : windowFallbackCorrBounds();
  return {
    x: hostContentWidth() + 120,
    y: 0,
    width: Math.max(720, Math.round(Number(src.width) || 960)),
    height: Math.max(640, Math.round(Number(src.height) || 800)),
  };
}

function isParkedCorrBounds(b) {
  return isParkedCorrBoundsAt(b, hostContentWidth());
}

function setLoginGeometryLock(on) {
  loginGeometryLock = Boolean(on);
  if (loginGeometryLock) {
    corrViewSuppressed = false;
    if (activeCorrSlot === 'accounts') {
      applyAccountsViewBounds(
        accountsBounds.width >= 8 ? accountsBounds : parkCorrBounds(null)
      );
      hideLoopCorrView();
      return;
    }
    // Keep a full Automate-pane reveal in-window. Tiny/parked/prepare rects stay
    // parked so Preparing overlay is not covered.
    if (isFullPaneCorrBounds(corrBounds)) {
      rememberLivePaneBounds(corrBounds);
      applyCorrViewBounds(corrBounds);
    } else if (isFullPaneCorrBounds(lastLivePaneBounds) && !isParkedCorrBounds(corrBounds)) {
      corrBounds = lastLivePaneBounds;
      applyCorrViewBounds(corrBounds);
    } else if (
      corrBounds.width >= 8 &&
      corrBounds.height >= 8 &&
      !isParkedCorrBounds(corrBounds)
    ) {
      applyCorrViewBounds(corrBounds);
    } else {
      ensureVisibleCorrBounds(parkCorrBounds(corrBounds));
    }
    hideAccountsCorrView();
  }
}

function applyCorrViewBounds(next) {
  showCorrWebContentsView(corrView, hostWindow, next);
}

function applyAccountsViewBounds(next) {
  showCorrWebContentsView(accountsView, hostWindow, next);
}

function hideLoopCorrView() {
  hideCorrWebContentsView(corrView, hostWindow);
}

function hideAccountsCorrView() {
  hideCorrWebContentsView(accountsView, hostWindow);
}

function setActiveCorrSlot(slot) {
  activeCorrSlot = slot === 'accounts' ? 'accounts' : 'loop';
  if (activeCorrSlot === 'accounts') {
    hideLoopCorrView();
  } else {
    hideAccountsCorrView();
  }
}

/** Last-resort bounds from the BrowserWindow so we never open at 0×0. */
function windowFallbackCorrBounds() {
  return windowFallbackCorrBoundsAt(hostContentSize());
}

function isFullPaneCorrBounds(b) {
  return isFullPaneCorrBoundsAt(b, hostContentSize());
}

/** Last measured Automate-pane rect (survives loginGeometryLock parking). */
let lastLivePaneBounds = null;

function rememberLivePaneBounds(b) {
  if (!isFullPaneCorrBounds(b)) return;
  lastLivePaneBounds = {
    x: Math.round(Number(b.x) || 0),
    y: Math.round(Number(b.y) || 0),
    width: Math.round(Number(b.width) || 0),
    height: Math.round(Number(b.height) || 0),
  };
}

function preferredLivePaneBounds() {
  if (isFullPaneCorrBounds(corrBounds)) return corrBounds;
  if (isFullPaneCorrBounds(lastLivePaneBounds)) return lastLivePaneBounds;
  return windowFallbackCorrBounds();
}

function ensureVisibleCorrBounds(preferred = null, { fill = false } = {}) {
  if (activeCorrSlot === 'accounts') {
    const cand = preferred && typeof preferred === 'object' ? preferred : null;
    const sized =
      cand && Number(cand.width) >= 8 && Number(cand.height) >= 8
        ? cand
        : accountsBounds.width >= 8
          ? accountsBounds
          : parkCorrBounds(null);
    return setCorrBounds({ ...sized, slot: 'accounts', force: true });
  }
  const cand = preferred && typeof preferred === 'object' ? preferred : null;
  // Start loop / compose: expand leftover Preparing preview rects to the full pane.
  // Account probes keep the overlay slot (fill=false).
  if (fill && !loginGeometryLock) {
    const picked = pickLiveCorrBounds(cand, lastLivePaneBounds, hostContentSize());
    rememberLivePaneBounds(picked);
    return setCorrBounds(picked, { force: true });
  }
  if (isFullPaneCorrBounds(cand)) {
    rememberLivePaneBounds(cand);
    return setCorrBounds(cand, { force: true });
  }
  if (cand && Number(cand.width) >= 8 && Number(cand.height) >= 8) {
    const kept = refuseShrinkToPreview(corrBounds, cand, hostContentSize());
    return setCorrBounds(kept, { force: true });
  }
  if (isFullPaneCorrBounds(corrBounds)) {
    applyCorrViewBounds(corrBounds);
    corrBoundsHold = true;
    corrViewSuppressed = false;
    return corrBounds;
  }
  if (isFullPaneCorrBounds(lastLivePaneBounds)) {
    return setCorrBounds(lastLivePaneBounds, { force: true });
  }
  if (corrBounds.width >= 8 && corrBounds.height >= 8 && !isParkedCorrBounds(corrBounds)) {
    applyCorrViewBounds(corrBounds);
    corrBoundsHold = true;
    corrViewSuppressed = false;
    return corrBounds;
  }
  if (loginGeometryLock) {
    return setCorrBounds(parkCorrBounds(null), { force: true });
  }
  return setCorrBounds(preferredLivePaneBounds(), { force: true });
}

function setAccountsCorrBounds(next, { force = false } = {}) {
  if (loginGeometryLock && next.width < 8 && !force) {
    accountsBounds = parkCorrBounds(accountsBounds);
    applyAccountsViewBounds(accountsBounds);
    setActiveCorrSlot('accounts');
    corrBoundsHold = true;
    corrViewSuppressed = false;
    return accountsBounds;
  }
  accountsBounds = next;
  if (next.width >= 8 && next.height >= 8) {
    setActiveCorrSlot('accounts');
    applyAccountsViewBounds(accountsBounds);
    hideLoopCorrView();
    corrBoundsHold = true;
    corrViewSuppressed = false;
  } else if (force) {
    hideAccountsCorrView();
    corrBoundsHold = false;
    corrViewSuppressed = true;
  } else {
    hideAccountsCorrView();
  }
  return accountsBounds;
}

function setCorrBounds(bounds = {}, { force = false } = {}) {
  // Allow negative x/y for off-screen parking during Preparing-workspace probes.
  let next = {
    x: Math.round(Number(bounds.x) || 0),
    y: Math.round(Number(bounds.y) || 0),
    width: Math.max(0, Math.round(Number(bounds.width) || 0)),
    height: Math.max(0, Math.round(Number(bounds.height) || 0)),
  };
  const slot = String(bounds.slot || '').toLowerCase();
  if (next.width < 8 || next.height < 8) {
    if (force) {
      hideLoopCorrView();
      hideAccountsCorrView();
      corrBounds = next;
      accountsBounds = next;
      corrBoundsHold = false;
      corrViewSuppressed = true;
      return corrBounds;
    }
  }
  if (slot === 'accounts' || (activeCorrSlot === 'accounts' && slot !== 'loop')) {
    return setAccountsCorrBounds(next, { force });
  }
  if (slot === 'loop') {
    setActiveCorrSlot('loop');
    hideAccountsCorrView();
  }
  const fill = Boolean(bounds.fill);
  const fitContainer = Boolean(bounds.fitContainer);
  const host = hostContentSize();
  if (
    fill &&
    !fitContainer &&
    !loginGeometryLock &&
    next.width >= 8 &&
    next.height >= 8 &&
    !isParkedCorrBounds(next)
  ) {
    next = pickLiveCorrBounds(next, lastLivePaneBounds, host);
  }
  if (next.width >= 8 && next.height >= 8 && !isParkedCorrBounds(next)) {
    next = refuseShrinkToPreview(corrBounds, next, host);
  }
  // Mid-login/probe fill: refuse collapse — park sized off-screen instead of showing login.
  // Exception: force=true means an HTML overlay (Status log / modal) needs real 0×0 so
  // the native WebContentsView cannot steal clicks from the drawer controls.
  if (loginGeometryLock && next.width < 8 && !force) {
    const parked = parkCorrBounds(isParkedCorrBounds(corrBounds) ? corrBounds : null);
    corrBounds = parked;
    applyCorrViewBounds(corrBounds);
    corrBoundsHold = true;
    corrViewSuppressed = false;
    return corrBounds;
  }
  // Mid-send/login: a late sync with log-open / tiny rect was wiping a visible view.
  if (
    !force &&
    corrBoundsHold &&
    next.width < 8 &&
    corrBounds.width >= 8 &&
    corrBounds.height >= 8
  ) {
    applyCorrViewBounds(corrBounds);
    return corrBounds;
  }
  corrBounds = next;
  if (!isParkedCorrBounds(corrBounds) && corrBounds.width >= 8) {
    rememberLivePaneBounds(corrBounds);
  }
  applyCorrViewBounds(corrBounds);
  if (corrBounds.width >= 8 && corrBounds.height >= 8) {
    corrBoundsHold = true;
    corrViewSuppressed = false;
  } else if (force) {
    // Modal/menu hide must not leave hold stuck so ensureVisible cannot revive the view.
    corrBoundsHold = false;
    corrViewSuppressed = true;
  }
  return corrBounds;
}

function getStatus() {
  return { ...lastStatus };
}

const CORR_ZOOM_MIN = 0.7;
const CORR_ZOOM_MAX = 1.5;

function getCorrWebContents() {
  const view = activeCorrSlot === 'accounts' ? accountsView : corrView;
  return liveWebContents(view);
}

function clampCorrZoom(factor) {
  const n = Number(factor);
  if (!Number.isFinite(n)) return 1;
  return Math.min(CORR_ZOOM_MAX, Math.max(CORR_ZOOM_MIN, n));
}

function reloadCorrlinksPanel() {
  const wc = getCorrWebContents();
  if (!wc) {
    return { ok: false, message: 'No CorrLinks panel is open' };
  }
  try {
    wc.reload();
    return { ok: true, message: 'CorrLinks panel reloaded' };
  } catch (error) {
    return { ok: false, message: error.message || 'Failed to reload CorrLinks panel' };
  }
}

async function openCorrlinksExternal() {
  const wc = getCorrWebContents();
  if (!wc) {
    return { ok: false, message: 'No CorrLinks panel is open' };
  }
  const url = wc.getURL();
  if (!url || url === 'about:blank') {
    const fromStatus = getStatus().url;
    if (!fromStatus) {
      return { ok: false, message: 'No URL loaded in CorrLinks panel' };
    }
    try {
      await shell.openExternal(fromStatus);
      return { ok: true, message: `Opened ${fromStatus} in browser` };
    } catch (error) {
      return { ok: false, message: error.message || 'Failed to open URL externally' };
    }
  }
  try {
    await shell.openExternal(url);
    return { ok: true, message: `Opened ${url} in browser` };
  } catch (error) {
    return { ok: false, message: error.message || 'Failed to open URL externally' };
  }
}

function clearCorrlinksPanelSession() {
  const hadPanel = Boolean(getCorrWebContents());
  forceCloseCorrWindow();
  return {
    ok: true,
    message: hadPanel ? 'CorrLinks panel closed and session view cleared' : 'CorrLinks panel was not open',
  };
}

function zoomCorrlinksPanel(payload = {}) {
  const wc = getCorrWebContents();
  if (!wc) {
    return { ok: false, message: 'No CorrLinks panel is open', zoomFactor: null };
  }
  let factor;
  if (payload.level != null && Number.isFinite(Number(payload.level))) {
    factor = clampCorrZoom(payload.level);
  } else if (payload.delta != null && Number.isFinite(Number(payload.delta))) {
    const current = wc.getZoomFactor();
    factor = clampCorrZoom(current + Number(payload.delta));
  } else {
    return {
      ok: false,
      message: 'Provide { delta: number } or { level: number }',
      zoomFactor: wc.getZoomFactor(),
    };
  }
  try {
    wc.setZoomFactor(factor);
    return { ok: true, zoomFactor: wc.getZoomFactor() };
  } catch (error) {
    return {
      ok: false,
      message: error.message || 'Failed to set zoom',
      zoomFactor: wc.getZoomFactor(),
    };
  }
}

function hasCorrlinksPanelSession() {
  const wc = getCorrWebContents();
  const status = getStatus();
  const url = wc ? wc.getURL() : status.url || null;
  return {
    ok: true,
    active: Boolean(wc),
    url: url && url !== 'about:blank' ? url : status.url || null,
  };
}

function setStatus(partial) {
  lastStatus = { ...lastStatus, ...partial, updatedAt: new Date().toISOString() };
  try {
    if (hostWindow && !hostWindow.isDestroyed() && hostWindow.webContents) {
      hostWindow.webContents.send('corrlinks:status', getStatus());
    }
  } catch (_) {}
  return getStatus();
}

async function clearSessionCorrlinksData(ses) {
  if (!ses) return;
  try {
    const cookies = await ses.cookies.get({ domain: 'corrlinks.com' }).catch(() => []);
    await Promise.all(
      (cookies || []).map(async (cookie) => {
        const domain = String(cookie.domain || '').replace(/^\./, '');
        const secure = cookie.secure ? 'https' : 'http';
        const url = `${secure}://${domain}${cookie.path || '/'}`;
        try {
          await ses.cookies.remove(url, cookie.name);
        } catch (_) {}
      })
    );
  } catch (_) {}
  await Promise.all(
    [
      'https://www.corrlinks.com',
      'https://corrlinks.com',
      'http://www.corrlinks.com',
      'http://corrlinks.com',
    ].map((origin) =>
      ses
        .clearStorageData({
          origin,
          storages: ['cookies', 'localstorage', 'sessionstorage', 'indexdb', 'cachestorage', 'serviceworkers'],
        })
        .catch(() => {})
    )
  );
}

async function clearDefaultCorrlinksStorage() {
  try {
    const { session } = require('electron');
    const ses =
      (corrView?.webContents && !corrView.webContents.isDestroyed() && corrView.webContents.session) ||
      session.defaultSession;
    await clearSessionCorrlinksData(ses);
  } catch (_) {
    // best-effort
  }
}

function forceCloseCorrWindow({ generation = null } = {}) {
  // Stale force-stop from login-screen setup must not destroy a newer probe panel.
  if (generation != null && generation !== corrPanelGeneration) {
    return getStatus();
  }
  corrBoundsHold = false;
  destroyCorrWebContentsView(corrView, hostWindow);
  destroyCorrWebContentsView(accountsView, hostWindow);
  corrView = null;
  corrAdapter = null;
  accountsView = null;
  accountsAdapter = null;
  corrBounds = { x: 0, y: 0, width: 0, height: 0 };
  accountsBounds = { x: 0, y: 0, width: 0, height: 0 };
  activeCorrSlot = 'loop';
  setStatus({ state: 'closed', message: 'CorrLinks panel closed' });
}

/** Clear CorrLinks cookies/storage, then destroy the panel. Use between probes. */
async function clearAndCloseCorrWindow() {
  const generation = corrPanelGeneration;
  await clearDefaultCorrlinksStorage();
  forceCloseCorrWindow({ generation });
  return getStatus();
}

function getLiveWebContents(win) {
  // Destroyed Electron WebContents throws on ANY method — including isDestroyed().
  try {
    const wc = win?.webContents;
    if (!wc) return null;
    if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return null;
    return wc;
  } catch (_) {
    return null;
  }
}

/**
 * Wait until CorrLinks webContents finishes a navigation (or already idle on a real URL).
 * Prevents "Script failed to execute" from racing mid-load after panel recreate.
 */
async function waitForCorrPage(win, { timeoutMs = 45000 } = {}) {
  const wc = getLiveWebContents(win);
  if (!wc) throw new Error('CorrLinks panel is not ready');

  const safeUrl = () => {
    try {
      if (wc.isDestroyed()) return null;
      return wc.getURL();
    } catch (_) {
      return null;
    }
  };
  const safeLoading = () => {
    try {
      if (wc.isDestroyed()) return false;
      return typeof wc.isLoadingMainFrame === 'function' ? wc.isLoadingMainFrame() : wc.isLoading();
    } catch (_) {
      return false;
    }
  };

  const urlNow = safeUrl();
  if (urlNow && urlNow !== 'about:blank' && !safeLoading()) {
    return { ok: true, url: urlNow };
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (!wc.isDestroyed()) {
          wc.removeListener('did-finish-load', onLoad);
          wc.removeListener('dom-ready', onLoad);
          wc.removeListener('did-fail-load', onFail);
          wc.removeListener('destroyed', onDestroyed);
        }
      } catch (_) {}
      resolve(result);
    };
    const onLoad = () => finish({ ok: true, url: safeUrl() });
    const onDestroyed = () =>
      finish({ ok: false, url: null, destroyed: true, message: 'CorrLinks panel was closed' });
    const onFail = (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame === false) return;
      // -3 ERR_ABORTED is common during SPA redirects — keep waiting for a finish event.
      if (errorCode === -3) return;
      finish({
        ok: false,
        url: validatedURL || safeUrl(),
        errorCode,
        message: errorDescription || `Navigation failed (${errorCode})`,
      });
    };
    const timer = setTimeout(() => {
      finish({
        ok: false,
        url: safeUrl(),
        timedOut: true,
        message: 'Timed out waiting for CorrLinks page',
      });
    }, timeoutMs);
    try {
      wc.on('did-finish-load', onLoad);
      wc.on('dom-ready', onLoad);
      wc.on('did-fail-load', onFail);
      wc.on('destroyed', onDestroyed);
    } catch (_) {
      finish({ ok: false, destroyed: true, message: 'CorrLinks panel was closed' });
      return;
    }
    // In case load already finished between check and listener attach.
    queueMicrotask(() => {
      if (settled) return;
      const u = safeUrl();
      if (u && u !== 'about:blank' && !safeLoading()) onLoad();
    });
  });
}

/** executeJavaScript with retries for mid-navigation / recreated panel races. */
async function runPageScript(win, script, { retries = 3, delayMs = 200, timeoutMs = 8000 } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const wc = getLiveWebContents(win);
    if (!wc) throw new Error('CorrLinks panel was closed');
    try {
      // Hard per-attempt budget — hung executeJavaScript used to freeze Account 1 probes forever.
      return await withTimeout(wc.executeJavaScript(script, true), timeoutMs, 'page script timeout');
    } catch (error) {
      lastErr = error;
      const msg = String(error?.message || error);
      const retryable =
        /script failed to execute|object has been destroyed|frame was unloaded|navigation|rendering|ERR_ABORTED|-3|page script timeout|timeout/i.test(
          msg
        );
      if (!retryable || attempt >= retries) {
        const detail = error?.cause ? ` (${error.cause})` : '';
        const wrapped = new Error(`${msg}${detail}`);
        wrapped.cause = error;
        throw wrapped;
      }
      await waitForCorrPage(win, { timeoutMs: 4000 }).catch(() => null);
      await new Promise((r) => setTimeout(r, delayMs * attempt));
    }
  }
  throw lastErr || new Error('CorrLinks page script failed');
}

function makeCorrAdapter(getWc, applyShowBounds) {
  return {
    get webContents() {
      return getWc();
    },
    isDestroyed: () => !getWc(),
    show: () => {
      if (hostWindow && !hostWindow.isDestroyed()) hostWindow.show();
      applyShowBounds();
    },
    focus: () => {
      if (hostWindow && !hostWindow.isDestroyed()) hostWindow.focus();
      try {
        getWc()?.focus();
      } catch (_) {}
    },
    loadURL: (url, options) => {
      const wc = getWc();
      if (!wc) return Promise.reject(new Error('CorrLinks panel was closed'));
      return wc.loadURL(url, options);
    },
    destroy: () => forceCloseCorrWindow(),
  };
}

function getOrCreateAccountsWindow() {
  if (!hostWindow || hostWindow.isDestroyed()) {
    throw new Error('Control window is not ready for CorrLinks panel');
  }
  setActiveCorrSlot('accounts');
  if (accountsAdapter && liveWebContents(accountsView)) {
    applyAccountsViewBounds(
      accountsBounds.width >= 8 ? accountsBounds : parkCorrBounds(null)
    );
    hideLoopCorrView();
    return accountsAdapter;
  }
  accountsAdapter = null;
  accountsView = null;
  corrPanelGeneration += 1;
  accountsView = createCorrWebContentsView();
  accountsView.webContents.on('did-navigate', (_event, url) => {
    setStatus({ url });
  });
  accountsView.webContents.on('did-navigate-in-page', (_event, url) => {
    setStatus({ url });
  });
  accountsView.webContents.on('destroyed', () => {
    accountsView = null;
    accountsAdapter = null;
  });
  applyAccountsViewBounds(accountsBounds.width >= 8 ? accountsBounds : parkCorrBounds(null));
  hideLoopCorrView();
  accountsAdapter = makeCorrAdapter(
    () => liveWebContents(accountsView),
    () => setCorrBounds({ ...accountsBounds, slot: 'accounts' })
  );
  return accountsAdapter;
}

function getOrCreateLoopWindow() {
  if (!hostWindow || hostWindow.isDestroyed()) {
    throw new Error('Control window is not ready for CorrLinks panel');
  }
  setActiveCorrSlot('loop');
  hideAccountsCorrView();
  if (corrAdapter && liveWebContents(corrView)) {
    ensureVisibleCorrBounds(corrBounds.width >= 8 ? corrBounds : preferredLivePaneBounds());
    return corrAdapter;
  }
  corrAdapter = null;
  corrView = null;
  corrPanelGeneration += 1;
  corrView = createCorrWebContentsView();
  corrView.webContents.on('did-navigate', (_event, url) => {
    setStatus({ url });
  });
  corrView.webContents.on('did-navigate-in-page', (_event, url) => {
    setStatus({ url });
  });
  corrView.webContents.on('destroyed', () => {
    corrView = null;
    corrAdapter = null;
  });
  ensureVisibleCorrBounds(corrBounds.width >= 8 ? corrBounds : preferredLivePaneBounds());
  corrAdapter = makeCorrAdapter(
    () => liveWebContents(corrView),
    () => setCorrBounds({ ...corrBounds, slot: 'loop' })
  );
  return corrAdapter;
}

function getOrCreateWindow() {
  if (activeCorrSlot === 'accounts') return getOrCreateAccountsWindow();
  return getOrCreateLoopWindow();
}

async function inspectPage(win) {
  return runPageScript(
    win,
    `(() => {
      function isVisible(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return (
          r.width > 0 &&
          r.height > 0 &&
          style.visibility !== 'hidden' &&
          style.display !== 'none' &&
          style.opacity !== '0'
        );
      }
      function visibleMatch(selectors) {
        for (const sel of selectors) {
          try {
            const el = document.querySelector(sel);
            if (el && isVisible(el)) return el;
          } catch (_) {}
        }
        return null;
      }
      function presentMatch(selectors) {
        for (const sel of selectors) {
          try {
            const el = document.querySelector(sel);
            if (el && !el.disabled && el.type !== 'hidden') return el;
          } catch (_) {}
        }
        return null;
      }
      const text = (document.body && document.body.innerText) ? document.body.innerText : '';
      const lower = text.toLowerCase();
      const emailSelectors = [
        'input[type="email"]',
        '#textbox_0',
        'input[name="email" i]',
        'input[name="username" i]',
      ];
      const passwordSelectors = ['input[type="password"]', '#textbox_1', 'input[name="password" i]'];
      const emailEl = visibleMatch(emailSelectors) || presentMatch(emailSelectors);
      const passwordEl =
        visibleMatch(passwordSelectors) ||
        presentMatch(passwordSelectors) ||
        [...document.querySelectorAll('input')].find((el) => {
          if (!el || el.disabled || el.type === 'hidden' || el.type === 'checkbox') return false;
          const labelish = [
            el.getAttribute('aria-label') || '',
            el.placeholder || '',
            el.name || '',
            el.id || '',
          ]
            .join(' ')
            .toLowerCase();
          return /password|passwd|textbox_1/.test(labelish);
        });
      const hasPassword = !!passwordEl;
      const hasEmail = !!emailEl;
      const alreadyLoggedIn = /already logged in/i.test(lower) && !hasPassword;
      return {
        url: location.href,
        title: document.title || '',
        hasPassword,
        hasEmail,
        hasLoginForm: hasPassword && hasEmail && !alreadyLoggedIn,
        alreadyLoggedIn,
        isCloudflare:
          /just a moment|checking your browser|cf-browser-verification|attention required|enable javascript and cookies/i.test(
            lower + ' ' + (document.title || '')
          ) || !!document.querySelector('#challenge-running, #cf-challenge-running, .cf-browser-verification'),
        hasCaptcha: /captcha|recaptcha|hcaptcha|verify you are human/.test(lower),
        hasMfa: /two-factor|verification code|authenticate your|one-time/.test(lower),
        snippet: text.replace(/\\s+/g, ' ').trim().slice(0, 180),
      };
    })()`,
    { retries: 2, delayMs: 150 }
  );
}

async function waitForLoginForm(win, timeoutMs = 60000, { pollMs = 45 } = {}) {
  const budget = Math.max(2000, Number(timeoutMs) || 60000);
  const tick = Math.max(15, Number(pollMs) || 45);
  return withTimeoutFallback(
    (async () => {
      const started = Date.now();
      let sawCloudflare = false;
      let ticks = 0;

      while (Date.now() - started < budget) {
        try {
          // Hot path: inspect only. Full detectAlreadyLoggedIn was doubling every poll.
          const info = await inspectPage(win);
          if (info.alreadyLoggedIn && !info.hasLoginForm) {
            const existing =
              ticks === 0 || ticks % 8 === 0
                ? await detectAlreadyLoggedIn(win).catch(() => null)
                : null;
            return {
              ok: false,
              alreadyLoggedIn: true,
              email: existing?.email || null,
              info: existing || info,
              message: `Already logged in${existing?.email ? ` as ${existing.email}` : ''} — need force logout`,
            };
          }
          setStatus({
            url: info.url,
            message: info.isCloudflare
              ? 'Waiting for Cloudflare / bot check…'
              : info.hasLoginForm
                ? 'Login form detected'
                : `Waiting for login form… (${info.title || 'loading'})`,
          });

          if (info.hasLoginForm) {
            return { ok: true, info };
          }

          if (info.isCloudflare || info.hasCaptcha) {
            sawCloudflare = true;
            setStatus({
              state: 'manual',
              message: 'CorrLinks Cloudflare/CAPTCHA challenge — complete it in the window if prompted',
              url: info.url,
            });
          }
        } catch (_) {
          // ignore mid-navigation
        }

        ticks += 1;
        await new Promise((r) => setTimeout(r, tick));
      }

      const finalInfo = await inspectPage(win).catch(() => null);
      const leftover = await detectAlreadyLoggedIn(win).catch(() => null);
      if (
        (leftover?.already && !leftover?.hasLoginFields) ||
        (finalInfo?.alreadyLoggedIn && !finalInfo?.hasLoginForm)
      ) {
        const who = leftover?.email || null;
        return {
          ok: false,
          alreadyLoggedIn: true,
          email: who,
          info: leftover || finalInfo,
          message: `Already logged in${who ? ` as ${who}` : ''} — need force logout`,
        };
      }
      return {
        ok: false,
        pendingManual: sawCloudflare,
        info: finalInfo,
        message: sawCloudflare
          ? 'Timed out while Cloudflare/CAPTCHA was showing — complete it manually, then retry login'
          : 'Timed out waiting for CorrLinks login form',
      };
    })(),
    budget + 2500,
    {
      ok: false,
      pendingManual: false,
      info: null,
      message: 'Timed out waiting for CorrLinks login form',
    }
  );
}

function clickAt(win, x, y) {
  const point = { x: Math.round(x), y: Math.round(y) };
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
  win.webContents.sendInputEvent({
    type: 'mouseDown',
    ...point,
    button: 'left',
    clickCount: 1,
  });
  win.webContents.sendInputEvent({
    type: 'mouseUp',
    ...point,
    button: 'left',
    clickCount: 1,
  });
}

async function withDebugger(win, fn, { timeoutMs = 6000 } = {}) {
  const wc = win.webContents;
  if (!wc || wc.isDestroyed?.()) {
    throw new Error('CorrLinks webContents unavailable for debugger');
  }
  const attachedHere = !wc.debugger.isAttached();
  try {
    if (attachedHere) {
      wc.debugger.attach('1.3');
    }
    // Intel macOS can hang forever inside CDP sendCommand — always budget the session.
    return await withTimeout(fn(wc), Math.max(1500, Number(timeoutMs) || 6000), 'debugger session timeout');
  } finally {
    if (attachedHere) {
      try {
        wc.debugger.detach();
      } catch (_) {}
    }
  }
}

/** Keep CDP attached across a multi-step fill — attach/detach churn fails often on Intel macOS. */
async function withDebuggerSession(win, fn) {
  return withDebugger(win, fn, { timeoutMs: 10000 });
}

/** Intel macOS (x64): CDP Input.insertText often never types into Syncfusion — prefer DOM/EJ2. */
const IS_INTEL_MAC = process.platform === 'darwin' && process.arch === 'x64';

/** Unlock Syncfusion TextBoxes without leaving empty focused fields (avoids "required" errors). */
async function awakenLoginFields(win) {
  const wc = getLiveWebContents(win);
  if (!wc) return null;
  return wc
    .executeJavaScript(
      `(() => {
        ${loginDomHelpersScript()}
        const email = findEmailInput();
        const pass = findPasswordInput();
        // Unlock both, but never focus/click password first — that leaves "Password is required"
        // and steals the next insertText into the wrong box.
        for (const el of [email, pass]) {
          if (!el) continue;
          try {
            const inst = resolveEj2(el);
            if (inst) {
              try { inst.enabled = true; } catch (_) {}
              try { inst.readonly = false; } catch (_) {}
            }
          } catch (_) {}
          try { el.removeAttribute('readonly'); el.readOnly = false; } catch (_) {}
          try { el.disabled = false; } catch (_) {}
        }
        if (email) {
          try {
            const inst = resolveEj2(email);
            if (inst && typeof inst.focusIn === 'function') inst.focusIn();
          } catch (_) {}
          try { email.focus({ preventScroll: true }); } catch (_) { try { email.focus(); } catch (_) {} }
        }
        return snapshotFields();
      })()`,
      true
    )
    .catch(() => null);
}

/** Native per-field insert without CDP (Intel-safe fallback). */
async function typeViaNativeOnly(win, which, text) {
  const focusInfo = await focusLoginField(win, which);
  if (!focusInfo?.ok) return focusInfo;
  if (which === 'password' && focusInfo.id && /textbox_0|email|user/i.test(String(focusInfo.id))) {
    return { ok: false, reason: 'password-focused-email', ...focusInfo };
  }
  try {
    nativeInsertIntoFocused(win, String(text ?? ''));
  } catch (_) {}
  await win.webContents
    .executeJavaScript(
      `(() => {
        ${loginDomHelpersScript()}
        const el = ${which === 'password' ? 'findPasswordInput()' : 'findEmailInput()'};
        if (!el) return { ok: false };
        applyValue(el, ${JSON.stringify(String(text ?? ''))}, {
          commit: ${which === 'email' ? 'true' : 'false'},
        });
        return { ok: true, ...snapshotFields() };
      })()`,
      true
    )
    .catch(() => null);
  return { ok: true, ...focusInfo, snap: await readLoginCredentials(win) };
}

function fieldValueFromSnap(snap, which) {
  if (!snap) return '';
  if (which === 'password') return String(snap.passwordEj || snap.password || '');
  return String(snap.emailEj || snap.email || '');
}

function fieldLooksFilled(got, want) {
  const w = String(want ?? '');
  const g = String(got ?? '');
  if (!w) return false;
  if (g === w) return true;
  // Password fields may mask; length match is acceptable when non-empty.
  return g.length === w.length && g.length > 0;
}

/**
 * Write one value into exactly one login field (email OR password).
 * Order: focus target → mouse click → Electron insertText (trusted) → EJ2 setProperties.
 * Never undirected clipboard paste (Meta+V dumps email into password when focus is wrong).
 */
async function fillOneLoginField(win, which, text) {
  const want = String(text ?? '');
  const isPassword = which === 'password';
  const commit = which === 'email';
  const wc = getLiveWebContents(win);
  if (!wc) return { ok: false, reason: 'panel-closed', snap: null };

  focusCorrPanel(win);

  // Prep: unlock, focusIn, return geometry for a real mouse click.
  const prep = await wc
    .executeJavaScript(
      `(() => {
        ${loginDomHelpersScript()}
        const emailEl = findEmailInput();
        const passEl = findPasswordInput();
        const el = ${isPassword ? 'passEl' : 'emailEl'};
        if (!el) return { ok: false, reason: 'missing' };
        if (${isPassword ? 'true' : 'false'} && emailEl && el === emailEl) {
          return { ok: false, reason: 'password-is-email' };
        }
        if (${isPassword ? 'false' : 'true'} && passEl && el === passEl) {
          return { ok: false, reason: 'email-is-password' };
        }
        const other = ${isPassword ? 'emailEl' : 'passEl'};
        if (other && other !== el) {
          const otherVal = String(other.value || ej2Value(other) || '');
          if (otherVal === ${JSON.stringify(want)} || (${isPassword ? 'false' : 'true'} && /@/.test(otherVal) && otherVal === ${JSON.stringify(want)})) {
            applyValue(other, '', { commit: false });
          }
          if (${isPassword ? 'false' : 'true'} && /@/.test(otherVal)) {
            applyValue(other, '', { commit: false });
          }
        }
        const inst = resolveEj2(el);
        try { if (inst && typeof inst.focusIn === 'function') inst.focusIn(); } catch (_) {}
        try { el.removeAttribute('readonly'); el.readOnly = false; el.disabled = false; } catch (_) {}
        try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
        try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
        const r = el.getBoundingClientRect();
        return {
          ok: true,
          id: el.id || null,
          type: el.type || null,
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
          w: r.width,
          h: r.height,
          focused: activeIs(el),
          hasEj2: !!inst,
          ...snapshotFields(),
        };
      })()`,
      true
    )
    .catch(() => null);

  if (!prep?.ok) {
    return { ok: false, reason: prep?.reason || 'missing', snap: await readLoginCredentials(win) };
  }

  // Physical click arms Syncfusion float/readonly; JS focus alone is often ignored.
  if (prep.w >= 2 && prep.h >= 2 && Number.isFinite(prep.x) && Number.isFinite(prep.y)) {
    try {
      clickAt(win, prep.x, prep.y);
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 40));
  }

  const focusedOk = await wc
    .executeJavaScript(
      `(() => {
        ${loginDomHelpersScript()}
        const el = ${isPassword ? 'findPasswordInput()' : 'findEmailInput()'};
        if (!el) return false;
        try {
          const inst = resolveEj2(el);
          if (inst && typeof inst.focusIn === 'function') inst.focusIn();
        } catch (_) {}
        try { el.removeAttribute('readonly'); el.readOnly = false; } catch (_) {}
        try { el.focus({ preventScroll: true }); } catch (_) {}
        try { el.select(); } catch (_) {}
        return activeIs(el);
      })()`,
      true
    )
    .catch(() => false);

  if (focusedOk) {
    try {
      nativeInsertIntoFocused(win, want);
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 50));
  }

  let snap = await readLoginCredentials(win);
  if (fieldLooksFilled(fieldValueFromSnap(snap, which), want)) {
    if (which === 'email') {
      // Scrub email that landed in password.
      await wc
        .executeJavaScript(
          `(() => {
            ${loginDomHelpersScript()}
            const pass = findPasswordInput();
            const email = findEmailInput();
            if (!pass || pass === email) return snapshotFields();
            const pv = String(pass.value || ej2Value(pass) || '');
            if (pv === ${JSON.stringify(want)} || /@/.test(pv)) applyValue(pass, '', { commit: false });
            return snapshotFields();
          })()`,
          true
        )
        .catch(() => null);
      snap = await readLoginCredentials(win);
    }
    return { ok: true, snap };
  }

  // EJ2/DOM bind on the exact element (setProperties + native setter).
  await wc
    .executeJavaScript(
      `(() => {
        ${loginDomHelpersScript()}
        const emailEl = findEmailInput();
        const passEl = findPasswordInput();
        const el = ${isPassword ? 'passEl' : 'emailEl'};
        if (!el) return { ok: false, ...snapshotFields() };
        applyValue(el, ${JSON.stringify(want)}, { commit: ${commit ? 'true' : 'false'} });
        if (${isPassword ? 'false' : 'true'} && passEl && passEl !== el) {
          const pv = String(passEl.value || ej2Value(passEl) || '');
          if (pv === ${JSON.stringify(want)} || /@/.test(pv)) applyValue(passEl, '', { commit: false });
        }
        return { ok: true, ...snapshotFields() };
      })()`,
      true
    )
    .catch(() => null);

  snap = await readLoginCredentials(win);
  if (fieldLooksFilled(fieldValueFromSnap(snap, which), want)) {
    return { ok: true, snap };
  }

  // Last resort: re-focus + char insert (still only while target is active).
  const refocus = await focusLoginField(win, which);
  if (
    refocus?.ok &&
    !(isPassword && /textbox_0|email|user/i.test(String(refocus.id || ''))) &&
    !(which === 'email' && (refocus.type === 'password' || /textbox_1|password/i.test(String(refocus.id || ''))))
  ) {
    const stillFocused = await wc
      .executeJavaScript(
        `(() => {
          ${loginDomHelpersScript()}
          const el = ${isPassword ? 'findPasswordInput()' : 'findEmailInput()'};
          if (!el) return false;
          try { el.focus({ preventScroll: true }); } catch (_) {}
          return activeIs(el);
        })()`,
        true
      )
      .catch(() => false);
    if (stillFocused) {
      try {
        nativeInsertIntoFocused(win, want);
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  // Final EJ2 push regardless of focus.
  await wc
    .executeJavaScript(
      `(() => {
        ${loginDomHelpersScript()}
        const el = ${isPassword ? 'findPasswordInput()' : 'findEmailInput()'};
        if (!el) return snapshotFields();
        applyValue(el, ${JSON.stringify(want)}, {
          commit: ${commit ? 'true' : 'false'},
          slow: true,
        });
        return snapshotFields();
      })()`,
      true
    )
    .catch(() => null);

  snap = await readLoginCredentials(win);
  return {
    ok: fieldLooksFilled(fieldValueFromSnap(snap, which), want),
    snap,
  };
}

function focusCorrPanel(win) {
  try {
    ensureVisibleCorrBounds(corrBounds);
  } catch (_) {}
  try {
    if (hostWindow && !hostWindow.isDestroyed()) hostWindow.focus();
  } catch (_) {}
  try {
    win?.focus?.();
  } catch (_) {}
  try {
    win?.webContents?.focus?.();
  } catch (_) {}
}

async function cdpClickAt(wc, x, y) {
  const point = { x: Math.round(x), y: Math.round(y) };
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: point.x,
    y: point.y,
    buttons: 0,
  });
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
}

/** CDP trusted mouse click (better for Syncfusion than sendInputEvent alone). */
async function cdpClick(win, x, y) {
  await withDebugger(win, async (wc) => cdpClickAt(wc, x, y));
}

async function cdpSelectAllAndInsert(wc, text) {
  const modifier = process.platform === 'darwin' ? 4 : 2; // Meta on macOS, Ctrl elsewhere
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
    type: 'keyDown',
    modifiers: modifier,
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
  });
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
    type: 'keyUp',
    modifiers: modifier,
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
  });
  await wc.debugger.sendCommand('Input.insertText', { text: String(text ?? '') });
}

async function cdpTypeIntoFocused(win, text) {
  await withDebugger(win, async (wc) => cdpSelectAllAndInsert(wc, text));
}

/** Native Electron insert into the focused field (used when CDP is unreliable). */
function nativeInsertIntoFocused(win, text) {
  const wc = getLiveWebContents(win) || win?.webContents;
  if (!wc || wc.isDestroyed?.()) return;
  const value = String(text ?? '');
  const cmd = process.platform === 'darwin';
  // Preparing overlay steals OS focus — re-assert before every insert.
  try {
    focusCorrPanel(win);
  } catch (_) {}
  try {
    wc.focus();
  } catch (_) {}
  // Select-all then replace with trusted insertText (Angular/Syncfusion listen to this).
  try {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: cmd ? ['meta'] : ['control'] });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: cmd ? ['meta'] : ['control'] });
  } catch (_) {}
  try {
    if (typeof wc.insertText === 'function') {
      wc.insertText(value);
      return;
    }
  } catch (_) {}
  try {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
  } catch (_) {}
  for (const ch of value) {
    try {
      wc.sendInputEvent({ type: 'char', keyCode: ch });
    } catch (_) {}
  }
}

/** Shared in-page helpers for CorrLinks Syncfusion/Angular login inputs. */
function loginDomHelpersScript() {
  return `
    function isVisible(el) {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return (
        r.width > 0 &&
        r.height > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        style.opacity !== '0'
      );
    }
    function firstVisible(selectors) {
      for (const sel of selectors) {
        try {
          const nodes = document.querySelectorAll(sel);
          for (const el of nodes) {
            // Syncfusion TextBox often keeps the <input> readonly until focusIn —
            // do NOT skip readonly here or Intel/mac probes never find fields.
            if (isVisible(el) && !el.disabled) return el;
          }
        } catch (_) {}
      }
      return null;
    }
    // Off-screen / parked probes: Syncfusion may leave opacity 0 or 0×0 until paint.
    // Still accept real login inputs so password is not reported missing.
    function firstPresent(selectors) {
      for (const sel of selectors) {
        try {
          const nodes = document.querySelectorAll(sel);
          for (const el of nodes) {
            if (!el || el.disabled) continue;
            if (el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio') continue;
            return el;
          }
        } catch (_) {}
      }
      return null;
    }
    function isTextBoxInstance(inst, el) {
      if (!inst) return false;
      let name = '';
      try { name = String(inst.getModuleName?.() || '').toLowerCase(); } catch (_) {}
      if (!name) {
        try { name = String(inst.constructor?.name || '').toLowerCase(); } catch (_) {}
      }
      // Reject known non-input controls (Dialog/Form/Grid) even if they sit above the field.
      if (name && /dialog|formvalidator|grid|dropdown|button|toast|sidebar|listview/.test(name)) {
        return false;
      }
      if (inst.element && el) {
        try {
          if (inst.element === el) return true;
          if (inst.element.contains && inst.element.contains(el)) return true;
          if (el.contains && el.contains(inst.element)) return true;
        } catch (_) {}
        // Element exists but does not wrap this input — wrong sibling/parent control.
        return false;
      }
      // No element link: only accept if the instance is attached directly on this input.
      return !!(el && el.ej2_instances && el.ej2_instances.indexOf(inst) >= 0);
    }
    function pickEj2(el) {
      if (!el) return null;
      const list = el.ej2_instances;
      if (Array.isArray(list) && list.length) {
        const hit = list.find((inst) => isTextBoxInstance(inst, el));
        if (hit) return hit;
        // Diagnose-proven fallback: Syncfusion TextBox is usually instances[0] on #textbox_*.
        const first = list[0];
        let name = '';
        try { name = String(first?.getModuleName?.() || first?.constructor?.name || '').toLowerCase(); } catch (_) {}
        if (first && (!name || /textbox|input|masked/.test(name)) && !/dialog|formvalidator|grid|button/.test(name)) {
          return first;
        }
      }
      return null;
    }
    function resolveEj2(el) {
      if (!el) return null;
      const direct = pickEj2(el);
      if (direct) return direct;
      // Official Syncfusion lookup — more reliable than walking sibling ej2_instances.
      try {
        if (window.ej && window.ej.inputs && window.ej.inputs.TextBox && typeof window.ej.inputs.TextBox.getInstance === 'function') {
          const hit = window.ej.inputs.TextBox.getInstance(el);
          if (hit) return hit;
        }
      } catch (_) {}
      try {
        if (window.ej && window.ej.base && typeof window.ej.base.getComponent === 'function') {
          const hit = window.ej.base.getComponent(el, 'textbox') || window.ej.base.getComponent(el, 'TextBox');
          if (hit) return hit;
        }
      } catch (_) {}
      // Prefer the nearest Syncfusion TextBox wrapper — do NOT walk into form/dialog parents.
      try {
        const host = el.closest && el.closest('ejs-textbox, .e-control-wrapper.e-textbox, .e-float-input, .e-input-group');
        const fromHost = host && pickEj2(host);
        if (fromHost) return fromHost;
        if (host) {
          try {
            if (window.ej && window.ej.inputs && window.ej.inputs.TextBox && typeof window.ej.inputs.TextBox.getInstance === 'function') {
              const hit = window.ej.inputs.TextBox.getInstance(host);
              if (hit) return hit;
            }
          } catch (_) {}
          let p = host;
          for (let i = 0; i < 3 && p; i += 1, p = p.parentElement) {
            const hit = pickEj2(p);
            if (hit) return hit;
          }
        }
      } catch (_) {}
      let p = el.parentElement;
      for (let i = 0; i < 4 && p; i += 1, p = p.parentElement) {
        const hit = pickEj2(p);
        if (hit) return hit;
        // Stop at another input's wrapper so we never steal the sibling field's instance.
        try {
          if (p.querySelector && p !== el.parentElement) {
            const other = p.querySelector('input');
            if (other && other !== el) break;
          }
        } catch (_) {}
      }
      return null;
    }
    function ej2Value(el) {
      const inst = resolveEj2(el);
      if (!inst) return '';
      const v = inst.value;
      return v == null ? '' : String(v);
    }
    function findEmailInput() {
      let el =
        firstVisible(${JSON.stringify(CORRLINKS.emailSelectors)}) ||
        firstPresent(${JSON.stringify(CORRLINKS.emailSelectors)});
      if (el) return el;
      // Float-label / remounted Syncfusion: match by label text, then first text-like input.
      try {
        el = [...document.querySelectorAll('input')].find((input) => {
          if (!input || input.disabled || input.type === 'hidden' || input.type === 'checkbox') return false;
          if (input.type === 'password') return false;
          const labelish = [
            input.getAttribute('aria-label') || '',
            input.placeholder || '',
            input.name || '',
            input.id || '',
            input.getAttribute('autocomplete') || '',
          ]
            .join(' ')
            .toLowerCase();
          if (/email|user|login|textbox_0|username/.test(labelish)) return true;
          try {
            const wrap = input.closest('ejs-textbox, .e-float-input, .e-input-group, .e-control-wrapper');
            const labelText = String(wrap?.textContent || '').toLowerCase();
            if (/email/.test(labelText) && !/password/.test(labelText)) return true;
          } catch (_) {}
          return false;
        }) || null;
        if (el) return el;
        const inputs = [...document.querySelectorAll('input')].filter((input) => {
          if (!input || input.disabled || input.type === 'hidden' || input.type === 'checkbox') return false;
          return !input.type || /^(text|email|tel|search)$/i.test(input.type);
        });
        if (inputs.length) return inputs[0];
      } catch (_) {}
      return null;
    }
    function findPasswordInput() {
      const emailEl = findEmailInput();
      const rejectEmail = (el) => el && emailEl && el === emailEl;
      let el =
        firstVisible(${JSON.stringify(CORRLINKS.passwordSelectors)}) ||
        firstPresent(${JSON.stringify(CORRLINKS.passwordSelectors)});
      if (el && !rejectEmail(el)) return el;
      // Show-password toggle can turn type=password into type=text.
      el =
        firstVisible(['#textbox_1', 'input[name="textbox_1"]']) ||
        firstPresent(['#textbox_1', 'input[name="textbox_1"]', 'input[type="password"]']) ||
        [...document.querySelectorAll('input')].find((input) => {
          if (!input || input.disabled || input.type === 'hidden' || input.type === 'checkbox') {
            return false;
          }
          if (rejectEmail(input)) return false;
          const labelish = [
            input.getAttribute('aria-label') || '',
            input.placeholder || '',
            input.name || '',
            input.id || '',
            input.getAttribute('autocomplete') || '',
          ]
            .join(' ')
            .toLowerCase();
          if (/password|passwd|textbox_1|current-password/.test(labelish)) return true;
          // Floating label: <label>Password</label> near the input.
          try {
            const wrap = input.closest('ejs-textbox, .e-float-input, .e-input-group, .e-control-wrapper');
            const labelText = String(wrap?.textContent || '').toLowerCase();
            if (/password/.test(labelText) && !/email/.test(labelText)) return true;
          } catch (_) {}
          return false;
        }) ||
        null;
      if (el && !rejectEmail(el)) return el;
      // Last resort: second text-like input on the login form (email is usually first).
      try {
        const inputs = [...document.querySelectorAll('input')].filter((input) => {
          if (!input || input.disabled || input.type === 'hidden' || input.type === 'checkbox') {
            return false;
          }
          if (rejectEmail(input)) return false;
          return !input.type || /^(text|email|password|tel|search)$/i.test(input.type);
        });
        if (emailEl && inputs.length >= 2) {
          const idx = inputs.indexOf(emailEl);
          const candidate = idx >= 0 ? inputs[idx + 1] : inputs[1];
          if (candidate && !rejectEmail(candidate)) return candidate;
        }
        if (!emailEl && inputs.length >= 2) return inputs[1];
      } catch (_) {}
      return null;
    }
    function activeIs(el) {
      try {
        const a = document.activeElement;
        if (!a || !el) return false;
        if (a === el) return true;
        if (el.contains && el.contains(a)) return true;
        if (a.contains && a.contains(el)) return true;
        return false;
      } catch (_) {
        return false;
      }
    }
    function insertOnlyIfFocused(el, value) {
      if (!el || !activeIs(el)) return false;
      try {
        el.select();
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, value);
        return activeIs(el);
      } catch (_) {
        return false;
      }
    }
    function fieldRect(el) {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        w: r.width,
        h: r.height,
        readOnly: !!el.readOnly,
        disabled: !!el.disabled,
      };
    }
    function snapshotFields() {
      const emailInput = findEmailInput();
      const passwordInput = findPasswordInput();
      const emailVal = emailInput ? (emailInput.value || '') : '';
      const passVal = passwordInput ? (passwordInput.value || '') : '';
      const emailEj = emailInput ? ej2Value(emailInput) : '';
      const passwordEj = passwordInput ? ej2Value(passwordInput) : '';
      return {
        emailInput: !!emailInput,
        passwordInput: !!passwordInput,
        // Ready = visible + enabled. readonly is OK (Syncfusion default).
        emailReady: !!(emailInput && !emailInput.disabled),
        passwordReady: !!(passwordInput && !passwordInput.disabled),
        emailEjReady: !!(emailInput && resolveEj2(emailInput)),
        passwordEjReady: !!(passwordInput && resolveEj2(passwordInput)),
        email: emailVal,
        password: passVal,
        emailEj,
        passwordEj,
        emailMark: emailInput ? Number(emailInput.getAttribute('data-is-len') || 0) : 0,
        passwordMark: passwordInput ? Number(passwordInput.getAttribute('data-is-len') || 0) : 0,
        emailRect: fieldRect(emailInput),
        passwordRect: fieldRect(passwordInput),
      };
    }
    function setNativeValue(el, value) {
      const proto = window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, value);
      else el.value = value;
      try { el.setAttribute('value', value); } catch (_) {}
      try { el.setAttribute('data-is-len', String((value || '').length)); } catch (_) {}
    }
    function fireInputEvents(el, value, data) {
      try {
        el.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            composed: true,
            data: data == null ? value : data,
            inputType: 'insertText',
          })
        );
      } catch (_) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      try { el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true })); } catch (_) {}
    }
    function applyValue(el, value, opts) {
      if (!el) return false;
      const commit = !!(opts && opts.commit);
      const slow = !!(opts && opts.slow);
      const want = value == null ? '' : String(value);
      const inst = resolveEj2(el);
      try { if (inst && typeof inst.focusIn === 'function') inst.focusIn(); } catch (_) {}
      try { el.removeAttribute('readonly'); el.readOnly = false; } catch (_) {}
      try { el.disabled = false; } catch (_) {}
      if (inst) {
        try { inst.enabled = true; } catch (_) {}
        try { inst.readonly = false; } catch (_) {}
      }
      try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
      try { el.select(); } catch (_) {}

      const pushInst = (v) => {
        if (!inst) return;
        try { inst.enabled = true; } catch (_) {}
        try { inst.readonly = false; } catch (_) {}
        // setProperties updates EJ2 + notifies Angular binders more reliably than value=.
        try {
          if (typeof inst.setProperties === 'function') {
            inst.setProperties({ value: v, readonly: false, enabled: true }, true);
          }
        } catch (_) {}
        try { inst.value = v; } catch (_) {}
        try {
          if (inst.properties && typeof inst.properties === 'object') inst.properties.value = v;
        } catch (_) {}
        try {
          const proto = window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (inst.element && setter) setter.call(inst.element, v);
        } catch (_) {}
        try { if (typeof inst.dataBind === 'function') inst.dataBind(); } catch (_) {}
        try {
          if (typeof inst.trigger === 'function') {
            inst.trigger('input', { value: v });
            inst.trigger('change', { value: v });
          }
        } catch (_) {}
      };

      // Single synchronous write — clear+event gaps let Angular CD wipe the field.
      if (slow && want) {
        let built = '';
        for (const ch of want) {
          built += ch;
          setNativeValue(el, built);
          pushInst(built);
          fireInputEvents(el, built, ch);
        }
      } else {
        setNativeValue(el, want);
        pushInst(want);
        fireInputEvents(el, want, want);
        // Only execCommand when THIS element is focused — bare selectAll/insertText
        // can wipe a good native write when focus is on password/body.
        if (want && activeIs(el)) {
          try {
            el.select();
            document.execCommand('selectAll', false, null);
            document.execCommand('insertText', false, want);
          } catch (_) {}
          // Re-assert after insertText — a failed insert leaves an empty selection wipe.
          const after = String(el.value || ej2Value(el) || '');
          if (after !== want && after.length !== want.length) {
            setNativeValue(el, want);
            pushInst(want);
            fireInputEvents(el, want, want);
          }
        }
      }

      const stuck = String(el.value || ej2Value(el) || '') === want ||
        (want.length > 0 && String(el.value || '').length === want.length);
      // Only blur/commit when the value actually stuck — otherwise Angular resets to ''.
      if (commit && stuck) {
        try { if (inst && typeof inst.focusOut === 'function') inst.focusOut(); } catch (_) {}
        try { el.dispatchEvent(new Event('blur', { bubbles: true })); } catch (_) {}
        try { el.blur(); } catch (_) {}
      }
      return stuck || !want;
    }
  `;
}

function loginFieldScript() {
  return `(() => {
    ${loginDomHelpersScript()}
    return snapshotFields();
  })()`;
}

async function waitForLoginControlsReady(win, timeoutMs = 5000) {
  const budget = Math.max(400, Number(timeoutMs) || 5000);
  const started = Date.now();
  let last = null;
  while (Date.now() - started < budget) {
    last = await win.webContents.executeJavaScript(loginFieldScript(), true).catch(() => null);
    if (last?.emailReady && last?.passwordReady) {
      // Prefer EJ2, but do not burn probe budget waiting — fill as soon as inputs exist.
      if (last.emailEjReady && last.passwordEjReady) {
        return { ok: true, ready: last, ej2: true };
      }
      if (Date.now() - started > Math.min(1200, budget * 0.35)) {
        return { ok: true, ready: last, ej2: false };
      }
    }
    await new Promise((r) => setTimeout(r, 70));
  }
  if (last?.emailReady && last?.passwordReady) {
    return { ok: true, ready: last, ej2: !!(last.emailEjReady && last.passwordEjReady), timedOut: true };
  }
  return { ok: false, ready: last, timedOut: true };
}

async function focusLoginField(win, which) {
  return runPageScript(
    win,
    `(() => {
      ${loginDomHelpersScript()}
      const emailEl = findEmailInput();
      const passEl = findPasswordInput();
      const el = ${which === 'password' ? 'passEl' : 'emailEl'};
      if (!el) return { ok: false, reason: 'missing' };
      if (${which === 'password' ? 'true' : 'false'} && emailEl && el === emailEl) {
        return { ok: false, reason: 'password-is-email' };
      }
      if (${which === 'password' ? 'false' : 'true'} && (el.type === 'password' || (passEl && el === passEl))) {
        return { ok: false, reason: 'email-is-password' };
      }
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const inst = resolveEj2(el);
      try { if (inst && typeof inst.focusIn === 'function') inst.focusIn(); } catch (_) {}
      try { el.removeAttribute('readonly'); el.readOnly = false; } catch (_) {}
      try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
      try { el.click(); } catch (_) {}
      try { el.select(); } catch (_) {}
      if (!activeIs(el)) {
        try { el.focus(); } catch (_) {}
      }
      // Refuse if focus landed on the wrong sibling control.
      if (!activeIs(el)) {
        return { ok: false, reason: 'focus-missed', id: el.id || null, type: el.type || null };
      }
      const r = el.getBoundingClientRect();
      return {
        ok: true,
        id: el.id || null,
        type: el.type || null,
        name: el.name || null,
        ej2: !!inst,
        focused: true,
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        readOnly: !!el.readOnly,
        distinct: !(emailEl && passEl && emailEl === passEl),
      };
    })()`
  );
}

async function syncEj2LoginFields(win, email, password, { slow = false } = {}) {
  const wc = getLiveWebContents(win);
  if (!wc) return { ok: false, reason: 'panel-closed' };
  return wc.executeJavaScript(
    `(() => {
      ${loginDomHelpersScript()}
      const emailWant = ${JSON.stringify(email)};
      const passWant = ${JSON.stringify(password)};
      const slow = ${slow ? 'true' : 'false'};
      const emailInput = findEmailInput();
      let passwordInput = findPasswordInput();
      if (!emailInput) {
        return { ok: false, reason: 'missing-email', ...snapshotFields() };
      }
      // Email first — commit so Syncfusion keeps it.
      applyValue(emailInput, emailWant, { commit: true, slow });
      try {
        emailInput.focus({ preventScroll: true });
        insertOnlyIfFocused(emailInput, emailWant);
        applyValue(emailInput, emailWant, { commit: true });
      } catch (_) {}

      // Re-find password after email focusOut (Angular may remount the second TextBox).
      passwordInput = findPasswordInput();
      if (!passwordInput || passwordInput === findEmailInput()) {
        return { ok: false, reason: 'missing-password', ...snapshotFields() };
      }
      applyValue(passwordInput, passWant, { commit: false, slow });
      try {
        passwordInput.focus({ preventScroll: true });
        insertOnlyIfFocused(passwordInput, passWant);
        applyValue(passwordInput, passWant, { commit: false, slow });
      } catch (_) {}

      // If password typing leaked into email, restore email then re-assert password.
      const emailNow = findEmailInput();
      if (emailNow) {
        const gotEmail = String(emailNow.value || ej2Value(emailNow) || '');
        if (gotEmail !== emailWant) {
          applyValue(emailNow, emailWant, { commit: true });
        }
      }
      const passNow = findPasswordInput();
      if (passNow && passNow !== findEmailInput()) {
        const gotPass = String(passNow.value || ej2Value(passNow) || '');
        const mark = Number(passNow.getAttribute('data-is-len') || 0);
        if (gotPass !== passWant && gotPass.length !== passWant.length && mark !== passWant.length) {
          applyValue(passNow, passWant, { commit: false, slow: true });
        }
      }
      return { ok: true, ...snapshotFields() };
    })()`,
    true
  );
}

function credentialsMatch(snapshot, email, password) {
  if (!snapshot) return false;
  const wantEmail = String(email || '');
  const wantPassword = String(password || '');
  const gotEmail = String(snapshot.emailEj || snapshot.email || '');
  const gotPassword = String(snapshot.passwordEj || snapshot.password || '');
  if (!(wantEmail.length > 0 && wantPassword.length > 0)) return false;
  // Require a real email string in the control — never trust fill "marks" alone
  // (that caused Login clicks on empty forms → "Email/Password is required").
  if (gotEmail !== wantEmail) return false;
  if (gotPassword === wantPassword) return true;
  const nativePass = String(snapshot.password || '');
  if (nativePass.length === wantPassword.length && nativePass.length > 0) {
    return true;
  }
  if (gotPassword.length === wantPassword.length && gotPassword.length > 0) {
    return true;
  }
  return false;
}

async function readLoginCredentials(win) {
  const wc = getLiveWebContents(win);
  if (!wc) return null;
  return wc.executeJavaScript(loginFieldScript(), true).catch(() => null);
}

async function locateLoginButton(win) {
  const wc = getLiveWebContents(win);
  if (!wc) return null;
  return wc
    .executeJavaScript(
      `(() => {
        const submitSelectors = ${JSON.stringify(CORRLINKS.submitSelectors)};
        function firstMatch(selectors) {
          for (const sel of selectors) {
            try {
              const el = document.querySelector(sel);
              if (el) return el;
            } catch (_) {}
          }
          return null;
        }
        let submit = firstMatch(submitSelectors);
        if (!submit) {
          submit = [...document.querySelectorAll('button')].find((b) =>
            /^\\s*login\\s*$/i.test((b.innerText || b.textContent || '').trim())
          ) || null;
        }
        if (!submit) return null;
        const r = submit.getBoundingClientRect();
        return {
          text: (submit.innerText || '').trim(),
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
          w: r.width,
          h: r.height,
          disabled: !!submit.disabled,
        };
      })()`,
      true
    )
    .catch(() => null);
}

async function clickLoginButton(win) {
  const wc = getLiveWebContents(win);
  if (!wc) return { ok: false, reason: 'panel-closed' };
  const target = await locateLoginButton(win);
  if (!target || target.w < 2 || target.h < 2) {
    return { ok: false, reason: 'no-button' };
  }
  focusCorrPanel(win);
  try {
    await withDebugger(win, async (dbg) => cdpClickAt(dbg, target.x, target.y), { timeoutMs: 2500 });
  } catch (_) {
    clickAt(win, target.x, target.y);
  }
  // Always also fire a DOM click — CDP-only clicks sometimes miss Angular (submit) handlers.
  await wc
    .executeJavaScript(
      `(() => {
        const submitSelectors = ${JSON.stringify(CORRLINKS.submitSelectors)};
        function firstMatch(selectors) {
          for (const sel of selectors) {
            try {
              const el = document.querySelector(sel);
              if (el) return el;
            } catch (_) {}
          }
          return null;
        }
        const btn =
          firstMatch(submitSelectors) ||
          [...document.querySelectorAll('button')].find((b) =>
            /^\\s*login\\s*$/i.test((b.innerText || '').trim())
          ) ||
          document.querySelector('button.e-primary');
        if (!btn) return false;
        try { btn.focus(); } catch (_) {}
        btn.click();
        return true;
      })()`,
      true
    )
    .catch(() => false);
  return { ok: true, target };
}

/** Pause after credentials are filled before clicking Login (CorrLinks/Angular settle). */
const SIGN_IN_DELAY_MS = Math.max(
  0,
  Number(process.env.CORRLINKS_SIGNIN_DELAY_MS ?? 2_000) || 0
);

async function waitBeforeSignInClick(
  win,
  { email = null, attempt = null, password = null, skipDelay = false } = {}
) {
  // Preparing-workspace and send both wait CORRLINKS_SIGNIN_DELAY_MS (default 2s)
  // after credentials stick, so Angular/Syncfusion can settle before Login.
  const totalMs = skipDelay ? 0 : SIGN_IN_DELAY_MS;
  if (totalMs <= 0) return;
  const wantEmail = String(email || '');
  const wantPassword = String(password || '');
  const endsAt = Date.now() + totalMs;
  let lastShown = -1;
  while (Date.now() < endsAt) {
    if (!getLiveWebContents(win)) return; // force-stop / panel closed
    const left = Math.max(1, Math.ceil((endsAt - Date.now()) / 1000));
    if (left !== lastShown) {
      lastShown = left;
      setStatus({
        state: 'filling',
        message:
          `Filling credentials` +
          (attempt ? ` (${attempt})` : '') +
          ` · signing in ${left}s`,
        email: wantEmail || email,
        attempt,
      });
      // Keep values alive — Angular/Syncfusion often wipes the model during settle.
      if (win && wantEmail && wantPassword) {
        const snap = await readLoginCredentials(win);
        if (!credentialsMatch(snap, wantEmail, wantPassword)) {
          await syncEj2LoginFields(win, wantEmail, wantPassword).catch(() => null);
        }
      }
    }
    await new Promise((r) => setTimeout(r, Math.min(250, endsAt - Date.now())));
  }
}

async function typeIntoLoginField(win, which, text, { wc = null } = {}) {
  focusCorrPanel(win);
  const focusInfo = await focusLoginField(win, which);
  if (!focusInfo?.ok) return focusInfo;
  const want = String(text ?? '');
  // Guard: password path must never target the email id (was dumping both into email).
  if (which === 'password' && focusInfo.id && /textbox_0|email|user/i.test(String(focusInfo.id))) {
    return { ok: false, reason: 'password-focused-email', ...focusInfo };
  }
  if (which === 'email' && focusInfo.type === 'password') {
    return { ok: false, reason: 'email-focused-password', ...focusInfo };
  }

  const confirmFocused = async () => {
    const live = getLiveWebContents(win);
    if (!live) return false;
    return live
      .executeJavaScript(
        `(() => {
          ${loginDomHelpersScript()}
          const el = ${which === 'password' ? 'findPasswordInput()' : 'findEmailInput()'};
          if (!el) return false;
          try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
          return activeIs(el);
        })()`,
        true
      )
      .catch(() => false);
  };

  const runType = async (debuggerWc) => {
    if (focusInfo.x != null && focusInfo.y != null) {
      await cdpClickAt(debuggerWc, focusInfo.x, focusInfo.y);
      await new Promise((r) => setTimeout(r, 30));
    }
    const focused = await confirmFocused();
    if (!focused) return;
    await cdpSelectAllAndInsert(debuggerWc, want);
  };

  try {
    if (wc) {
      await withTimeout(runType(wc), 2500, 'cdp type timeout');
    } else {
      await withDebugger(win, runType, { timeoutMs: 2500 });
    }
  } catch (_) {
    // CDP hang/fail — fall through to page script.
  }

  let snap = await readLoginCredentials(win);
  const fieldGot = (s) =>
    which === 'password'
      ? String(s?.passwordEj || s?.password || '')
      : String(s?.emailEj || s?.email || '');
  if (fieldGot(snap) === want) return { ok: true, ...focusInfo, snap };

  // Direct EJ2/DOM write on the correct element only — never undirected insertText.
  await win.webContents
    .executeJavaScript(
      `(() => {
        ${loginDomHelpersScript()}
        const el = ${which === 'password' ? 'findPasswordInput()' : 'findEmailInput()'};
        const other = ${which === 'password' ? 'findEmailInput()' : 'findPasswordInput()'};
        if (!el || (other && el === other)) return { ok: false, reason: 'bad-target' };
        applyValue(el, ${JSON.stringify(want)}, { commit: ${which === 'email' ? 'true' : 'false'} });
        try {
          el.focus({ preventScroll: true });
          insertOnlyIfFocused(el, ${JSON.stringify(want)});
          applyValue(el, ${JSON.stringify(want)}, { commit: ${which === 'email' ? 'true' : 'false'} });
        } catch (_) {}
        return { ok: true, ...snapshotFields() };
      })()`,
      true
    )
    .catch(() => null);

  snap = await readLoginCredentials(win);
  if (fieldGot(snap) === want) return { ok: true, ...focusInfo, snap };

  // Last resort: re-focus then native insert — only if active element is still the target.
  try {
    const refocus = await focusLoginField(win, which);
    const focused = await confirmFocused();
    if (
      focused &&
      refocus?.ok &&
      !(which === 'password' && refocus.id && /textbox_0|email|user/i.test(String(refocus.id)))
    ) {
      nativeInsertIntoFocused(win, want);
    }
  } catch (_) {}

  return { ok: true, ...focusInfo, snap: await readLoginCredentials(win) };
}

async function restoreEmailIfClobbered(win, wantEmail, wantPassword) {
  const snap = await readLoginCredentials(win);
  if (!snap) return snap;
  const gotEmail = String(snap.emailEj || snap.email || '');
  const gotPass = String(snap.passwordEj || snap.password || '');
  const emailOk = gotEmail === wantEmail;
  const passHasEmail = gotPass === wantEmail || /@/.test(gotPass);
  if (emailOk && !passHasEmail) {
    // Still ensure password is bound when missing.
    if (
      gotPass === wantPassword ||
      (gotPass.length === wantPassword.length && gotPass.length > 0)
    ) {
      return snap;
    }
  }
  // Fix cross-field contamination: email must be on email, password must not hold the email.
  await win.webContents
    .executeJavaScript(
      `(() => {
        ${loginDomHelpersScript()}
        const emailInput = findEmailInput();
        const passwordInput = findPasswordInput();
        if (!emailInput) return snapshotFields();
        applyValue(emailInput, ${JSON.stringify(wantEmail)}, { commit: true });
        if (passwordInput && passwordInput !== emailInput) {
          const gotPass = String(passwordInput.value || ej2Value(passwordInput) || '');
          if (gotPass === ${JSON.stringify(wantEmail)} || /@/.test(gotPass)) {
            applyValue(passwordInput, '', { commit: false });
          }
          applyValue(passwordInput, ${JSON.stringify(wantPassword)}, { commit: false });
        }
        return snapshotFields();
      })()`,
      true
    )
    .catch(() => null);
  return readLoginCredentials(win);
}

async function fillCredentialsOnce(win, wantEmail, wantPassword) {
  focusCorrPanel(win);
  const deadline = Date.now() + (IS_INTEL_MAC ? 9000 : 7000);
  let filled = null;

  async function stillTime() {
    return Date.now() < deadline && !!getLiveWebContents(win);
  }

  // Email first — never paste/type password until email is confirmed on the email control.
  for (let i = 0; i < 3 && (await stillTime()); i += 1) {
    await fillOneLoginField(win, 'email', wantEmail);
    filled = await readLoginCredentials(win);
    const gotEmail = String(filled?.emailEj || filled?.email || '');
    const passVal = String(filled?.passwordEj || filled?.password || '');
    // If email landed in the password box, clear password and retry email-only.
    if (passVal === wantEmail || /@/.test(passVal)) {
      await win.webContents
        .executeJavaScript(
          `(() => {
            ${loginDomHelpersScript()}
            const pass = findPasswordInput();
            if (pass) applyValue(pass, '', { commit: false });
            const email = findEmailInput();
            if (email) applyValue(email, ${JSON.stringify(wantEmail)}, { commit: true });
            return snapshotFields();
          })()`,
          true
        )
        .catch(() => null);
      filled = await readLoginCredentials(win);
    }
    if (String(filled?.emailEj || filled?.email || '') === wantEmail) break;
    await new Promise((r) => setTimeout(r, 60));
  }

  if (String(filled?.emailEj || filled?.email || '') !== wantEmail) {
    const hasField = Boolean(filled?.emailInput || filled?.emailReady);
    return {
      ...(filled || {}),
      ok: false,
      reason: hasField ? 'email-bind-failed' : 'missing-email',
    };
  }

  // Password only after email is stable on the email field.
  for (let i = 0; i < 3 && (await stillTime()); i += 1) {
    await fillOneLoginField(win, 'password', wantPassword);
    filled = await restoreEmailIfClobbered(win, wantEmail, wantPassword);
    // If password step wiped/replaced email, restore and retry.
    if (String(filled?.emailEj || filled?.email || '') !== wantEmail) {
      await fillOneLoginField(win, 'email', wantEmail);
      filled = await restoreEmailIfClobbered(win, wantEmail, wantPassword);
    }
    if (credentialsMatch(filled, wantEmail, wantPassword)) return filled;
    await new Promise((r) => setTimeout(r, 60));
  }

  // Last resort: EJ2 both fields (still scrub contamination).
  if (await stillTime()) {
    filled = await syncEj2LoginFields(win, wantEmail, wantPassword).catch(() => filled);
    filled = await restoreEmailIfClobbered(win, wantEmail, wantPassword);
  }

  return { ...(filled || {}), ...(await readLoginCredentials(win) || {}) };
}

async function fillAndSubmit(
  win,
  email,
  password,
  { attempt = null, skipSignInDelay = false } = {}
) {
  const wantEmail = String(email || '').trim();
  const wantPassword = String(password || '');
  if (!wantEmail || !wantPassword) {
    return { ok: false, reason: 'Missing email/password for CorrLinks fill' };
  }

  async function missingFieldResult(field) {
    const existing = await detectAlreadyLoggedIn(win).catch(() => null);
    const page = await inspectPage(win).catch(() => null);
    if (existing?.already || page?.alreadyLoggedIn) {
      return {
        ok: false,
        alreadyLoggedIn: true,
        email: existing?.email || null,
        reason: `Could not find ${field} field — already logged in${existing?.email ? ` as ${existing.email}` : ''}`,
      };
    }
    const where = page?.url || page?.title || 'unknown page';
    return {
      ok: false,
      reason: `Could not find ${field} field (${where})`,
      needsLogout: true,
      needsReload: true,
      page,
    };
  }

  async function bindFailedResult(which, snap) {
    return {
      ok: false,
      reason: `Could not bind ${which} into CorrLinks login field`,
      needsReload: true,
      filled: snap || null,
    };
  }

  // Preparing-workspace overlay may have force-hidden the pane to 0×0 — revive before fill.
  setLoginGeometryLock(true);
  ensureVisibleCorrBounds(corrBounds.width >= 8 ? corrBounds : parkCorrBounds(null));
  focusCorrPanel(win);
  await awakenLoginFields(win).catch(() => null);

  // Wait for TextBoxes; prefer EJ2 ready so Angular model writes stick.
  // Intel often needs a longer wait + awaken before password TextBox exists.
  const readyBudget = IS_INTEL_MAC ? 10000 : 7000;
  let controls = await waitForLoginControlsReady(win, readyBudget);
  if (controls.ok && !controls.ej2) {
    controls = await waitForLoginControlsReady(win, IS_INTEL_MAC ? 4000 : 3500);
  }
  if (!controls.ok || !controls.ready?.passwordInput || !controls.ready?.emailInput) {
    await awakenLoginFields(win).catch(() => null);
    // One hard reload if the SPA never mounted textboxes (common after 0×0 thrash).
    if (!controls.ready?.emailInput) {
      setStatus({
        state: 'loading',
        message: `Login form incomplete — reloading CorrLinks…`,
        email: wantEmail,
        attempt,
      });
      try {
        await win.loadURL(CORRLINKS.loginUrl);
      } catch (error) {
        const msg = String(error?.message || error);
        if (!/ERR_ABORTED|-3/.test(msg)) {
          /* continue to wait anyway */
        }
      }
      await waitForLoginForm(win, IS_INTEL_MAC ? 8000 : 6000, { pollMs: 40 }).catch(() => null);
      await awakenLoginFields(win).catch(() => null);
    }
    controls = await waitForLoginControlsReady(win, IS_INTEL_MAC ? 6000 : 4000);
  }
  if (!controls.ok) {
    if (!controls.ready?.emailInput) return missingFieldResult('email');
    if (!controls.ready?.passwordInput) return missingFieldResult('password');
  }

  const maxRounds = 4;
  let filled = null;
  for (let round = 1; round <= maxRounds; round += 1) {
    setStatus({
      state: 'filling',
      message: `Filling credentials${attempt ? ` (${attempt})` : ''} · bind ${round}/${maxRounds}`,
      email: wantEmail,
      attempt,
    });
    ensureVisibleCorrBounds(corrBounds);
    focusCorrPanel(win);
    await awakenLoginFields(win).catch(() => null);
    filled = await fillCredentialsOnce(win, wantEmail, wantPassword);
    if (filled?.reason === 'missing-email') {
      if (round < maxRounds) {
        await new Promise((r) => setTimeout(r, 120 * round));
        continue;
      }
      return missingFieldResult('email');
    }
    if (filled?.reason === 'email-bind-failed') {
      if (round < maxRounds) {
        await new Promise((r) => setTimeout(r, 150 * round));
        continue;
      }
      return bindFailedResult('email', filled);
    }
    if (filled?.reason === 'missing-password') {
      if (round < maxRounds) {
        await new Promise((r) => setTimeout(r, 120 * round));
        continue;
      }
      return missingFieldResult('password');
    }
    if (credentialsMatch(filled, wantEmail, wantPassword)) break;
    const emailLen = String(filled?.emailEj || filled?.email || '').length;
    const passLen = String(filled?.passwordEj || filled?.password || '').length;
    setStatus({
      state: 'filling',
      message:
        `Filling credentials${attempt ? ` (${attempt})` : ''}` +
        ` · retry ${round}/${maxRounds} (email ${emailLen}/${wantEmail.length}, pass ${passLen}/${wantPassword.length})`,
      email: wantEmail,
      attempt,
    });
    await new Promise((r) => setTimeout(r, 180 * round));
  }

  // Never click Login on an empty form (shows "Email/Password is required" and looks stuck).
  if (!credentialsMatch(filled, wantEmail, wantPassword)) {
    const detail = filled
      ? `email=${String(filled.emailEj || filled.email || '').slice(0, 32)} passLen=${
          String(filled.passwordEj || filled.password || '').length
        } ej2=${Boolean(filled.emailEjReady && filled.passwordEjReady)}`
      : 'no-snapshot';
    return {
      ok: false,
      reason: 'Fields did not accept values (Angular/Syncfusion still empty)',
      needsReload: true,
      filled,
      detail,
    };
  }

  // Pause before Login after fill (default 2s) so CorrLinks can bind the fields.
  await waitBeforeSignInClick(win, {
    email: wantEmail,
    attempt,
    password: wantPassword,
    skipDelay: Boolean(skipSignInDelay),
  });
  if (!getLiveWebContents(win)) {
    return { ok: false, reason: 'CorrLinks panel was closed during sign-in delay' };
  }

  // Re-assert immediately before submit (keep this cheap — full CDP refill caused 10s+ gaps).
  filled = await syncEj2LoginFields(win, wantEmail, wantPassword).catch(() => filled);
  if (!credentialsMatch(filled, wantEmail, wantPassword)) {
    filled = await syncEj2LoginFields(win, wantEmail, wantPassword).catch(() => filled);
  }
  if (!credentialsMatch(filled, wantEmail, wantPassword)) {
    return {
      ok: false,
      reason: 'Fields did not accept values (Angular/Syncfusion still empty)',
      needsReload: true,
      filled,
    };
  }

  // Locate Login AFTER the settle delay — coords from before the delay go stale.
  // Click Login once, then wait for CorrLinks response (no re-clicks).
  const clicked = await clickLoginButton(win);
  if (!clicked.ok) {
    return { ok: false, reason: 'Could not find Login button', filled };
  }

  setStatus({
    state: 'submitting',
    message: `Waiting for CorrLinks response${attempt ? ` (${attempt})` : ''}…`,
    email: wantEmail,
    attempt,
  });

  return {
    ok: true,
    filled,
    submitText: clicked.target?.text || 'Login',
    clickedAt: clicked.target
      ? { x: clicked.target.x, y: clicked.target.y }
      : null,
  };
}

function classifyAuthMessage(msg) {
  const lower = String(msg || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!lower) return 'unknown';

  // CorrLinks: "Account locked - Message limit exceeded."
  // Do NOT match bare "locked" — too many false positives on page copy / prior dialogs.
  if (
    /account locked|message limit exceeded|lockout|temporarily (disabled|unavailable)|account (is )?(disabled|suspended|blocked)/i.test(
      lower
    )
  ) {
    return 'locked';
  }

  // Syncfusion empty-field hints while typing — never treat as a failed login.
  if (
    /^(email|password|username)?\s*(address\s+)?field is required\.?$/i.test(lower) ||
    /^(this\s+)?field is required\.?$/i.test(lower) ||
    /password field is required|email address field is required|email field is required/i.test(lower)
  ) {
    return 'unknown';
  }

  // Real credential failures only — avoid bare "failed" / "required" / "unable".
  if (
    /invalid (email|password|credentials|login)|incorrect password|wrong password|login unsuccessful|authentication failed|user (not found|does not exist)|not a valid email|unable to (log|sign)\s*in|login failed/i.test(
      lower
    )
  ) {
    return 'rejected';
  }
  return 'unknown';
}

async function readAuthFeedback(win) {
  return win.webContents.executeJavaScript(
    `(() => {
      // Do NOT include .e-float-text (floating labels) — they are not auth errors.
      const nodes = [...document.querySelectorAll(
        '.e-toast-content, .e-toast-message, .e-error, .validation-error, .alert-danger, [role="alert"], .e-dlg-content'
      )];
      const messages = [];
      for (const el of nodes) {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const msg = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (!msg || msg.length > 280) continue;
        messages.push(msg);
      }

      // Also scan short visible lock lines near the form (require "account locked" / limit text).
      const body = (document.body && document.body.innerText) ? document.body.innerText : '';
      const lockedMatch = body.match(
        /[^\\n.]{0,40}(account locked|message limit exceeded|lockout|temporarily (disabled|unavailable)|account (is )?(disabled|suspended|blocked))[^\\n.]{0,40}/i
      );
      if (lockedMatch) messages.push(lockedMatch[0].replace(/\\s+/g, ' ').trim());

      return messages;
    })()`,
    true
  );
}

async function readLockDialogMessage(win) {
  // Only trust a *visible* dialog — never scan full body text (stale toasts from a
  // previous account probe were false-flagging the next login as locked).
  return win.webContents.executeJavaScript(
    `(() => {
      const dialogs = [...document.querySelectorAll('.e-dialog, .e-dlg-container, [role="dialog"]')];
      for (const dlg of dialogs) {
        const style = window.getComputedStyle(dlg);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const rect = dlg.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) continue;
        const text = (dlg.innerText || '').replace(/\\s+/g, ' ').trim();
        if (/account locked|message limit exceeded/i.test(text)) {
          const m = text.match(/Account locked[^\\n]{0,80}|Message limit exceeded[^\\n]{0,40}/i);
          return (m ? m[0] : text).replace(/\\s+/g, ' ').trim().slice(0, 200);
        }
      }
      return null;
    })()`,
    true
  );
}

async function clearAuthToasts(win) {
  try {
    await win.webContents.executeJavaScript(
      `(() => {
        for (const el of document.querySelectorAll('.e-toast-container, .e-toast, [class*="toast"]')) {
          try { el.remove(); } catch (_) {}
        }
        return true;
      })()`,
      true
    );
  } catch (_) {
    /* ignore */
  }
}

/**
 * Close Syncfusion "Validation Error" / Account locked modal (Close button or X).
 */
async function dismissValidationDialog(win, { waitMs = 120 } = {}) {
  // Fast path: most compose opens have no lock dialog — don't spin for seconds.
  const started = Date.now();
  const budget = Math.max(0, Number(waitMs) || 0);
  do {
    const target = await runPageScript(
      win,
      `(() => {
        const dialogs = [...document.querySelectorAll('.e-dialog, [role="dialog"]')].filter((dlg) => {
          const style = window.getComputedStyle(dlg);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          return /validation error|account locked|message limit exceeded/i.test(dlg.innerText || '');
        });
        const dlg = dialogs[0];
        if (!dlg) return null;

        const closeBtn =
          [...dlg.querySelectorAll('button')].find((b) => /^\\s*close\\s*$/i.test((b.innerText || '').trim())) ||
          dlg.querySelector('.e-dlg-closeicon-btn, .e-close, button[title="Close"], .e-dlg-header .e-btn');

        if (!closeBtn) return { found: true, hasButton: false };
        const r = closeBtn.getBoundingClientRect();
        return {
          found: true,
          hasButton: true,
          text: (closeBtn.innerText || closeBtn.getAttribute('title') || 'Close').trim(),
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
        };
      })()`
    ).catch(() => null);

    if (!target) {
      if (Date.now() - started >= budget) return { dismissed: false };
      await new Promise((r) => setTimeout(r, 25));
      continue;
    }

    if (target.hasButton && target.x != null) {
      clickAt(win, target.x, target.y);
      await new Promise((r) => setTimeout(r, 15));
    }

    await runPageScript(
      win,
      `(() => {
        const dialogs = [...document.querySelectorAll('.e-dialog, [role="dialog"]')];
        for (const dlg of dialogs) {
          if (!/validation error|account locked|message limit exceeded/i.test(dlg.innerText || '')) continue;
          const btn =
            [...dlg.querySelectorAll('button')].find((b) => /^\\s*close\\s*$/i.test((b.innerText || '').trim())) ||
            dlg.querySelector('.e-dlg-closeicon-btn, .e-close, button[title="Close"]');
          if (btn) {
            btn.click();
            return true;
          }
          const inst = dlg.ej2_instances && dlg.ej2_instances[0];
          if (inst && typeof inst.hide === 'function') {
            inst.hide();
            return true;
          }
        }
        return false;
      })()`
    ).catch(() => false);

    await new Promise((r) => setTimeout(r, 25));
    const stillOpen = await readLockDialogMessage(win);
    if (!stillOpen) {
      return { dismissed: true };
    }
  } while (Date.now() - started < Math.max(budget, 2000));

  return { dismissed: false };
}

async function settlePostLogin(win) {
  await new Promise((r) => setTimeout(r, 20));
  let lockMessage = await readLockDialogMessage(win);
  // Detect lock quickly so we can fall back to the second account without downtime.
  const dismiss = await dismissValidationDialog(win, { waitMs: lockMessage ? 150 : 60 });
  if (!lockMessage) {
    lockMessage = await readLockDialogMessage(win);
  }
  return { lockMessage, dismiss };
}

const SEND_SUCCESS_TEXT_RE =
  /message\s+successfully\s+sent|successfully\s+sent(?:\s+your\s+message)?|message\s+has\s+been\s+sent|your\s+message\s+(?:was\s+)?sent|message\s+sent\s+successfully/i;

const SEND_SUCCESS_DIALOG_JS = `(() => {
  const SUCCESS_RE = ${SEND_SUCCESS_TEXT_RE};

  function isReallyVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    // Opacity 0 is common mid-animation — still treat as present if it has size.
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.classList.contains('e-popup-close') || el.classList.contains('e-dlg-close')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 24 || r.height < 24) return false;
    if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) return false;
    return true;
  }

  function normalizeText(el) {
    return String(el?.innerText || el?.textContent || '').replace(/\\s+/g, ' ').trim();
  }

  const dialogs = [
    ...document.querySelectorAll(
      '.e-dialog, [role="dialog"], .e-toast, .e-toast-container, [class*="toast"], .swal2-popup, .alert, [role="alert"]'
    ),
  ].filter((dlg) => {
    if (!isReallyVisible(dlg)) return false;
    return SUCCESS_RE.test(normalizeText(dlg));
  });
  let dlg = dialogs[0] || null;

  // Fallback: success copy somewhere on the page (dialog markup varies).
  if (!dlg) {
    const bodyText = String(document.body?.innerText || '');
    if (!SUCCESS_RE.test(bodyText)) return null;
    dlg =
      [...document.querySelectorAll('.e-dialog, [role="dialog"], .e-toast, [role="alert"]')].find(
        (el) => isReallyVisible(el) && SUCCESS_RE.test(normalizeText(el))
      ) || null;
    if (!dlg) {
      return { found: true, hasButton: false, text: 'Message successfully sent.', via: 'page-text' };
    }
  }

  const okBtn =
    [...dlg.querySelectorAll('button, input[type="button"], a.e-btn, .e-btn, [role="button"]')].find((b) =>
      /^\\s*ok\\s*$/i.test(String(b.innerText || b.value || '').trim())
    ) ||
    dlg.querySelector('.e-footer-content button, .e-dlg-footer button, button.e-primary');
  if (!okBtn || !isReallyVisible(okBtn)) {
    return {
      found: true,
      hasButton: false,
      text: normalizeText(dlg).slice(0, 120) || 'Message successfully sent.',
      via: 'dialog-no-ok',
    };
  }
  const r = okBtn.getBoundingClientRect();
  return {
    found: true,
    hasButton: true,
    text: normalizeText(dlg).slice(0, 120) || 'Message successfully sent.',
    btn: String(okBtn.innerText || okBtn.value || 'OK').trim(),
    x: r.left + r.width / 2,
    y: r.top + r.height / 2,
    via: 'dialog-ok',
  };
})()`;

/** Pause after the success dialog appears, before clicking OK (post-Send only). */
const SEND_SUCCESS_HOLD_MS = 2000;

/**
 * CorrLinks shows Syncfusion dialog: "Send Message" / "Message successfully sent." + OK.
 * waitMs=0 → single peek (no downtime). After Send, pass a short wait budget.
 * holdBeforeCloseMs → delay after finding success, before dismissing OK.
 */
async function dismissSendSuccessDialog(win, { waitMs = 0, holdBeforeCloseMs = 0 } = {}) {
  const started = Date.now();
  const budget = Math.max(0, Number(waitMs) || 0);
  const holdMs = Math.max(0, Number(holdBeforeCloseMs) || 0);
  do {
    const target = await win.webContents.executeJavaScript(SEND_SUCCESS_DIALOG_JS, true).catch(() => null);

    if (!target?.found) {
      if (Date.now() - started >= budget) break;
      await new Promise((r) => setTimeout(r, 40));
      continue;
    }

    if (holdMs > 0) {
      setStatus({
        state: 'sending',
        message: `Message sent — waiting ${Math.round(holdMs / 1000)}s before closing…`,
      });
      await new Promise((r) => setTimeout(r, holdMs));
      // Re-locate OK after hold — dialog can reflow; stale coords miss the click.
      const again = await win.webContents.executeJavaScript(SEND_SUCCESS_DIALOG_JS, true).catch(() => null);
      if (again?.found) Object.assign(target, again);
    }

    if (target.hasButton && target.x != null) {
      clickAt(win, target.x, target.y);
      await cdpClick(win, target.x, target.y).catch(() => {});
    }

    await win.webContents.executeJavaScript(
      `(() => {
        const SUCCESS_RE = ${SEND_SUCCESS_TEXT_RE};
        function isReallyVisible(el) {
          if (!el) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          if (el.getAttribute('aria-hidden') === 'true') return false;
          const r = el.getBoundingClientRect();
          return r.width >= 24 && r.height >= 24;
        }
        const dialogs = [...document.querySelectorAll('.e-dialog, [role="dialog"], .e-toast, [role="alert"]')];
        for (const dlg of dialogs) {
          if (!isReallyVisible(dlg)) continue;
          const text = String(dlg.innerText || dlg.textContent || '');
          if (!SUCCESS_RE.test(text)) continue;
          const okBtn =
            [...dlg.querySelectorAll('button, input[type="button"], a.e-btn, .e-btn')].find((b) =>
              /^\\s*ok\\s*$/i.test(String(b.innerText || b.value || '').trim())
            ) ||
            dlg.querySelector('.e-footer-content button, .e-dlg-footer button, button.e-primary');
          if (okBtn) {
            try { okBtn.focus(); } catch (_) {}
            okBtn.click();
            return { ok: true, via: 'click' };
          }
          const inst = dlg.ej2_instances && dlg.ej2_instances[0];
          if (inst && typeof inst.hide === 'function') {
            inst.hide();
            return { ok: true, via: 'hide' };
          }
        }
        return { ok: false };
      })()`,
      true
    ).catch(() => ({ ok: false }));

    await new Promise((r) => setTimeout(r, 30));
    return {
      dismissed: true,
      success: true,
      text: target.text || 'Message successfully sent.',
      via: target.via || 'dialog',
    };
  } while (Date.now() - started < budget);

  return { dismissed: false, success: false };
}

/** First meaningful line of body — used to confirm which file was sent. */
function bodyFingerprint(text) {
  const line = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0) || '';
  return line.slice(0, 80);
}

async function readComposeBodyState(win) {
  return win.webContents.executeJavaScript(
    `(() => {
      const body = document.querySelector(
        'textarea, .e-richtexteditor [contenteditable="true"], [contenteditable="true"]'
      );
      if (!body) return { length: 0, head: '', via: 'missing' };
      const text = String(body.value != null && body.value !== '' ? body.value : (body.innerText || ''));
      const trimmed = text.trim();
      const head = trimmed.split(/\\r?\\n/).find((l) => l.trim()) || '';
      return { length: trimmed.length, head: head.slice(0, 80), via: body.tagName.toLowerCase() };
    })()`,
    true
  ).catch(() => ({ length: 0, head: '', via: 'error' }));
}

/**
 * Do not click Send until the compose body actually holds the pasted file.
 * Prevents “part 1 missed” when Send fires before Angular binds the text.
 */
async function waitForComposeBodyReady(win, expectedText, timeoutMs = 6000) {
  const expected = String(expectedText || '');
  const need = Math.max(1, Math.floor(expected.trim().length * 0.92));
  const expectHead = bodyFingerprint(expected);
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await readComposeBodyState(win);
    const headOk = !expectHead || !last?.head || last.head.startsWith(expectHead.slice(0, 24));
    if (last?.length >= need && headOk) {
      return { ok: true, ...last, expected: expected.trim().length };
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  return {
    ok: false,
    reason: `Body not ready before Send (have ${last?.length || 0}, need ~${need})`,
    ...last,
    expected: expected.trim().length,
  };
}

/**
 * Operator types email/password and clicks Login.
 * App does not fill or click — only classifies success / lock / reject.
 */
async function waitForManualLoginSubmit(
  win,
  { email = null, timeoutMs = 180000, attempt = null } = {}
) {
  const wantEmail = String(email || '').trim();
  const budget = Math.max(30000, Number(timeoutMs) || 180000);
  const waitingMessage = `Type email/password and click Login${
    attempt ? ` (${attempt})` : ''
  } — watching for response…`;
  setStatus({
    state: 'manual',
    message: waitingMessage,
    email: wantEmail || email,
    attempt,
  });

  return waitForLoginResult(win, budget, {
    waitingMessage,
    waitingState: 'manual',
  });
}

async function waitForLoginResult(
  win,
  timeoutMs = 45000,
  { waitingMessage = 'Waiting for CorrLinks response…', waitingState = 'submitting' } = {}
) {
  const budget = Math.max(5000, Number(timeoutMs) || 45000);
  const safeUrl = () => {
    try {
      return getLiveWebContents(win)?.getURL?.() || null;
    } catch (_) {
      return null;
    }
  };
  return withTimeoutFallback(
    (async () => {
      const started = Date.now();
      let lastWaitMsgAt = 0;
      while (Date.now() - started < budget) {
        if (!getLiveWebContents(win)) {
          return {
            ok: false,
            url: null,
            message: 'CorrLinks panel was closed while waiting for login',
          };
        }
        const url = safeUrl();
        const now = Date.now();
        if (now - lastWaitMsgAt >= 1200) {
          lastWaitMsgAt = now;
          setStatus({
            state: waitingState,
            message: waitingMessage,
            url,
          });
        } else {
          setStatus({ url });
        }

        const leftLogin = url && !CORRLINKS.loginPathPattern.test(url);
        if (leftLogin) {
          // Dashboard can still show "Account locked" Validation Error — dismiss it.
          const settled = await settlePostLogin(win);
          if (settled.lockMessage) {
            return {
              ok: false,
              locked: true,
              loggedIn: true,
              url,
              message: settled.lockMessage,
              dialogDismissed: settled.dismiss?.dismissed === true,
            };
          }
          return {
            ok: true,
            url,
            message: 'Navigated away from login page',
            dialogDismissed: settled.dismiss?.dismissed === true,
          };
        }

        const pageSignal = await inspectPage(win).catch(() => null);
        if (pageSignal?.hasCaptcha || pageSignal?.hasMfa || pageSignal?.isCloudflare) {
          return {
            ok: false,
            pendingManual: true,
            url,
            message: pageSignal.hasMfa
              ? 'CorrLinks showed MFA/verification — complete it in the window'
              : 'CorrLinks showed a bot/CAPTCHA challenge — complete it in the window',
            signal: pageSignal,
          };
        }

        // Visible lock dialog only (body-wide scans caused cross-account false positives).
        const visibleLock = await readLockDialogMessage(win);
        if (visibleLock) {
          await dismissValidationDialog(win);
          return { ok: false, locked: true, url, message: visibleLock };
        }

        // Toast/alert messages are OK here because we clear toasts before each login submit.
        const messages = await readAuthFeedback(win).catch(() => []);
        for (const msg of messages) {
          if (classifyAuthMessage(msg) === 'locked') {
            await dismissValidationDialog(win);
            return { ok: false, locked: true, url, message: msg };
          }
        }
        for (const msg of messages) {
          if (classifyAuthMessage(msg) === 'rejected') {
            return { ok: false, locked: false, url, message: msg };
          }
        }

        // Do not click Login again — wait for navigation / dialog / toast.
        await new Promise((r) => setTimeout(r, 50));
      }

      return {
        ok: false,
        url: safeUrl(),
        message: 'Timed out waiting for CorrLinks login navigation (window left open for manual check)',
      };
    })(),
    budget + 2500,
    {
      ok: false,
      url: safeUrl(),
      message: 'Timed out waiting for CorrLinks login navigation (window left open for manual check)',
    }
  );
}

async function clearCorrlinksSession(win) {
  try {
    await clearSessionCorrlinksData(win.webContents.session);
  } catch (_) {
    // best-effort
  }
}

async function corrlinksHasCookies(ses) {
  try {
    const cookies = await ses.cookies.get({ domain: 'corrlinks.com' });
    return Array.isArray(cookies) && cookies.length > 0;
  } catch (_) {
    return false;
  }
}

function withTimeout(promise, ms, label = 'timeout') {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    }),
  ]);
}

/** Like withTimeout but resolves `fallback` instead of rejecting when the budget expires. */
function withTimeoutFallback(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]);
}

/**
 * Detect CorrLinks "You are already logged in as email@…" interstitial.
 * Always time-bounded — blank/unloaded webContents must not hang the app.
 */
async function detectAlreadyLoggedIn(win) {
  try {
    const wc = getLiveWebContents(win);
    if (!wc) {
      return { already: false };
    }
    let url = null;
    try {
      url = wc.getURL();
    } catch (_) {
      return { already: false, via: 'destroyed' };
    }
    if (!url || url === 'about:blank' || url.startsWith('data:')) {
      return { already: false, via: 'blank' };
    }
    return await withTimeout(
      runPageScript(
        win,
        `(() => {
          const text = (document.body && document.body.innerText) ? document.body.innerText : '';
          const compact = text.replace(/\\s+/g, ' ').trim();
          const m =
            compact.match(/already logged in as\\s*([^\\s.<]+@[^\\s.<]+)/i) ||
            compact.match(/already logged in as\\s*([^\\.]+?)(?:\\.|$)/i);
          const hasLoginFields = !!document.querySelector(
            'input[type="password"], #textbox_1, input[type="email"], #textbox_0'
          );
          if (m) {
            const email = (m[1] || '').trim().replace(/\\s+/g, '');
            return {
              already: true,
              email: email || null,
              via: 'message',
              url: location.href,
              snippet: compact.slice(0, 220),
              hasLoginFields,
            };
          }
          if (/already logged in/i.test(compact) && !hasLoginFields) {
            return {
              already: true,
              email: null,
              via: 'message-no-email',
              url: location.href,
              snippet: compact.slice(0, 220),
              hasLoginFields,
            };
          }
          const onAuthArea = /\\/(dashboard|mailbox)\\b/i.test(location.href);
          if (onAuthArea && !hasLoginFields) {
            return { already: true, email: null, via: 'url', url: location.href, hasLoginFields };
          }
          return { already: false, hasLoginFields };
        })()`
      ),
      2500,
      'detectAlreadyLoggedIn timeout'
    );
  } catch (_) {
    return { already: false };
  }
}

/** Click logout from interstitial / user menu while session cookies still exist. */
async function clickCorrlinksLogoutUi(win) {
  return win.webContents
    .executeJavaScript(
      `(() => {
        const nodes = [...document.querySelectorAll('a, button, span, li, div[role="menuitem"]')];
        const byText = (re) =>
          nodes.find((el) => re.test(String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim()));

        // Prefer an explicit logout control first.
        let logout = byText(/^log\\s*out$/i) || byText(/log\\s*out/i);
        if (logout) {
          logout.click();
          return { ok: true, via: 'logout-control', text: (logout.innerText || '').trim().slice(0, 40) };
        }

        // Open account/user menu, then logout.
        let menuBtn = document.querySelector('#e-dropdown-btn_2');
        if (!menuBtn) {
          try { menuBtn = document.querySelector('button[aria-label*="dropdown" i]'); } catch (_) {}
        }
        if (!menuBtn) {
          menuBtn = [...document.querySelectorAll('button')].find((b) =>
            /account|profile|user|menu|dropdown/i.test(
              String(b.innerText || b.getAttribute('aria-label') || b.id || '')
            )
          );
        }
        if (menuBtn) {
          menuBtn.click();
          const after = [...document.querySelectorAll('a, button, span, li, div[role="menuitem"]')];
          logout = after.find((el) => /log\\s*out/i.test(String(el.innerText || el.textContent || '').trim()));
          if (logout) {
            logout.click();
            return { ok: true, via: 'menu-logout', text: (logout.innerText || '').trim().slice(0, 40) };
          }
        }

        // Interstitial often offers Dashboard — open it so the user menu exists.
        const dash = byText(/^dashboard$/i) || document.querySelector('a[href*="dashboard" i]');
        if (dash) {
          dash.click();
          return { ok: true, via: 'dashboard', text: 'Dashboard' };
        }
        return { ok: false, via: 'none' };
      })()`,
      true
    )
    .catch(() => ({ ok: false, via: 'error' }));
}

/**
 * Leave an existing CorrLinks session so we can log in as the target account.
 * UI logout first (while cookies still exist), then hard-clear storage and reload login.
 */
async function forceLogoutExistingSession(win) {
  setStatus({ state: 'logout', message: 'Already logged in — forcing CorrLinks logout…' });

  // 1) Try UI logout while authenticated.
  const ui = await clickCorrlinksLogoutUi(win);
  if (ui?.via === 'dashboard') {
    await new Promise((r) => setTimeout(r, 80));
    await clickCorrlinksLogoutUi(win);
  }
  await new Promise((r) => setTimeout(r, ui?.ok ? 60 : 20));

  // 2) Hard-clear cookies/storage for corrlinks.com.
  await clearCorrlinksSession(win);

  // 3) Hit logout once, then login (avoid triple navigation).
  for (const url of ['https://www.corrlinks.com/en-US/logout', CORRLINKS.loginUrl]) {
    try {
      await win.loadURL(url);
    } catch (error) {
      const msg = String(error?.message || error);
      if (!/ERR_ABORTED|-3/.test(msg)) {
        // continue trying other URLs
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }

  await clearCorrlinksSession(win);
  try {
    await win.loadURL(CORRLINKS.loginUrl);
  } catch (error) {
    const msg = String(error?.message || error);
    if (!/ERR_ABORTED|-3/.test(msg)) throw error;
  }
  await waitForCorrPage(win, { timeoutMs: 4500 }).catch(() => null);

  // 4) If interstitial still showing, clear again once.
  const again = await detectAlreadyLoggedIn(win).catch(() => null);
  if (again?.already) {
    setStatus({
      state: 'logout',
      message: `Still logged in${again.email ? ` as ${again.email}` : ''} — clearing session again…`,
    });
    await clickCorrlinksLogoutUi(win);
    await new Promise((r) => setTimeout(r, 40));
    await clearCorrlinksSession(win);
    try {
      await win.loadURL(CORRLINKS.loginUrl);
    } catch (_) {}
    await waitForCorrPage(win, { timeoutMs: 4500 }).catch(() => null);
  }

  return { ok: true };
}

async function loadLoginPage(win, { clearSession = false, timeoutMs = 25000, fast = false } = {}) {
  const fallback = fast ? 4500 : 25000;
  const floor = fast ? 2500 : 8000;
  const navTimeout = Math.max(floor, Number(timeoutMs) || fallback);
  // Already on a usable login form — skip full navigation (big win on probes/select).
  if (getLiveWebContents(win)) {
    const info = await inspectPage(win).catch(() => null);
    if (info?.hasLoginForm && !info?.alreadyLoggedIn) {
      if (clearSession) {
        const hasCookies = await corrlinksHasCookies(win.webContents.session);
        if (hasCookies) await clearCorrlinksSession(win);
      }
      return { reused: true, url: info.url || null };
    }
  }

  if (clearSession) {
    setStatus({ state: 'loading', message: 'Clearing CorrLinks session…' });
    const hasCookies = await corrlinksHasCookies(win.webContents.session);
    if (hasCookies) await clearCorrlinksSession(win);
  }
  setStatus({ state: 'loading', message: 'Opening CorrLinks login page…' });
  // Cloudflare / SPA redirects often abort the first navigation (-3 ERR_ABORTED)
  // even when the final login page still renders. Treat abort as soft failure.
  // ERR_FAILED (-2) is transient on Intel / flaky networks — retry a few times.
  const maxNavAttempts = 3;
  let lastNavError = null;
  for (let navAttempt = 1; navAttempt <= maxNavAttempts; navAttempt += 1) {
    try {
      await win.loadURL(CORRLINKS.loginUrl);
      lastNavError = null;
      break;
    } catch (error) {
      const msg = String(error?.message || error);
      if (/ERR_ABORTED|-3/.test(msg)) {
        lastNavError = null;
        break;
      }
      lastNavError = error;
      const retryable =
        /ERR_FAILED|-2|ERR_CONNECTION|ERR_NETWORK|ERR_TIMED_OUT|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_REFUSED/i.test(
          msg
        );
      if (!retryable || navAttempt >= maxNavAttempts) {
        // Before giving up, see if the login form somehow rendered anyway.
        const maybeForm = await waitForLoginForm(win, Math.min(2500, navTimeout), {
          pollMs: 40,
        }).catch(() => null);
        if (maybeForm?.ok) {
          lastNavError = null;
          break;
        }
        throw error;
      }
      setStatus({
        state: 'loading',
        message: `CorrLinks load failed — retry ${navAttempt}/${maxNavAttempts - 1}…`,
      });
      await new Promise((r) => setTimeout(r, 700 * navAttempt));
    }
  }
  if (lastNavError) throw lastNavError;
  // Fast Send path: return as soon as login inputs exist — don't wait for full page idle.
  if (fast) {
    const form = await waitForLoginForm(win, navTimeout, { pollMs: 20 });
    if (form?.ok) {
      return { reused: false, url: form.info?.url || win.webContents.getURL() || null };
    }
  }
  const ready = await waitForCorrPage(win, { timeoutMs: navTimeout });
  if (!ready?.ok && ready?.message && !ready.timedOut) {
    // Soft-continue on timeout; hard-fail on real navigation errors — but retry once more.
    const msg = String(ready.message || '');
    if (/ERR_FAILED|-2|ERR_CONNECTION|ERR_NETWORK|ERR_TIMED_OUT/i.test(msg)) {
      setStatus({ state: 'loading', message: 'CorrLinks page error — reloading once…' });
      try {
        await win.loadURL(CORRLINKS.loginUrl);
      } catch (_) {}
      const again = await waitForLoginForm(win, Math.min(8000, navTimeout), { pollMs: 40 }).catch(
        () => null
      );
      if (again?.ok) {
        return { reused: false, url: again.info?.url || win.webContents.getURL() || null };
      }
    }
    throw new Error(ready.message);
  }
  // Syncfusion/Angular need a short settle after did-finish-load (skip on fast).
  if (!fast) {
    await new Promise((r) => setTimeout(r, 60));
  }
  return { reused: false, url: ready?.url || null };
}

function normalizeRecipientNeedle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** CorrLinks shows "ROLON JULIO (86311004)" while SportsData may be "JULIO ROLON". */
function recipientFilterTokens(recipientName, inmateId) {
  const tokens = [];
  if (inmateId) tokens.push(String(inmateId).trim());
  const parts = normalizeRecipientNeedle(recipientName).split(' ').filter((p) => p.length > 1);
  // Prefer last token (often surname) for filter box: ROLON
  if (parts.length) tokens.push(parts[parts.length - 1]);
  if (recipientName) tokens.push(String(recipientName).trim());
  return [...new Set(tokens.filter(Boolean))];
}

/** Success = To field chip/text contains inmate id (or all name parts). */
async function verifyToRecipientSelected(win, { recipientName, inmateId }) {
  return win.webContents.executeJavaScript(
    `(() => {
      const needleId = ${JSON.stringify(normalizeRecipientNeedle(inmateId))};
      const parts = ${JSON.stringify(normalizeRecipientNeedle(recipientName))}.split(' ').filter((p) => p.length > 1);

      const multi =
        document.querySelector('.e-multiselect') ||
        document.querySelector('.e-multi-select-wrapper');
      const multiInst = multi?.ej2_instances?.[0];
      const multiValue = multiInst?.value;
      const multiText = multiInst?.text || multiInst?.chipCollection?.innerText || '';

      const chipNodes = [...document.querySelectorAll(
        '.e-multiselect .e-chips, .e-multi-select-wrapper .e-chips, .e-chipcontent, .e-delim-view, .e-remain'
      )];
      const chips = chipNodes.map((el) => (el.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
      const wrapperText = ((multi && multi.innerText) || '').replace(/\\s+/g, ' ').trim();
      const blob = [chips.join(' '), wrapperText, String(multiText || ''), JSON.stringify(multiValue || '')]
        .join(' ')
        .toLowerCase();

      const idOk = !!(needleId && blob.includes(needleId));
      const nameOk = !!(parts.length >= 2 && parts.every((p) => blob.includes(p)));
      const checkedInRow = (() => {
        if (!needleId) return false;
        const rows = [...document.querySelectorAll('tr.e-row, table tbody tr, .e-list-item')];
        for (const row of rows) {
          const t = (row.innerText || '').toLowerCase();
          if (!t.includes(needleId)) continue;
          const input = row.querySelector('input[type="checkbox"]');
          if (input?.checked) return true;
          if (row.querySelector('.e-check, .e-icons.e-frame.e-check, [aria-checked="true"]')) return true;
        }
        return false;
      })();

      // When inmate id is known, require it in To — name-only match can pick the wrong person.
      const ok = needleId ? !!(idOk || checkedInRow) : !!(nameOk || idOk || checkedInRow);
      return {
        ok,
        idOk,
        nameOk,
        checkedInRow,
        chips: chips.slice(0, 8),
        wrapperText: wrapperText.slice(0, 200),
        multiValue,
      };
    })()`,
    true
  );
}

async function openToPickerAndFilter(win, filterText) {
  return win.webContents.executeJavaScript(
    `(() => {
      const filterText = ${JSON.stringify(filterText || '')};
      const host =
        document.querySelector('.e-multiselect') ||
        document.querySelector('.e-multi-select-wrapper');
      if (!host) return { ok: false, reason: 'Could not find To dropdown' };
      const input = host.querySelector('input') || document.querySelector('.e-multiselect input');
      const inst = host.ej2_instances?.[0] || input?.ej2_instances?.[0];

      if (inst?.showPopup) inst.showPopup();
      else if (input) { input.focus(); input.click(); }
      else host.click();

      if (input && filterText) {
        input.focus();
        input.select?.();
        const proto = window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(input, filterText);
        else input.value = filterText;
        input.dispatchEvent(new InputEvent('input', { bubbles: true, data: filterText, inputType: 'insertText' }));
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'a' }));
      }
      try { inst?.filter?.(filterText); } catch (_) {}
      return { ok: true, filterText, hasInstance: !!inst };
    })()`,
    true
  );
}

async function locateRecipientClickTarget(win, { recipientName, inmateId }) {
  return win.webContents.executeJavaScript(
    `(() => {
      const needleId = ${JSON.stringify(normalizeRecipientNeedle(inmateId))};
      const needleName = ${JSON.stringify(normalizeRecipientNeedle(recipientName))};
      const parts = needleName.split(' ').filter((p) => p.length > 1);
      function norm(s) {
        return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      }
      function score(text) {
        const n = norm(text);
        let s = 0;
        if (needleId && n.includes(needleId)) s += 10;
        if (parts.length && parts.every((p) => n.includes(p))) s += 5;
        return s;
      }

      const rows = [...document.querySelectorAll(
        '.e-gridcontent tr.e-row, .e-grid .e-row, .e-popup table tbody tr, .e-popup .e-list-item, .e-checkbox-wrapper, li.e-list-item'
      )];
      let best = null;
      let bestScore = 0;
      for (const el of rows) {
        const text = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (text.length < 3) continue;
        const sc = score(text);
        if (sc > bestScore) {
          bestScore = sc;
          best = el;
        }
      }
      if (!best || bestScore <= 0) {
        return { ok: false, reason: 'Recipient row not found', rowCount: rows.length };
      }
      best.scrollIntoView({ block: 'center', inline: 'nearest' });

      const checkboxCell =
        best.querySelector('td.e-gridchkbox, .e-gridchkbox, td:first-child') || best;
      const frame =
        checkboxCell.querySelector('.e-icons.e-frame') ||
        checkboxCell.querySelector('.e-checkbox-wrapper') ||
        checkboxCell.querySelector('input[type="checkbox"]') ||
        checkboxCell;
      const nameCell =
        [...best.querySelectorAll('td, .e-rowcell, span, div')].find((n) => /\\(\\d{5,}\\)/.test(n.innerText || '')) ||
        best;

      const fr = frame.getBoundingClientRect();
      const nr = nameCell.getBoundingClientRect();
      return {
        ok: true,
        selected: (best.innerText || '').replace(/\\s+/g, ' ').trim(),
        score: bestScore,
        points: [
          { x: fr.left + Math.min(12, Math.max(6, fr.width / 2)), y: fr.top + fr.height / 2, kind: 'checkbox' },
          { x: nr.left + Math.min(40, nr.width / 2), y: nr.top + nr.height / 2, kind: 'name' },
        ],
      };
    })()`,
    true
  );
}

async function trySyncfusionSelectRecipient(win, { recipientName, inmateId }) {
  return win.webContents.executeJavaScript(
    `(() => {
      const needleId = ${JSON.stringify(normalizeRecipientNeedle(inmateId))};
      const needleName = ${JSON.stringify(normalizeRecipientNeedle(recipientName))};
      const parts = needleName.split(' ').filter((p) => p.length > 1);
      function norm(s) {
        return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      }
      function score(obj) {
        const n = norm(typeof obj === 'string' ? obj : JSON.stringify(obj));
        let s = 0;
        if (needleId && n.includes(needleId)) s += 10;
        if (parts.length && parts.every((p) => n.includes(p))) s += 5;
        return s;
      }

      const nodes = [...document.querySelectorAll('.e-grid, .e-multiselect, .e-popup, .e-dialog, body *')];
      const grids = [];
      const multis = [];
      for (const el of nodes) {
        const list = el.ej2_instances || [];
        for (const inst of list) {
          const name = String(inst.getModuleName?.() || inst.constructor?.name || '').toLowerCase();
          if (name.includes('grid') || typeof inst.selectCheckboxes === 'function' || typeof inst.selectRow === 'function') {
            grids.push(inst);
          }
          if (name.includes('multiselect') || Array.isArray(inst.value) || typeof inst.showPopup === 'function') {
            multis.push(inst);
          }
        }
      }

      for (const grid of grids) {
        try {
          const rows = grid.getRows?.() || [];
          const recs = grid.getCurrentViewRecords?.() || [];
          let bestIdx = -1;
          let bestScore = 0;
          let label = '';
          const n = Math.max(rows.length, recs.length);
          for (let i = 0; i < n; i += 1) {
            const text = rows[i] ? (rows[i].innerText || '') : JSON.stringify(recs[i] || '');
            const sc = Math.max(score(text), score(recs[i] || ''));
            if (sc > bestScore) {
              bestScore = sc;
              bestIdx = i;
              label = (rows[i]?.innerText || '').replace(/\\s+/g, ' ').trim();
            }
          }
          if (bestIdx < 0 || bestScore <= 0) continue;

          grid.clearSelection?.();
          if (typeof grid.selectCheckboxes === 'function') grid.selectCheckboxes([bestIdx]);
          else if (typeof grid.selectRow === 'function') grid.selectRow(bestIdx, false);
          else if (typeof grid.selectRows === 'function') grid.selectRows([bestIdx]);

          // Fire checkbox column click handler if present
          const row = rows[bestIdx];
          const frame = row?.querySelector?.('.e-icons.e-frame, .e-checkbox-wrapper, input[type="checkbox"]');
          frame?.click?.();

          const selected = grid.getSelectedRecords?.() || (recs[bestIdx] ? [recs[bestIdx]] : []);
          for (const multi of multis) {
            try {
              const fields = multi.fields || {};
              const valueField = fields.value || 'value';
              const textField = fields.text || 'text';
              const ds = Array.isArray(multi.dataSource) ? multi.dataSource : multi.dataSource?.result || [];
              let values = selected
                .map((r) => r?.[valueField] ?? r?.[textField] ?? r?.InmateId ?? r?.inmateId ?? r?.Id ?? r?.id)
                .filter((v) => v != null && v !== '');
              if (!values.length && ds.length) {
                const match = ds.find((d) => score(d) > 0);
                if (match) values = [match[valueField] ?? match[textField] ?? match];
              }
              if (values.length) {
                // Exactly one recipient — never stack prior To chips.
                multi.value = [values[0]];
                multi.dataBind?.();
                multi.updateValue?.();
                multi.hidePopup?.();
              }
            } catch (_) {}
          }

          return { ok: true, method: 'grid-api', selected: label || String(bestIdx), score: bestScore };
        } catch (_) {}
      }

      for (const multi of multis) {
        try {
          const ds = Array.isArray(multi.dataSource) ? multi.dataSource : multi.dataSource?.result || multi.listData || [];
          if (!Array.isArray(ds) || !ds.length) continue;
          let best = null;
          let bestScore = 0;
          for (const item of ds) {
            const sc = score(item);
            if (sc > bestScore) {
              bestScore = sc;
              best = item;
            }
          }
          if (!best || bestScore <= 0) continue;
          const fields = multi.fields || {};
          const valueField = fields.value || 'value';
          const value = best[valueField] ?? best.InmateId ?? best.inmateId ?? best.Id ?? best.id ?? best;
          multi.value = [value];
          multi.dataBind?.();
          multi.hidePopup?.();
          const textField = fields.text || 'text';
          const selectedName =
            best[textField] ||
            best.name ||
            best.Name ||
            best.DisplayName ||
            best.label ||
            best.Text ||
            (typeof best === 'string' ? best : '') ||
            String(value);
          return { ok: true, method: 'multiselect-api', selected: String(selectedName).trim(), score: bestScore };
        } catch (_) {}
      }

      return { ok: false, reason: 'api-miss', gridCount: grids.length, multiCount: multis.length };
    })()`,
    true
  );
}

/**
 * Clear all recipients from the CorrLinks compose To multiselect.
 * Prevents stacking previous inmates onto the next compose.
 */
async function clearComposeToField(win) {
  return win.webContents.executeJavaScript(
    `(() => {
      const multis = [];
      const seen = new Set();
      const push = (inst) => {
        if (!inst || seen.has(inst)) return;
        seen.add(inst);
        multis.push(inst);
      };
      try {
        if (window.ej?.base?.getInstance) {
          document.querySelectorAll('.e-multiselect, .e-multi-select-wrapper, input.e-dropdownbase').forEach((el) => {
            try { push(window.ej.base.getInstance(el, 'multiselect') || window.ej.base.getInstance(el)); } catch (_) {}
          });
        }
      } catch (_) {}
      for (const multi of multis) {
        try {
          multi.value = [];
          multi.text = '';
          multi.dataBind?.();
          multi.updateValue?.();
          multi.clearAll?.();
          multi.clear?.();
        } catch (_) {}
      }
      document.querySelectorAll(
        '.e-multiselect .e-chips-close, .e-multi-select-wrapper .e-chips-close, .e-chip-delete, .e-chips .e-chips-close'
      ).forEach((btn) => {
        try { btn.click(); } catch (_) {}
      });
      return { ok: true, cleared: multis.length };
    })()`,
    true
  );
}

/**
 * Select inmate in CorrLinks compose "* To" picker.
 * Retries until To chip/value sticks (inmate id present), not just a transient checkbox flash.
 */
async function selectComposeRecipient(win, { recipientName, inmateId } = {}) {
  if (!recipientName && !inmateId) {
    return { ok: false, reason: 'No recipient name/inmateId provided' };
  }

  const filterTokens = recipientFilterTokens(recipientName, inmateId);
  const attempts = [];

  setStatus({
    state: 'compose',
    message: `Selecting To recipient: ${recipientName || inmateId}`,
  });

  // Wait for To control (poll fast).
  const waitStart = Date.now();
  while (Date.now() - waitStart < 12000) {
    const ready = await win.webContents.executeJavaScript(
      `!!(document.querySelector('.e-multiselect, .e-multi-select-wrapper'))`,
      true
    );
    if (ready) break;
    await new Promise((r) => setTimeout(r, 30));
  }

  win.focus();
  // Always start from an empty To field so prior recipients never stack.
  await clearComposeToField(win);
  await new Promise((r) => setTimeout(r, 15));

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const filterText = filterTokens[(attempt - 1) % filterTokens.length] || filterTokens[0] || '';
    setStatus({
      state: 'compose',
      message: `To select attempt ${attempt}/5 (filter: ${filterText})`,
    });

    const opened = await openToPickerAndFilter(win, filterText);
    if (!opened?.ok) {
      attempts.push({ attempt, opened });
      continue;
    }
    await new Promise((r) => setTimeout(r, 60));

    // Strategy A: Syncfusion APIs
    const api = await trySyncfusionSelectRecipient(win, { recipientName, inmateId });
    let verified = await verifyToRecipientSelected(win, { recipientName, inmateId });
    if (verified?.ok) {
      return {
        ok: true,
        selected: api?.selected || verified.chips?.[0] || inmateId || recipientName,
        method: api?.method || 'api',
        verified,
        idOk: Boolean(verified.idOk || verified.checkedInRow),
        attempts: attempt,
      };
    }

    // Strategy B: CDP trusted clicks on checkbox then name cell (fresh coords each click).
    const target = await locateRecipientClickTarget(win, { recipientName, inmateId });
    if (target?.ok) {
      for (const point of target.points || []) {
        try {
          await cdpClick(win, point.x, point.y);
        } catch (_) {
          clickAt(win, point.x, point.y);
        }
        await new Promise((r) => setTimeout(r, 25));
        verified = await verifyToRecipientSelected(win, { recipientName, inmateId });
        if (verified?.ok) {
          return {
            ok: true,
            selected: target.selected,
            method: `cdp-${point.kind}`,
            verified,
            idOk: Boolean(verified.idOk || verified.checkedInRow),
            attempts: attempt,
          };
        }
      }

      // Re-measure checkbox and click again (layout can shift after first click).
      const again = await locateRecipientClickTarget(win, { recipientName, inmateId });
      if (again?.ok && again.points?.[0]) {
        try {
          await cdpClick(win, again.points[0].x, again.points[0].y);
        } catch (_) {
          clickAt(win, again.points[0].x, again.points[0].y);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    // Commit keys / confirm buttons.
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
    await new Promise((r) => setTimeout(r, 15));
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    await new Promise((r) => setTimeout(r, 25));

    await win.webContents.executeJavaScript(
      `(() => {
        const btn = [...document.querySelectorAll('button, .e-btn')].find((b) =>
          /^(ok|select|apply|add|done)$/i.test((b.innerText || '').trim())
        );
        btn?.click();
        return !!btn;
      })()`,
      true
    );
    await new Promise((r) => setTimeout(r, 30));

    // Click outside To control to commit chips.
    clickAt(win, 40, 40);
    await new Promise((r) => setTimeout(r, 25));

    verified = await verifyToRecipientSelected(win, { recipientName, inmateId });
    attempts.push({
      attempt,
      filterText,
      api,
      target: target?.ok ? { selected: target.selected, score: target.score } : target,
      verified,
    });

    if (verified?.ok) {
      return {
        ok: true,
        selected: target?.selected || api?.selected || verified.chips?.[0] || inmateId,
        method: 'retry-commit',
        verified,
        idOk: Boolean(verified.idOk || verified.checkedInRow),
        attempts: attempt,
      };
    }
  }

  const last = attempts[attempts.length - 1];
  return {
    ok: false,
    reason: inmateId
      ? `To did not confirm inmate id ${inmateId} after retries`
      : 'Matched recipient but To selection did not stick after retries',
    detail: last,
    idOk: false,
    attempts: attempts.length,
  };
}

/**
 * Fill CorrLinks compose Subject field (Syncfusion/Angular-friendly).
 */
async function fillComposeSubject(win, subject) {
  if (!subject) return { ok: false, reason: 'Empty subject' };

  setStatus({ state: 'compose', message: `Filling subject: ${subject}` });

  const result = await win.webContents.executeJavaScript(
    `(() => {
      const subjectValue = ${JSON.stringify(subject)};
      const candidates = [
        ...document.querySelectorAll('input, textarea'),
      ];
      let el = null;
      for (const input of candidates) {
        const labelish = [
          input.getAttribute('aria-label') || '',
          input.getAttribute('placeholder') || '',
          input.getAttribute('name') || '',
          input.id || '',
          input.closest('div')?.innerText?.slice(0, 40) || '',
        ].join(' ').toLowerCase();
        if (/subject/.test(labelish) && input.type !== 'password' && input.type !== 'checkbox') {
          el = input;
          break;
        }
      }
      if (!el) {
        // Fallback: labeled "Subject" nearby
        const labels = [...document.querySelectorAll('label, span, div')];
        const lab = labels.find((n) => /^\\s*subject\\s*$/i.test((n.innerText || '').trim()));
        if (lab) {
          el = lab.parentElement?.querySelector('input, textarea') ||
            document.querySelector('input[id*="subject" i], input[name*="subject" i]');
        }
      }
      if (!el) return { ok: false, reason: 'Could not find Subject field' };

      const inst = el.ej2_instances && el.ej2_instances[0];
      if (inst) {
        inst.value = subjectValue;
        inst.dataBind?.();
        try {
          inst.trigger?.('input', { value: subjectValue });
          inst.trigger?.('change', { value: subjectValue });
        } catch (_) {}
      }

      el.focus();
      try {
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, subjectValue);
      } catch (_) {}

      const proto = el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, subjectValue);
      else el.value = subjectValue;

      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: subjectValue, inputType: 'insertText' }));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();

      return { ok: true, value: el.value, viaEj2: !!inst };
    })()`,
    true
  );

  return result;
}

/** Inspect compose page readiness for Send (To settled, Send enabled). */
async function readComposeSendReady(win) {
  try {
    return await win.webContents.executeJavaScript(
      `(() => {
        try {
          function isSendButton(el) {
            const text = String(el.innerText || el.value || el.getAttribute('aria-label') || '')
              .replace(/\\s+/g, ' ')
              .trim()
              .toLowerCase();
            return text === 'send' || text === 'send message' || /^send\\b/.test(text);
          }
          function isVisible(el) {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
          }
          // Only count VISIBLE To/multiselect spinners — Syncfusion leaves hidden panes in the DOM.
          const spinnerNodes = [...document.querySelectorAll(
            '.e-multiselect .e-spinner-pane, .e-dropdownbase .e-spinner-pane, .e-spinner-pane, .e-spin-show'
          )];
          const spinning = spinnerNodes.some((el) => {
            if (el.classList.contains('e-spin-hide')) return false;
            return isVisible(el);
          });
          const chips = [...document.querySelectorAll(
            '.e-multiselect .e-chip-content, .e-multi-select-wrapper .e-chip-content, .e-chip .e-chip-content, .e-chips .e-chip-content'
          )]
            .map((el) => (el.textContent || '').trim())
            .filter((t) => t && !/^\\+\\d+$/.test(t));
          let toInput = null;
          try {
            toInput = document.querySelector(
              '.e-multiselect input, .e-multi-select-wrapper input, #to input, [formcontrolname="to"] input'
            );
          } catch (_) {}
          const toHasValue = Boolean(
            chips.length ||
            (toInput && String(toInput.value || '').trim()) ||
            document.querySelector('.e-multiselect .e-chip, .e-chips-close, .e-chip-item')
          );
          const nodes = [...document.querySelectorAll('button, input[type="submit"], a.e-btn, .e-btn, [role="button"]')];
          const candidates = nodes
            .filter((el) => isSendButton(el) && isVisible(el))
            .map((el) => {
              const r = el.getBoundingClientRect();
              const disabled =
                Boolean(el.disabled) ||
                el.getAttribute('disabled') != null ||
                el.getAttribute('aria-disabled') === 'true' ||
                el.classList.contains('e-disabled');
              return {
                text: String(el.innerText || el.value || 'Send').trim(),
                disabled,
                x: r.left + r.width / 2,
                y: r.top + r.height / 2,
                w: r.width,
                h: r.height,
                className: String(el.className || ''),
              };
            });
          const enabled = candidates.find((c) => !c.disabled) || null;
          return {
            spinning,
            chipCount: chips.length,
            toHasValue,
            chips: chips.slice(0, 3),
            candidateCount: candidates.length,
            send: enabled,
            url: location.href,
          };
        } catch (err) {
          return {
            spinning: false,
            chipCount: 0,
            toHasValue: false,
            chips: [],
            candidateCount: 0,
            send: null,
            url: location.href,
            scriptError: String(err && err.message || err),
          };
        }
      })()`,
      true
    );
  } catch (error) {
    return {
      spinning: false,
      chipCount: 0,
      toHasValue: false,
      chips: [],
      candidateCount: 0,
      send: null,
      scriptError: error.message || String(error),
    };
  }
}

/**
 * Wait until To settles and an enabled Send button is available.
 * Phantom Syncfusion spinners must not block forever — if To+Send look ready, proceed.
 */
async function waitForComposeSendReady(win, timeoutMs = 8000) {
  const started = Date.now();
  let last = null;
  let readySince = 0;
  while (Date.now() - started < timeoutMs) {
    last = await readComposeSendReady(win);
    const toReady = Boolean(last?.chipCount > 0 || last?.toHasValue);
    const elapsed = Date.now() - started;
    const sendReady = Boolean(last?.send);
    const looksReady = sendReady && (toReady || elapsed > 400);

    if (looksReady && !last.spinning) {
      return { ok: true, ...last };
    }

    // To already selected + Send enabled, but a sticky/phantom spinner remains:
    // brief settle then send anyway.
    if (looksReady && last.spinning) {
      if (!readySince) readySince = Date.now();
      if (Date.now() - readySince >= 80) {
        return { ok: true, ignoredSpinner: true, ...last };
      }
    } else {
      readySince = 0;
    }

    await new Promise((r) => setTimeout(r, 25));
  }

  // Last chance: Send enabled and To present — click even if spinner flag stuck.
  if (last?.send && (last.chipCount > 0 || last.toHasValue)) {
    return { ok: true, forced: true, ...last };
  }

  return {
    ok: false,
    reason: last?.scriptError
      ? `Send ready script error: ${last.scriptError}`
      : last?.spinning
        ? 'To field still loading (spinner)'
        : !(last?.chipCount || last?.toHasValue)
          ? 'No To recipient before Send'
          : last?.candidateCount
            ? 'Send button still disabled'
            : 'Send button not found',
    ...last,
  };
}

const SENT_MAILBOX_URLS = Object.freeze([
  'https://www.corrlinks.com/en-US/mailbox/sent',
  'https://www.corrlinks.com/en-US/mailbox/sent-messages',
]);

/**
 * Confirm a just-sent message appears in CorrLinks Sent Messages.
 * Used when the success dialog is missed but mail often already posted.
 */
async function verifyRecentSentMessage(
  win,
  {
    recipientName = '',
    inmateId = '',
    subject = '',
    withinMinutes = 15,
    afterTimestamp = 0,
  } = {}
) {
  const idNeedle = String(inmateId || '').trim();
  const nameNeedle = String(recipientName || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!idNeedle && !nameNeedle) {
    return { ok: false, reason: 'No recipient to match in Sent' };
  }

  const prevUrl = win.webContents.getURL();
  let loadedUrl = null;
  for (const url of SENT_MAILBOX_URLS) {
    try {
      await win.loadURL(url);
      await new Promise((r) => setTimeout(r, 700));
      const landed = win.webContents.getURL();
      if (isCorrlinksLoginUrl(landed)) {
        return { ok: false, reason: 'Session lost on Sent page', sessionLost: true, url: landed };
      }
      if (/mailbox\/sent/i.test(landed) || /sent/i.test(landed)) {
        loadedUrl = landed;
        break;
      }
    } catch (_) {
      /* try next */
    }
  }
  if (!loadedUrl) {
    return { ok: false, reason: 'Could not open Sent Messages' };
  }

  // Syncfusion grid often paints a beat after navigation — wait for rows.
  for (let i = 0; i < 10; i += 1) {
    const ready = await win.webContents
      .executeJavaScript(
        `(() => {
          const rows = document.querySelectorAll('table tbody tr, .e-gridcontent tr, [role="row"]');
          let n = 0;
          for (const tr of rows) {
            if (tr.querySelectorAll('td, [role="gridcell"]').length >= 2) n += 1;
          }
          return n;
        })()`,
        true
      )
      .catch(() => 0);
    if (ready > 0) break;
    await new Promise((r) => setTimeout(r, 400));
  }

  // SPA may ignore deep-link — click Mailbox → Sent Messages if the grid is empty.
  const scraped = await win.webContents
    .executeJavaScript(
      `(() => {
        function scrape() {
          const out = [];
          const rows = [...document.querySelectorAll(
            'table tbody tr, .e-gridcontent tr, .e-row, [role="row"]'
          )];
          for (const tr of rows) {
            const cells = [...tr.querySelectorAll('td, .e-rowcell, [role="gridcell"]')]
              .map((c) => String(c.innerText || c.textContent || '').replace(/\\s+/g, ' ').trim())
              .filter(Boolean);
            if (cells.length < 2) continue;
            out.push({
              cells,
              to: cells[0] || '',
              subject: cells[1] || '',
              sentDate: cells[cells.length - 1] || '',
            });
            if (out.length >= 40) break;
          }
          return out;
        }
        let out = scrape();
        if (out.length) return out;
        const clickables = [...document.querySelectorAll('a, button, span, div[role="menuitem"], li')];
        const sentNav = clickables.find((el) => {
          const t = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          return /^sent messages$/i.test(t) || /^sent$/i.test(t);
        });
        if (sentNav) {
          try { sentNav.click(); } catch (_) {}
        }
        return scrape();
      })()`,
      true
    )
    .catch((error) => ({ __error: error.message || String(error) }));

  if (Array.isArray(scraped) && scraped.length === 0) {
    await new Promise((r) => setTimeout(r, 900));
  }
  const scrapedRows =
    Array.isArray(scraped) && scraped.length
      ? scraped
      : await win.webContents
          .executeJavaScript(
            `(() => {
              const out = [];
              const rows = [...document.querySelectorAll(
                'table tbody tr, .e-gridcontent tr, .e-row, [role="row"]'
              )];
              for (const tr of rows) {
                const cells = [...tr.querySelectorAll('td, .e-rowcell, [role="gridcell"]')]
                  .map((c) => String(c.innerText || c.textContent || '').replace(/\\s+/g, ' ').trim())
                  .filter(Boolean);
                if (cells.length < 2) continue;
                out.push({
                  cells,
                  to: cells[0] || '',
                  subject: cells[1] || '',
                  sentDate: cells[cells.length - 1] || '',
                });
                if (out.length >= 40) break;
              }
              return out;
            })()`,
            true
          )
          .catch(() => []);

  // Return to compose so multi-part / next recipient can continue.
  try {
    const back = /mailbox\/compose/i.test(String(prevUrl || '')) ? prevUrl : CORRLINKS.composeUrl;
    await win.loadURL(back);
    await new Promise((r) => setTimeout(r, 400));
  } catch (_) {}

  if (scraped?.__error) {
    return { ok: false, reason: scraped.__error, url: loadedUrl };
  }

  const rows = Array.isArray(scrapedRows) ? scrapedRows : Array.isArray(scraped) ? scraped : [];
  let match = matchRecentSentRows(rows, {
    inmateId: idNeedle,
    recipientName,
    subject,
    withinMinutes,
    afterTimestamp,
  });
  // Subject/afterTimestamp can miss (SPA lag, subject variants) — id + recent is enough.
  if (!match?.ok) {
    match = matchRecentSentRows(rows, {
      inmateId: idNeedle,
      recipientName,
      subject,
      withinMinutes: Math.max(withinMinutes, 30),
      afterTimestamp: 0,
      lenient: true,
    });
  }

  if (match?.ok) {
    return {
      ok: true,
      via: 'sent-folder',
      url: loadedUrl,
      hit: match.hits?.[0] || null,
      count: match.count || 0,
    };
  }
  return {
    ok: false,
    reason: match?.reason || 'Not found in Sent Messages',
    url: loadedUrl,
    scraped: rows.length,
  };
}

/** True when compose body looks posted (cleared or fingerprint gone). */
function composeBodyLooksSent(beforeLen, beforeHead, afterBody, expectedFingerprint = '') {
  const afterLen = Number(afterBody?.length || 0);
  const afterHead = String(afterBody?.head || '');
  if (beforeLen >= 200 && afterLen <= Math.max(40, Math.floor(beforeLen * 0.05))) {
    return { ok: true, via: 'body-cleared', afterBodyLength: afterLen };
  }
  const fp = String(expectedFingerprint || beforeHead || '').slice(0, 24);
  if (
    fp.length >= 12 &&
    beforeLen >= 200 &&
    afterLen < Math.floor(beforeLen * 0.5) &&
    afterHead &&
    !afterHead.includes(fp.slice(0, 12))
  ) {
    return { ok: true, via: 'body-fingerprint-gone', afterBodyLength: afterLen };
  }
  return { ok: false, afterBodyLength: afterLen };
}

/**
 * Click the CorrLinks compose Send button with a trusted CDP click (Syncfusion-safe).
 * Prefer the “Message successfully sent” dialog; also accept body-cleared / Sent folder
 * (false failures when the dialog was missed but mail already posted).
 */
async function clickComposeSend(
  win,
  {
    expectedFingerprint = '',
    expectedBodyLength = 0,
    recipientName = '',
    inmateId = '',
    subject = '',
  } = {}
) {
  try {
    if (isDevTestRuntime()) {
      const bodyCheck = await readComposeBodyState(win).catch(() => null);
      const chars = Number(bodyCheck?.length || expectedBodyLength || 0);
      setStatus({
        state: 'sending',
        message:
          `Dev test — Send skipped (compose only)` +
          (chars ? ` · ${chars} chars ready` : '') +
          (expectedFingerprint ? ` · “${String(expectedFingerprint).slice(0, 40)}”` : ''),
      });
      return {
        ok: true,
        skipped: true,
        dryRun: true,
        via: 'dev-skip-send',
        reason: 'Dev test — CorrLinks Send is disabled (unpackaged npm start)',
        bodyLength: chars,
        bodyHead: bodyCheck?.head || '',
      };
    }

    setStatus({
      state: 'sending',
      message: 'Waiting for Send to become ready…',
    });

    // Quick peek only — do not burn seconds waiting for a dialog that is not there.
    await dismissSendSuccessDialog(win, { waitMs: 0 }).catch(() => {});

    // Body must already be on the page before we trust Send.
    if (expectedBodyLength > 0) {
      const bodyCheck = await readComposeBodyState(win);
      if ((bodyCheck?.length || 0) < Math.floor(expectedBodyLength * 0.9)) {
        return {
          ok: false,
          reason: `Refusing Send — body too short (${bodyCheck?.length || 0}/${expectedBodyLength})`,
          bodyLength: bodyCheck?.length || 0,
          bodyHead: bodyCheck?.head || '',
        };
      }
    }

    const ready = await waitForComposeSendReady(win, 8000);
    if (!ready.ok || !ready.send) {
      return { ok: false, reason: ready.reason || 'Send not ready' };
    }

    const beforeBody = await readComposeBodyState(win);
    if (expectedBodyLength > 0 && (beforeBody?.length || 0) < Math.floor(expectedBodyLength * 0.9)) {
      return {
        ok: false,
        reason: `Refusing Send — body disappeared (${beforeBody?.length || 0}/${expectedBodyLength})`,
        bodyLength: beforeBody?.length || 0,
        bodyHead: beforeBody?.head || '',
      };
    }

    setStatus({
      state: 'sending',
      message:
        `Clicking Send (${ready.send.text})…` +
        ` · ${beforeBody?.length || 0} chars` +
        (beforeBody?.head ? ` · “${String(beforeBody.head).slice(0, 40)}…”` : '') +
        (expectedFingerprint ? ` · expect “${expectedFingerprint.slice(0, 40)}”` : ''),
    });

    // Brief settle once Send is enabled — Angular needs a moment after large paste.
    await new Promise((r) => setTimeout(r, 180));
    const sendStartedAt = Date.now();

    win.focus();
    clickAt(win, ready.send.x, ready.send.y);
    await cdpClick(win, ready.send.x, ready.send.y).catch(() => {});
    await win.webContents.executeJavaScript(
      `(() => {
        const nodes = [...document.querySelectorAll('button, input[type="submit"], a.e-btn, .e-btn')];
        const send = nodes.find((el) => {
          const text = String(el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const disabled =
            Boolean(el.disabled) ||
            el.getAttribute('disabled') != null ||
            el.getAttribute('aria-disabled') === 'true';
          return !disabled && (text === 'send' || text === 'send message' || /^send\\b/.test(text));
        });
        if (!send) return false;
        try { send.focus(); } catch (_) {}
        send.click();
        return true;
      })()`,
      true
    ).catch(() => false);

    // Give CorrLinks a beat to process before polling for the success dialog.
    await new Promise((r) => setTimeout(r, 200));
    setStatus({
      state: 'sending',
      message: 'Waiting for “Message successfully sent”…',
    });
    let successDlg = await dismissSendSuccessDialog(win, {
      waitMs: 14000,
      holdBeforeCloseMs: SEND_SUCCESS_HOLD_MS,
    });
    if (successDlg.success) {
      setStatus({
        state: 'sending',
        message: `Send confirmed (OK) · ${beforeBody?.length || 0} chars` +
          (beforeBody?.head ? ` · “${String(beforeBody.head).slice(0, 48)}”` : ''),
      });
      return {
        ok: true,
        text: ready.send.text,
        via: 'success-dialog',
        url: win.webContents.getURL(),
        successDialog: successDlg,
        bodyLength: beforeBody?.length || 0,
        bodyHead: beforeBody?.head || '',
      };
    }

    await dismissValidationDialog(win).catch(() => {});
    let url = win.webContents.getURL();
    let stillOnCompose = /mailbox\/compose/i.test(String(url || ''));
    const beforeLen = Number(beforeBody?.length || expectedBodyLength || 0);
    const beforeHead = String(beforeBody?.head || '');

    // Poll body + peek dialog — post can clear after the dialog window.
    let afterBody = null;
    for (let i = 0; i < 16; i += 1) {
      const peek = await dismissSendSuccessDialog(win, { waitMs: 0, holdBeforeCloseMs: SEND_SUCCESS_HOLD_MS }).catch(
        () => null
      );
      if (peek?.success) {
        return {
          ok: true,
          text: ready.send.text,
          via: 'success-dialog-late',
          url: win.webContents.getURL(),
          successDialog: peek,
          bodyLength: beforeLen,
          bodyHead: beforeHead,
        };
      }
      afterBody = await readComposeBodyState(win).catch(() => null);
      const cleared = composeBodyLooksSent(beforeLen, beforeHead, afterBody, expectedFingerprint);
      if (cleared.ok) {
        setStatus({
          state: 'sending',
          message: `Send confirmed (${cleared.via}) · was ${beforeLen} chars`,
        });
        return {
          ok: true,
          text: ready.send.text,
          via: cleared.via,
          url: win.webContents.getURL(),
          bodyLength: beforeLen,
          bodyHead: beforeHead,
          afterBodyLength: cleared.afterBodyLength,
        };
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    // Dialog/body miss — check Sent Messages before clicking Send again (avoids duplicates).
    if (recipientName || inmateId) {
      setStatus({
        state: 'sending',
        message: 'No success dialog — checking Sent Messages…',
      });
      const sentCheck = await verifyRecentSentMessage(win, {
        recipientName,
        inmateId,
        subject,
        withinMinutes: 30,
        afterTimestamp: sendStartedAt - 5000,
      }).catch((error) => ({ ok: false, reason: error.message || String(error) }));
      if (sentCheck?.sessionLost) {
        return {
          ok: false,
          reason: sentCheck.reason || 'Session lost while checking Sent',
          text: ready.send.text,
          url: sentCheck.url,
          bodyLength: beforeLen,
          bodyHead: beforeHead,
        };
      }
      if (sentCheck?.ok) {
        setStatus({
          state: 'sending',
          message: `Send confirmed (found in Sent) · ${recipientName || inmateId}`,
        });
        return {
          ok: true,
          text: ready.send.text,
          via: 'sent-folder',
          url: win.webContents.getURL(),
          sentCheck,
          bodyLength: beforeLen,
          bodyHead: beforeHead,
        };
      }
    }

    url = win.webContents.getURL();
    stillOnCompose = /mailbox\/compose/i.test(String(url || ''));
    afterBody = await readComposeBodyState(win).catch(() => afterBody);
    const bodyStillFull =
      beforeLen >= 200 && Number(afterBody?.length || 0) >= Math.floor(beforeLen * 0.85);

    // Retry Send only when the body still looks unsent (avoid duplicate posts).
    if (stillOnCompose && bodyStillFull) {
      const again = await readComposeSendReady(win);
      if (again?.send) {
        setStatus({
          state: 'sending',
          message: 'Still unconfirmed — retrying Send click once…',
        });
        clickAt(win, again.send.x, again.send.y);
        await cdpClick(win, again.send.x, again.send.y).catch(() => {});
        await new Promise((r) => setTimeout(r, 200));
        successDlg = await dismissSendSuccessDialog(win, {
          waitMs: 12000,
          holdBeforeCloseMs: SEND_SUCCESS_HOLD_MS,
        });
        if (successDlg.success) {
          return {
            ok: true,
            text: ready.send.text,
            via: 'success-dialog-retry',
            url: win.webContents.getURL(),
            successDialog: successDlg,
            bodyLength: beforeBody?.length || 0,
            bodyHead: beforeBody?.head || '',
          };
        }
        afterBody = await readComposeBodyState(win).catch(() => null);
        const clearedRetry = composeBodyLooksSent(beforeLen, beforeHead, afterBody, expectedFingerprint);
        if (clearedRetry.ok) {
          return {
            ok: true,
            text: ready.send.text,
            via: `${clearedRetry.via}-retry`,
            url: win.webContents.getURL(),
            bodyLength: beforeLen,
            bodyHead: beforeHead,
            afterBodyLength: clearedRetry.afterBodyLength,
          };
        }
        if (recipientName || inmateId) {
          const sentRetry = await verifyRecentSentMessage(win, {
            recipientName,
            inmateId,
            subject,
            withinMinutes: 30,
            afterTimestamp: sendStartedAt - 5000,
          }).catch(() => null);
          if (sentRetry?.ok) {
            return {
              ok: true,
              text: ready.send.text,
              via: 'sent-folder-retry',
              url: win.webContents.getURL(),
              sentCheck: sentRetry,
              bodyLength: beforeLen,
              bodyHead: beforeHead,
            };
          }
        }
        url = win.webContents.getURL();
        stillOnCompose = /mailbox\/compose/i.test(String(url || ''));
      }
    } else if (stillOnCompose && !bodyStillFull && beforeLen >= 200) {
      // Body shrank but below clear threshold — treat as posted rather than fail.
      const soft = composeBodyLooksSent(beforeLen, beforeHead, afterBody, expectedFingerprint);
      if (soft.ok || Number(afterBody?.length || 0) < Math.floor(beforeLen * 0.35)) {
        return {
          ok: true,
          text: ready.send.text,
          via: soft.ok ? soft.via : 'body-reduced',
          url,
          bodyLength: beforeLen,
          bodyHead: beforeHead,
          afterBodyLength: Number(afterBody?.length || 0),
        };
      }
    }

    return {
      ok: false,
      reason: 'Send click did not show “Message successfully sent” dialog',
      text: ready.send.text,
      url,
      stillOnCompose,
      bodyLength: beforeBody?.length || 0,
      bodyHead: beforeBody?.head || '',
      afterBodyLength: afterBody?.length || 0,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error.message || String(error),
    };
  }
}

/**
 * Paste message body into CorrLinks compose (no Send).
 */
async function fillComposeBody(win, bodyText) {
  if (bodyText == null || bodyText === '') {
    return { ok: false, reason: 'Empty body text' };
  }

  setStatus({
    state: 'compose',
    message: `Pasting message body (${String(bodyText).length} chars)…`,
  });

  const result = await win.webContents.executeJavaScript(
    `(() => {
      const bodyValue = ${JSON.stringify(String(bodyText))};

      function setNative(el, value) {
        const inst = el.ej2_instances && el.ej2_instances[0];
        if (inst) {
          inst.value = value;
          inst.dataBind?.();
          try {
            inst.trigger?.('input', { value });
            inst.trigger?.('change', { value });
          } catch (_) {}
        }
        el.focus();
        try {
          document.execCommand('selectAll', false, null);
          document.execCommand('insertText', false, value);
        } catch (_) {}
        const proto = el.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: value, inputType: 'insertText' }));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return (el.value || '').length;
      }

      // Prefer labeled Message / Body textarea
      const inputs = [...document.querySelectorAll('textarea, input:not([type="hidden"]):not([type="checkbox"]):not([type="password"]), [contenteditable="true"]')];
      let el = null;
      for (const input of inputs) {
        const hint = [
          input.getAttribute('aria-label') || '',
          input.getAttribute('placeholder') || '',
          input.getAttribute('name') || '',
          input.id || '',
          input.className || '',
          input.closest('div')?.innerText?.slice(0, 60) || '',
        ].join(' ').toLowerCase();
        if (/message|body|content|compose/.test(hint) && !/subject|password|email|to\\b/.test(hint)) {
          el = input;
          break;
        }
      }

      if (!el) {
        el = document.querySelector('textarea') ||
          document.querySelector('.e-richtexteditor [contenteditable="true"]') ||
          document.querySelector('[contenteditable="true"]');
      }
      if (!el) return { ok: false, reason: 'Could not find message body field' };

      if (el.getAttribute && el.getAttribute('contenteditable') === 'true') {
        el.focus();
        try {
          document.execCommand('selectAll', false, null);
          document.execCommand('insertText', false, bodyValue);
        } catch (_) {
          el.innerText = bodyValue;
        }
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: bodyValue, inputType: 'insertText' }));
        return { ok: true, length: (el.innerText || '').length, via: 'contenteditable' };
      }

      const length = setNative(el, bodyValue);
      // Large pastes: if insertText truncated, force value again
      if (length < bodyValue.length * 0.9) {
        const proto = el.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, bodyValue);
        else el.value = bodyValue;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }

      return {
        ok: true,
        length: (el.value || '').length,
        expected: bodyValue.length,
        via: el.tagName.toLowerCase(),
      };
    })()`,
    true
  );

  return result;
}

function isCorrlinksLoginUrl(url) {
  return /\/login(?:[/?#]|$)/i.test(String(url || ''));
}

async function goToCompose(win, {
  recipientName,
  inmateId,
  subject,
  exchangeParts = [],
  exchangeSkipped = [],
  send = false,
  skipNavigate = false,
} = {}) {
  const composedSubject = subject || buildCorrlinksSubject();
  const parts = Array.isArray(exchangeParts) ? exchangeParts : [];
  const currentPart = parts[0] || null;
  const pendingParts = parts.slice(1);

  setStatus({
    state: 'compose',
    message: skipNavigate ? 'Filling next compose…' : 'Opening mailbox compose…',
    url: CORRLINKS.composeUrl,
    subject: composedSubject,
  });
  async function loadComposeUrl() {
    try {
      await win.loadURL(CORRLINKS.composeUrl);
    } catch (error) {
      const msg = String(error?.message || error);
      if (!/ERR_ABORTED|-3/.test(msg)) throw error;
    }
  }

  if (!skipNavigate) {
    await loadComposeUrl();
    // First compose after login needs a short settle for Syncfusion To/body controls.
    await new Promise((r) => setTimeout(r, 200));
  } else {
    await new Promise((r) => setTimeout(r, 80));
  }

  let landedUrl = win.webContents.getURL();
  // CorrLinks can briefly bounce or delay auth cookies — one reload before failing.
  if (isCorrlinksLoginUrl(landedUrl)) {
    await new Promise((r) => setTimeout(r, 900));
    await loadComposeUrl();
    await new Promise((r) => setTimeout(r, 350));
    landedUrl = win.webContents.getURL();
  }
  if (isCorrlinksLoginUrl(landedUrl)) {
    return {
      url: landedUrl,
      recipient: { ok: false, reason: 'Session lost — landed on CorrLinks login (not logged in)' },
      subject: composedSubject,
      subjectResult: { ok: false, reason: 'Not on compose page' },
      bodyResult: { ok: false, reason: 'Not on compose page' },
      pastedPart: null,
      pendingParts: pendingParts.map((p) => ({
        part: p.part,
        filename: p.filename,
        url: p.url,
        characters: p.characters || p.text?.length || 0,
      })),
      exchangeSkipped,
      sessionLost: true,
    };
  }

  // Compose page can also show lock validation dialogs.
  await dismissValidationDialog(win);

  let recipient = null;
  if (recipientName || inmateId) {
    recipient = await selectComposeRecipient(win, { recipientName, inmateId });
    if (!recipient.ok) {
      setStatus({
        state: 'compose',
        message: `Compose opened but To select failed: ${recipient.reason || 'unknown'}`,
        recipient,
        subject: composedSubject,
      });
    } else {
      setStatus({
        state: 'compose',
        message: `Compose To selected: ${recipient.selected}`,
        recipient,
        subject: composedSubject,
      });
    }
  }

  const subjectResult = await fillComposeSubject(win, composedSubject);
  if (!subjectResult?.ok) {
    setStatus({
      state: 'compose',
      message: `Subject fill failed (${composedSubject}): ${subjectResult?.reason || 'unknown'}`,
      subject: composedSubject,
      subjectResult,
      recipient,
    });
  } else {
    setStatus({
      state: 'compose',
      message: `Subject set: ${composedSubject}`,
      subject: composedSubject,
      subjectResult,
      recipient,
    });
  }

  let bodyResult = null;
  if (exchangeSkipped?.length) {
    setStatus({
      state: 'compose',
      message: `Skipped empty file(s): ${exchangeSkipped.map((f) => f.filename).join(', ')}`,
      exchangeSkipped,
    });
  }

  if (!currentPart) {
    bodyResult = {
      ok: false,
      skipped: true,
      reason: parts.length === 0 && exchangeSkipped?.length
        ? 'All exchange files were empty — nothing to paste'
        : 'No exchange file parts to paste',
    };
    setStatus({
      state: 'compose',
      message: bodyResult.reason,
      bodyResult,
    });
  } else {
    // Part 2+ (and later): put CONT.. on the first line so the inmate sees continuation.
    const rawBody = currentPart.text || '';
    const isContinuation =
      Boolean(currentPart.continuation) || Number(currentPart.part) > 1;
    const bodyText = applyContinuationPrefix(rawBody, {
      part: currentPart.part,
      continuation: isContinuation,
    });
    bodyResult = await fillComposeBody(win, bodyText);
    if (bodyResult?.ok) {
      // Critical: wait until the textarea actually holds this file before Send.
      const bodyReady = await waitForComposeBodyReady(win, bodyText, 6000);
      if (!bodyReady.ok) {
        bodyResult = {
          ...bodyResult,
          ok: false,
          reason: bodyReady.reason || 'Body paste did not stick',
          bodyReady,
        };
      } else {
        bodyResult = { ...bodyResult, length: bodyReady.length, bodyReady };
      }
    }
    bodyResult = {
      ...bodyResult,
      filename: currentPart.filename,
      part: currentPart.part,
      url: currentPart.url,
      pendingCount: pendingParts.length,
      send: Boolean(send),
      continuation: isContinuation,
      pastedTextLength: bodyText.length,
    };
    setStatus({
      state: 'compose',
      message: bodyResult.ok
        ? `Pasted part ${currentPart.part}/${parts.length}: ${currentPart.filename} (${bodyText.length} chars)` +
          (send
            ? ' · sending…'
            : pendingParts.length
              ? ` · ${pendingParts.length} more part(s) pending (no send yet)`
              : ' · no send yet')
        : `Body paste failed: ${bodyResult.reason || 'unknown'}`,
      bodyResult,
      pendingParts: pendingParts.map((p) => ({
        part: p.part,
        filename: p.filename,
        characters: p.characters || p.text?.length || 0,
      })),
    });
  }

  let sendResult = null;
  if (send && bodyResult?.ok) {
    // Confirm To is still selected, then a short pause so Syncfusion binds body before Send.
    await new Promise((r) => setTimeout(r, 80));
    if (recipientName || inmateId) {
      let stillTo = await verifyToRecipientSelected(win, { recipientName, inmateId }).catch(() => null);
      if (!stillTo?.ok) {
        setStatus({
          state: 'compose',
          message: 'Re-selecting To before Send…',
          recipient,
        });
        recipient = await selectComposeRecipient(win, { recipientName, inmateId });
        await new Promise((r) => setTimeout(r, 80));
        stillTo = await verifyToRecipientSelected(win, { recipientName, inmateId }).catch(() => null);
      }
      if (inmateId && !(stillTo?.idOk || stillTo?.checkedInRow || recipient?.idOk)) {
        return {
          url: win.webContents.getURL(),
          recipient: {
            ok: false,
            reason: `To inmate id mismatch · expected ${inmateId}`,
            idOk: false,
            verified: stillTo || null,
          },
          subject: composedSubject,
          subjectResult,
          bodyResult,
          sendResult: { ok: false, reason: `To inmate id mismatch · expected ${inmateId}` },
          pastedPart: currentPart
            ? {
                part: currentPart.part,
                filename: currentPart.filename,
                characters: currentPart.text?.length || 0,
              }
            : null,
          pendingParts: pendingParts.map((p) => ({
            part: p.part,
            filename: p.filename,
            url: p.url,
            characters: p.characters || p.text?.length || 0,
          })),
          exchangeSkipped,
        };
      }
      setStatus({
        state: 'sending',
        message: `To confirmed (${stillTo?.chips?.[0] || recipient?.selected || recipientName}) — sending…`,
        recipient: { ...(recipient || {}), ...(stillTo || {}), idOk: true },
      });
    }
    const expectedLen = Number(bodyResult.pastedTextLength || currentPart.text?.length || 0);
    setStatus({
      state: 'sending',
      message: `Settling before Send · part ${currentPart.part}: ${currentPart.filename}…`,
      bodyResult,
      recipient,
      subject: composedSubject,
    });
    // Short delay before Send — body is already verified by waitForComposeBodyReady.
    await new Promise((r) => setTimeout(r, 350));
    setStatus({
      state: 'sending',
      message: `Sending part ${currentPart.part}: ${currentPart.filename} (${expectedLen} chars)…`,
      bodyResult,
      recipient,
      subject: composedSubject,
    });
    sendResult = await clickComposeSend(win, {
      expectedFingerprint: bodyFingerprint(
        applyContinuationPrefix(currentPart.text || '', {
          part: currentPart.part,
          continuation: bodyResult.continuation,
        })
      ),
      expectedBodyLength: expectedLen,
      recipientName,
      inmateId,
      subject: composedSubject,
    });
    bodyResult = {
      ...bodyResult,
      sendResult,
      sent: Boolean(sendResult?.ok),
    };
    setStatus({
      state: sendResult?.ok ? 'sending' : 'error',
      message: sendResult?.ok
        ? sendResult?.dryRun
          ? `Dev test — skipped Send for part ${currentPart.part}/${parts.length}: ${currentPart.filename}`
          : `Sent part ${currentPart.part}/${parts.length}: ${currentPart.filename}`
        : `Send failed for ${currentPart.filename}: ${sendResult?.reason || 'unknown'}`,
      bodyResult,
      sendResult,
      recipient,
      subject: composedSubject,
    });
  } else if (send && bodyResult && !bodyResult.ok) {
    setStatus({
      state: 'error',
      message: `Cannot send — body paste failed: ${bodyResult.reason || 'unknown'}`,
      bodyResult,
    });
  }

  const url = win.webContents.getURL();
  return {
    url,
    recipient,
    subject: composedSubject,
    subjectResult,
    bodyResult,
    sendResult,
    pastedPart: currentPart
      ? { part: currentPart.part, filename: currentPart.filename, characters: currentPart.text?.length || 0 }
      : null,
    pendingParts: pendingParts.map((p) => ({
      part: p.part,
      filename: p.filename,
      url: p.url,
      characters: p.characters || p.text?.length || 0,
    })),
    exchangeSkipped,
  };
}

/**
 * After a send, stay logged in and open a fresh compose for the next file.
 * Always navigate to compose URL for a clean form (avoids leftover part-1 body).
 */
async function prepareNextCompose(win) {
  await dismissSendSuccessDialog(win, { waitMs: 0 }).catch(() => {});
  await dismissValidationDialog(win).catch(() => {});

  const urlNow = win.webContents.getURL();
  if (isCorrlinksLoginUrl(urlNow)) {
    return { ok: false, sessionLost: true, url: urlNow };
  }

  setStatus({
    state: 'compose',
    message: 'Still logged in — opening fresh compose for next file…',
    url: urlNow,
  });

  try {
    await win.loadURL(CORRLINKS.composeUrl);
  } catch (error) {
    const msg = String(error?.message || error);
    if (!/ERR_ABORTED|-3/.test(msg)) throw error;
  }

  await new Promise((r) => setTimeout(r, 60));
  await dismissSendSuccessDialog(win, { waitMs: 0 }).catch(() => {});
  await dismissValidationDialog(win).catch(() => {});

  const landed = win.webContents.getURL();
  if (isCorrlinksLoginUrl(landed)) {
    return { ok: false, sessionLost: true, url: landed };
  }
  return { ok: true, url: landed, via: 'compose-url' };
}

/**
 * Compose each exchange file as its own CorrLinks message.
 * When send=true: automatically Send part 1, then 2, then 3… (single inmate or loop).
 * When send=false: paste first part only (compose preview, no Send click).
 */
async function composeAllParts(win, {
  recipientName,
  inmateId,
  subject,
  exchangeParts = [],
  exchangeSkipped = [],
  send = false,
} = {}) {
  const parts = Array.isArray(exchangeParts) ? exchangeParts : [];
  if (!send) {
    return goToCompose(win, {
      recipientName,
      inmateId,
      subject,
      exchangeParts: parts,
      exchangeSkipped,
      send: false,
    });
  }

  if (!parts.length) {
    return goToCompose(win, {
      recipientName,
      inmateId,
      subject,
      exchangeParts: [],
      exchangeSkipped,
      send: false,
    });
  }

  const sentParts = [];
  const failedParts = [];
  let lastCompose = null;

  setStatus({
    state: 'sending',
    message: `Auto-sending ${parts.length} file(s) for ${recipientName || inmateId || 'inmate'}…`,
    recipientName,
    inmateId,
  });

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const fingerprint = bodyFingerprint(part.text || '');
    setStatus({
      state: 'compose',
      message: `Auto-send ${i + 1}/${parts.length}: ${part.filename || 'file'}…` +
        (fingerprint ? ` (“${fingerprint.slice(0, 40)}”)` : ''),
      recipientName,
      inmateId,
      sendProgress: { current: i + 1, total: parts.length },
    });

    // Stay logged in — open next compose in the same session (no logout).
    if (i > 0) {
      const next = await prepareNextCompose(win);
      if (next?.sessionLost) {
        failedParts.push({
          part: part.part,
          filename: part.filename,
          reason: 'Session lost after previous send — landed on login',
        });
        break;
      }
    }

    const compose = await goToCompose(win, {
      recipientName,
      inmateId,
      subject,
      exchangeParts: [{ ...part, continuation: i > 0 }],
      exchangeSkipped: i === 0 ? exchangeSkipped : [],
      send: true,
      // Always navigate for part 1; part 2+ already opened a fresh compose URL.
      skipNavigate: i > 0,
    });
    lastCompose = compose;

    if (compose.sessionLost) {
      failedParts.push({
        part: part.part,
        filename: part.filename,
        reason: compose.recipient?.reason || 'Session lost',
      });
      break;
    }

    // Fresh Send confirm only (dialog / body clear / Sent / dry-run) — not a leaked flag.
    const sentOk = Boolean(
      sendResultLooksConfirmed(compose.sendResult) &&
        (compose.bodyResult?.ok || compose.sendResult?.via)
    );
    if (sentOk) {
      sentParts.push({
        part: part.part,
        filename: part.filename,
        characters: compose.sendResult?.bodyLength || part.characters || part.text?.length || 0,
        subject: compose.subject || subject,
        bodyHead: compose.sendResult?.bodyHead || fingerprint,
        via: compose.sendResult?.via,
      });
      setStatus({
        state: 'sending',
        message: `Sent ${i + 1}/${parts.length}: ${part.filename || 'file'}` +
          (i < parts.length - 1 ? ' · continuing to next file…' : ' · done'),
        sentParts,
        sendProgress: { current: i + 1, total: parts.length },
      });
    } else {
      failedParts.push({
        part: part.part,
        filename: part.filename,
        reason:
          compose.sendResult?.reason ||
          compose.bodyResult?.reason ||
          compose.recipient?.reason ||
          'Compose/send failed',
      });
      // Stop on first hard failure so the operator can intervene.
      break;
    }

    if (i < parts.length - 1) {
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  return {
    ...(lastCompose || {}),
    sentParts,
    failedParts,
    sendSummary: {
      total: parts.length,
      sent: sentParts.length,
      failed: failedParts.length,
    },
    pendingParts: parts.slice(sentParts.length).map((p) => ({
      part: p.part,
      filename: p.filename,
      url: p.url,
      characters: p.characters || p.text?.length || 0,
    })),
  };
}

async function attemptLogin(
  win,
  {
    email,
    password,
    label,
    clearSession = false,
    pageAlreadyLoaded = false,
    fast = false,
    /** Skip CORRLINKS_SIGNIN_DELAY_MS (account validation / Preparing workspace). */
    skipSignInDelay = false,
    /** Operator fills + clicks Login; app only watches the response. */
    awaitUserSubmit = false,
  } = {}
) {
  const wantManualLogin = Boolean(awaitUserSubmit);
  const fillOpts = {
    attempt: label,
    skipSignInDelay: Boolean(skipSignInDelay),
    awaitUserSubmit: false,
  };
  setStatus({
    state: 'loading',
    message: wantManualLogin
      ? `Opening CorrLinks for manual login (${label}: ${email})`
      : `Loading CorrLinks login (${label}: ${email})`,
    email,
    attempt: label,
  });

  // Keep CorrLinks view sized for the whole attempt — overlay must not 0×0 it mid-fill.
  setLoginGeometryLock(true);
  ensureVisibleCorrBounds(corrBounds.width >= 8 ? corrBounds : parkCorrBounds(null));

  try {
  // Always navigate first so executeJavaScript has a real document.
  // Do NOT clear cookies by default — preserves session for multi-file send.
  // pageAlreadyLoaded: caller already ran loadLoginPage in parallel with downloads.
  // fast: account probes — shorter waits (skipCompose path).
  if (!pageAlreadyLoaded) {
    await loadLoginPage(win, {
      clearSession: Boolean(clearSession),
      timeoutMs: fast ? 4500 : 25000,
      fast: Boolean(fast),
    });
  }

  // Full manual login: show the form, do not fill or click — wait for the operator.
  if (wantManualLogin) {
    const existing = await detectAlreadyLoggedIn(win).catch(() => null);
    if (existing?.already) {
      const existingEmail = String(existing.email || '').toLowerCase();
      const targetEmail = String(email || '').toLowerCase();
      if (!clearSession && (!existingEmail || existingEmail === targetEmail)) {
        return {
          state: 'success',
          message: `Already logged in as ${existing.email || email} — reusing session`,
          email,
          attempt: label,
          loggedIn: true,
          url: win.webContents.getURL(),
          manualSubmit: true,
        };
      }
      setStatus({
        state: 'logout',
        message: `Clearing session so you can log in as ${email}`,
        email,
        attempt: label,
      });
      await forceLogoutExistingSession(win);
    }

    const ready = await waitForLoginForm(win, fast ? 8000 : 45000, fast ? { pollMs: 20 } : {});
    if (!ready.ok && !ready.pendingManual) {
      return {
        state: ready.pendingManual ? 'manual' : 'error',
        message: ready.message || 'Login form not ready for manual login',
        url: ready.info?.url || win.webContents.getURL(),
        email,
        attempt: label,
        detail: ready.info,
        manualSubmit: true,
      };
    }

    await awakenLoginFields(win).catch(() => null);
    setStatus({
      state: 'manual',
      message: `Type email/password for ${email} and click Login — watching for response…`,
      email,
      attempt: label,
    });

    const result = await waitForManualLoginSubmit(win, {
      email,
      attempt: label,
      timeoutMs: fast ? 180000 : 240000,
    });

    if (result.ok) {
      return {
        state: 'success',
        message: result.message,
        url: result.url,
        email,
        attempt: label,
        loggedIn: true,
        manualSubmit: true,
      };
    }
    if (result.pendingManual) {
      return {
        state: 'manual',
        message: result.message,
        url: result.url,
        email,
        attempt: label,
        manualSubmit: true,
      };
    }
    if (result.locked) {
      return {
        state: 'locked',
        message: result.message,
        url: result.url,
        email,
        attempt: label,
        locked: true,
        loggedIn: result.loggedIn === true,
        dialogDismissed: result.dialogDismissed === true,
        manualSubmit: true,
      };
    }
    return {
      state:
        result.message && classifyAuthMessage(result.message) === 'rejected'
          ? 'rejected'
          : 'timeout',
      message: result.message,
      url: result.url,
      email,
      attempt: label,
      locked: false,
      manualSubmit: true,
    };
  }

  // Fast path: login form already on screen — fill immediately (no toast/dialog wait).
  let fillResult = null;
  const quick = await inspectPage(win).catch(() => null);
  if (quick?.hasLoginForm) {
    setStatus({
      state: 'filling',
      message: `Filling credentials (${label})`,
      url: quick.url || null,
      email,
      attempt: label,
    });
    void clearAuthToasts(win).catch(() => {});
    fillResult = await fillAndSubmit(win, email, password, fillOpts);
  } else if (!fast) {
    await clearAuthToasts(win).catch(() => {});
    await dismissValidationDialog(win, {
      waitMs: clearSession ? 40 : 60,
    }).catch(() => {});
  } else {
    void clearAuthToasts(win).catch(() => {});
  }

  // Reuse an existing session when it is already the target account (dashboard OR
  // "already logged in" interstitial). Only force-logout when switching accounts
  // or clearSession was requested — otherwise probes falsely fail after a good manual login.
  let existing = !fillResult?.ok ? await detectAlreadyLoggedIn(win) : null;
  if (!fillResult?.ok && existing?.already) {
    const existingEmail = (existing.email || '').toLowerCase();
    const targetEmail = String(email || '').toLowerCase();
    const sameAccount = !existingEmail || existingEmail === targetEmail;
    const canReuse = !clearSession && sameAccount;

    if (canReuse) {
      const who = existing.email || email;
      setStatus({
        state: 'success',
        message: `Already logged in as ${who} — reusing session`,
        email,
        attempt: label,
        loggedIn: true,
        url: win.webContents.getURL(),
      });
      return {
        state: 'success',
        message: `Already logged in as ${who} — reusing session`,
        email,
        attempt: label,
        loggedIn: true,
        url: win.webContents.getURL(),
      };
    }

    setStatus({
      state: 'logout',
      message: existingEmail && existingEmail !== targetEmail
        ? `Already logged in as ${existing.email} — forcing logout to switch to ${email}`
        : `Clearing CorrLinks session before login as ${email}`,
      email,
      attempt: label,
    });
    await forceLogoutExistingSession(win);
  }

  async function ensureLoginFormReady(timeoutMs) {
    const formOpts = fast ? { pollMs: 20 } : {};
    let ready = await waitForLoginForm(win, timeoutMs, formOpts);
    if (ready.ok) return ready;
    const again = await detectAlreadyLoggedIn(win).catch(() => null);
    if (ready.alreadyLoggedIn || again?.already) {
      const who = (ready.email || again?.email || '').toLowerCase();
      const targetEmail = String(email || '').toLowerCase();
      // Same account appeared mid-wait — treat as logged in (do not keep force-logging out).
      if (!clearSession && (!who || who === targetEmail)) {
        return {
          ok: true,
          reusedSession: true,
          info: again || ready.info,
          email: ready.email || again?.email || email,
        };
      }
      setStatus({
        state: 'logout',
        message: `Already logged in as ${ready.email || again?.email || 'session'} — forcing logout`,
        email,
        attempt: label,
      });
      await forceLogoutExistingSession(win);
      ready = await waitForLoginForm(win, Math.min(timeoutMs, fast ? 4500 : 30000), formOpts);
      const still = await detectAlreadyLoggedIn(win).catch(() => null);
      if (!ready.ok && still?.already) {
        const stillEmail = (still.email || '').toLowerCase();
        if (!clearSession && (!stillEmail || stillEmail === targetEmail)) {
          return {
            ok: true,
            reusedSession: true,
            info: still,
            email: still.email || email,
          };
        }
      }
    }
    return ready;
  }

  if (!fillResult?.ok) {
  const ready = await ensureLoginFormReady(fast ? 4500 : 45000);
  if (ready.reusedSession) {
    const who = ready.email || email;
    return {
      state: 'success',
      message: `Already logged in as ${who} — reusing session`,
      email,
      attempt: label,
      loggedIn: true,
      url: win.webContents.getURL(),
    };
  }
  if (!ready.ok) {
    return {
      state: ready.pendingManual ? 'manual' : 'error',
      message: ready.message,
      url: ready.info?.url || win.webContents.getURL(),
      email,
      attempt: label,
      detail: ready.info,
    };
  }

  setStatus({
    state: 'filling',
    message: `Filling credentials (${label})`,
    url: win.webContents.getURL(),
    email,
    attempt: label,
  });

  // Don't block credential fill on toast/dialog cleanup after Send.
  if (fast) {
    void clearAuthToasts(win).catch(() => {});
  } else {
    await clearAuthToasts(win);
    await dismissValidationDialog(win).catch(() => {});
  }

  fillResult = await fillAndSubmit(win, email, password, fillOpts);
  } // end !fillResult?.ok (form wait + fill)
  // Syncfusion empty bind: hard-reload login once, wait for EJ2, then refill.
  if (
    !fillResult.ok &&
    (fillResult.needsReload ||
      /Angular\/Syncfusion still empty|Could not bind (email|password)|Could not find (email|password) field/i.test(
        String(fillResult.reason || '')
      ))
  ) {
    setStatus({
      state: 'loading',
      message: `Login fields empty — reloading CorrLinks form (${label})`,
      email,
      attempt: label,
    });
    try {
      await win.loadURL(CORRLINKS.loginUrl);
    } catch (error) {
      const msg = String(error?.message || error);
      if (!/ERR_ABORTED|-3/.test(msg)) throw error;
    }
    const readyAfterReload = await waitForLoginForm(win, fast ? 6000 : 20000, fast ? { pollMs: 20 } : {});
    if (readyAfterReload?.ok) {
      await waitForLoginControlsReady(win, fast ? 3500 : 9000);
      setStatus({
        state: 'filling',
        message: `Filling credentials after reload (${label})`,
        url: win.webContents.getURL(),
        email,
        attempt: label,
      });
      fillResult = await fillAndSubmit(win, email, password, fillOpts);
    }
  }

  // Missing email/password: if still on the login form, reload (Intel logout thrash
  // often leaves a broken page with no password field). Only force-logout when
  // we are clearly on an authenticated interstitial.
  const missingLoginFields =
    !fillResult.ok &&
    (fillResult.needsLogout ||
      /could not find (email|password) field/i.test(String(fillResult.reason || '')));
  const shouldForceLogoutForFill =
    !fillResult.ok &&
    (fillResult.alreadyLoggedIn || missingLoginFields);
  if (shouldForceLogoutForFill) {
    const fillEmail = String(fillResult.email || '').toLowerCase();
    const targetEmail = String(email || '').toLowerCase();
    // Same account already logged in — don't thrash logout; session is usable.
    if (!clearSession && fillResult.alreadyLoggedIn && (!fillEmail || fillEmail === targetEmail)) {
      return {
        state: 'success',
        message: `Already logged in as ${fillResult.email || email} — reusing session`,
        email,
        attempt: label,
        loggedIn: true,
        url: win.webContents.getURL(),
      };
    }

    const pageNow = await inspectPage(win).catch(() => null);
    const stillOnLoginForm =
      Boolean(pageNow?.hasLoginForm) ||
      (/\/login/i.test(String(pageNow?.url || win.webContents.getURL() || '')) &&
        Boolean(pageNow?.hasEmail || pageNow?.hasPassword));

    if (missingLoginFields && stillOnLoginForm && !fillResult.alreadyLoggedIn) {
      setStatus({
        state: 'loading',
        message: `Login fields missing — reloading CorrLinks form (${label})`,
        email,
        attempt: label,
      });
      try {
        await win.loadURL(CORRLINKS.loginUrl);
      } catch (error) {
        const msg = String(error?.message || error);
        if (!/ERR_ABORTED|-3/.test(msg)) throw error;
      }
      const readyAfterReload = await waitForLoginForm(win, fast ? 8000 : 20000, fast ? { pollMs: 20 } : {});
      if (readyAfterReload?.ok) {
        await awakenLoginFields(win).catch(() => null);
        await waitForLoginControlsReady(win, fast || IS_INTEL_MAC ? 6000 : 9000);
        setStatus({
          state: 'filling',
          message: `Filling credentials after reload (${label})`,
          url: win.webContents.getURL(),
          email,
          attempt: label,
        });
        fillResult = await fillAndSubmit(win, email, password, fillOpts);
      }
    } else {
      setStatus({
        state: 'logout',
        message: `Login fields missing — forcing logout${fillResult.email ? ` (${fillResult.email})` : ''}`,
        email,
        attempt: label,
      });
      await forceLogoutExistingSession(win);
      const readyAfterLogout = await waitForLoginForm(win, fast ? 6000 : 30000);
      if (readyAfterLogout.alreadyLoggedIn || readyAfterLogout.reusedSession) {
        const who = readyAfterLogout.email || fillResult.email || email;
        const whoKey = String(who || '').toLowerCase();
        if (!clearSession && (!whoKey || whoKey === targetEmail)) {
          return {
            state: 'success',
            message: `Already logged in as ${who} — reusing session`,
            email,
            attempt: label,
            loggedIn: true,
            url: win.webContents.getURL(),
          };
        }
      }
      if (!readyAfterLogout.ok) {
        return {
          state: readyAfterLogout.pendingManual ? 'manual' : 'error',
          message: readyAfterLogout.message || fillResult.reason,
          url: readyAfterLogout.info?.url || win.webContents.getURL(),
          email,
          attempt: label,
          detail: { fillResult, readyAfterLogout },
        };
      }
      setStatus({
        state: 'filling',
        message: `Filling credentials after force logout (${label})`,
        url: win.webContents.getURL(),
        email,
        attempt: label,
      });
      await awakenLoginFields(win).catch(() => null);
      fillResult = await fillAndSubmit(win, email, password, fillOpts);
    }
  }
  if (!fillResult.ok) {
    // Last chance: interstitial for the target account counts as logged in.
    if (fillResult.alreadyLoggedIn && !clearSession) {
      const fillEmail = String(fillResult.email || '').toLowerCase();
      const targetEmail = String(email || '').toLowerCase();
      if (!fillEmail || fillEmail === targetEmail) {
        return {
          state: 'success',
          message: `Already logged in as ${fillResult.email || email} — reusing session`,
          email,
          attempt: label,
          loggedIn: true,
          url: win.webContents.getURL(),
        };
      }
    }
    return {
      state: 'error',
      message: fillResult.reason || 'Failed to fill login form',
      email,
      attempt: label,
      detail: fillResult,
    };
  }

  setStatus({
    state: 'submitting',
    message: `Submitted login (${label}) — waiting for result`,
    email,
    attempt: label,
  });

  // Probes previously used 8s — too short for slow SPA nav after a single Login click.
  const result = await waitForLoginResult(win, fast ? 22000 : 45000);

  if (result.ok) {
    return {
      state: 'success',
      message: result.message,
      url: result.url,
      email,
      attempt: label,
      loggedIn: true,
    };
  }

  if (result.pendingManual) {
    return {
      state: 'manual',
      message: result.message,
      url: result.url,
      email,
      attempt: label,
    };
  }

  if (result.locked) {
    return {
      state: 'locked',
      message: result.message,
      url: result.url,
      email,
      attempt: label,
      locked: true,
      loggedIn: result.loggedIn === true,
      dialogDismissed: result.dialogDismissed === true,
    };
  }

  return {
    state: result.message && classifyAuthMessage(result.message) === 'rejected' ? 'rejected' : 'timeout',
    message: result.message,
    url: result.url,
    email,
    attempt: label,
    locked: false,
  };
  } finally {
    setLoginGeometryLock(false);
  }
}

function summarizeCompose(compose) {
  const toMsg = compose.recipient?.ok
    ? `To=${compose.recipient.selected}`
    : compose.recipient
      ? `To failed (${compose.recipient.reason || 'n/a'})`
      : 'To skipped';
  const subMsg = compose.subjectResult?.ok
    ? `Subject=${compose.subject}`
    : `Subject failed (${compose.subject || 'n/a'})`;
  const bodyMsg = compose.bodyResult?.ok
    ? `Pasted ${compose.pastedPart?.filename || 'body'} (${compose.pastedPart?.characters || 0} chars)`
    : compose.bodyResult?.skipped
      ? compose.bodyResult.reason
      : `Body paste failed (${compose.bodyResult?.reason || 'n/a'})`;
  const sendSummary = compose.sendSummary;
  let pendingMsg = '';
  if (sendSummary) {
    pendingMsg =
      ` · sent ${sendSummary.sent}/${sendSummary.total}` +
      (sendSummary.failed ? ` · ${sendSummary.failed} failed` : '');
  } else if (compose.sendResult?.ok || compose.bodyResult?.sent) {
    pendingMsg = ' · sent';
  } else if (compose.pendingParts?.length) {
    pendingMsg = ` · ${compose.pendingParts.length} more file(s) queued (no send yet)`;
  } else {
    pendingMsg = ' · no send yet';
  }
  return { toMsg, subMsg, bodyMsg, pendingMsg };
}

async function applyComposeToStatus(win, status, composeArgs) {
  const canCompose = status.state === 'success' || (status.state === 'locked' && status.loggedIn);
  if (!canCompose) {
    return setStatus(status);
  }
  const windowGone = () => !getLiveWebContents(win);

  if (windowGone()) {
    return setStatus({
      ...status,
      state: 'error',
      sent: false,
      loggedIn: false,
      message: 'CorrLinks window was closed before compose',
      subjectResult: undefined,
      bodyResult: undefined,
      recipient: undefined,
    });
  }

  try {
    const compose = await composeAllParts(win, composeArgs);
    const { toMsg, subMsg, bodyMsg, pendingMsg } = summarizeCompose(compose);
    const sendFailed = Boolean(compose.sendSummary?.failed);
    const sentAny = Number(compose.sendSummary?.sent) > 0;
    const subjectFailed = compose.subjectResult && compose.subjectResult.ok === false;
    // Partial send still counts as sent — failed leftover parts stay in failedParts.
    const hardFail =
      (!sentAny && (sendFailed || subjectFailed || compose.recipient?.ok === false));
    return setStatus({
      ...status,
      state: hardFail ? 'error' : status.state === 'success' ? 'success' : status.state,
      message:
        status.state === 'success'
          ? `Logged in — ${toMsg} · ${subMsg} · ${bodyMsg}${pendingMsg}`
          : `${status.message} — ${toMsg} · ${subMsg} · ${bodyMsg}${pendingMsg}`,
      url: compose.url || CORRLINKS.composeUrl,
      recipient: compose.recipient || null,
      subject: compose.subject || null,
      subjectResult: compose.subjectResult || null,
      bodyResult: compose.bodyResult || null,
      sendResult: compose.sendResult || null,
      sentParts: compose.sentParts || [],
      failedParts: compose.failedParts || [],
      sendSummary: compose.sendSummary || null,
      pastedPart: compose.pastedPart || null,
      pendingParts: compose.pendingParts || [],
      exchangeSkipped: compose.exchangeSkipped || [],
      sent: sentAny,
    });
  } catch (error) {
    const msg = String(error?.message || error);
    const aborted = /destroyed|Object has been destroyed|force.?stop/i.test(msg);
    return setStatus({
      ...status,
      state: 'error',
      sent: false,
      loggedIn: aborted ? false : status.loggedIn,
      message: aborted
        ? `Aborted — CorrLinks window closed during compose (${msg})`
        : `Failed to open compose: ${msg}`,
      // Avoid renderer logging a fake "Subject failed" from a stale subject string.
      subjectResult: undefined,
      bodyResult: undefined,
      recipient: undefined,
    });
  }
}

async function downloadExchangeParts(
  inmate,
  fetchFileText,
  { exchangeFiles = null, quiet = false } = {}
) {
  const exchange = inmate?.inmate_exchange || {};
  // Explicit array (including []) wins; null/undefined falls back to inmate sendable.
  const sendable = Array.isArray(exchangeFiles)
    ? exchangeFiles
    : Array.isArray(exchange.sendable)
      ? exchange.sendable
      : [];
  const skipped = Array.isArray(exchangeFiles)
    ? []
    : Array.isArray(exchange.skipped)
      ? exchange.skipped
      : [];
  const hasInlineText = sendable.some((file) => file?.text != null && String(file.text) !== '');
  if ((!hasInlineText && typeof fetchFileText !== 'function') || !sendable.length) {
    return { exchangeParts: [], exchangeSkipped: skipped };
  }
  if (!quiet) {
    setStatus({
      state: 'exchange',
      message:
        sendable.length === 1
          ? `Downloading exchange file: ${sendable[0].filename}`
          : `Downloading ${sendable.length} exchange files…`,
    });
  }
  const exchangeParts = await Promise.all(
    sendable.map(async (file) => {
      if (file?.text != null && String(file.text) !== '') {
        return {
          ...file,
          text: String(file.text),
          characters: file.characters ?? String(file.text).length,
          cached: true,
        };
      }
      const got = await fetchFileText(file.url);
      return {
        ...file,
        text: got.text || '',
        characters: got.characters ?? (got.text || '').length,
        cached: Boolean(got?.cached),
      };
    })
  );
  // Keep part order stable for compose.
  exchangeParts.sort((a, b) => Number(a.part || 0) - Number(b.part || 0));
  return { exchangeParts, exchangeSkipped: skipped };
}

/**
 * Login with primary corrlinks_account first.
 * If CorrLinks reports the account is locked, retry with second_corrlinks_account.
 * Pass skipCompose:true to leave a logged-in session for later composeForInmate calls.
 */
async function loginToCorrlinks({
  email,
  password,
  secondEmail,
  secondPassword,
  recipientName,
  inmateId,
  exchangeParts = [],
  exchangeSkipped = [],
  /** Optional promise — resolved just before compose so login isn't blocked by downloads. */
  exchangePartsPromise = null,
  skipCompose = false,
  subject = null,
  send = false,
  clearSession = false,
  pageAlreadyLoaded = false,
  attemptLabel = 'primary',
  /** Shorter nav/form/result waits (probes + single-inmate send). */
  fast = false,
  /** Operator fills + clicks Login; automation only classifies the response. */
  awaitUserSubmit = false,
} = {}) {
  if (!email || !password) {
    throw new Error('Primary corrlinks email and password are required');
  }

  const win = getOrCreateWindow();
  if (!skipCompose) {
    ensureVisibleCorrBounds(preferredLivePaneBounds(), { fill: true });
  }
  win.show();
  win.focus();

  setStatus({
    state: 'starting',
    message: `Opening CorrLinks for ${attemptLabel} ${email}`,
    email,
    attempt: attemptLabel,
    recipientName: recipientName || null,
    inmateId: inmateId || null,
    exchangePartCount: Array.isArray(exchangeParts) ? exchangeParts.length : 0,
    skipCompose: Boolean(skipCompose),
    send: Boolean(send),
  });

  async function resolveExchangeParts() {
    let parts = Array.isArray(exchangeParts) ? exchangeParts : [];
    let skipped = Array.isArray(exchangeSkipped) ? exchangeSkipped : [];
    if (exchangePartsPromise) {
      const pending = exchangePartsPromise;
      let settled = false;
      const mark = pending.then(
        (v) => {
          settled = true;
          return v;
        },
        (e) => {
          settled = true;
          throw e;
        }
      );
      // Only show download wait if login finished first and files are still in flight.
      await Promise.race([
        mark,
        new Promise((r) => setTimeout(r, 120)),
      ]);
      if (!settled) {
        setStatus({
          state: 'exchange',
          message: 'Finishing exchange file download…',
          email,
          attempt: attemptLabel,
        });
      }
      const got = await mark;
      parts = got?.exchangeParts || parts;
      skipped = got?.exchangeSkipped || skipped;
    }
    return { parts, skipped };
  }

  async function finishWithCompose(status) {
    if (skipCompose) {
      const canStay =
        status.state === 'success' || (status.state === 'locked' && status.loggedIn);
      return setStatus({
        ...status,
        message: canStay
          ? status.state === 'success'
            ? `Logged in as ${status.email || email} — ready for recipients`
            : `${status.message} — session usable for recipients`
          : status.message,
      });
    }
    const { parts, skipped } = await resolveExchangeParts();
    return applyComposeToStatus(win, status, {
      recipientName,
      inmateId,
      exchangeParts: parts,
      exchangeSkipped: skipped,
      subject,
      send: Boolean(send),
    });
  }

  const useFast = Boolean(fast) || Boolean(skipCompose);
  // Always wait after fill before clicking Login (default 2s), including Preparing workspace.
  // Manual fill skips the auto-click (operator clicks Login).
  const skipSignInDelay = false;
  const wantManualSubmit = Boolean(awaitUserSubmit);
  const primary = await attemptLogin(win, {
    email,
    password,
    label: attemptLabel,
    clearSession: Boolean(clearSession),
    pageAlreadyLoaded: Boolean(pageAlreadyLoaded),
    // Account probes + single-inmate send use shorter nav/form/result waits.
    fast: useFast,
    skipSignInDelay,
    awaitUserSubmit: wantManualSubmit,
  });
  setStatus(primary);

  if (primary.state === 'success' || primary.state === 'manual') {
    if (primary.state === 'manual') return getStatus();
    return finishWithCompose(primary);
  }

  if (primary.state === 'locked') {
    if (!secondEmail || !secondPassword || wantManualSubmit) {
      // Single-account probe (no fallback requested) — don't imply "missing second".
      // Manual login also stops here so the operator can retry that account themselves.
      return finishWithCompose({
        ...primary,
        message: primary.loggedIn
          ? primary.message
          : skipCompose
            ? `Account locked (${primary.message})`
            : `Primary account locked (${primary.message}) and no second_corrlinks_account available`,
      });
    }

    setStatus({
      state: 'fallback',
      message: `Primary locked — switching to second account immediately…`,
      email: secondEmail,
      attempt: 'second',
      primaryError: primary.message,
    });

    // Drop lock dialog + session fast, then login as second (no long pauses).
    await dismissValidationDialog(win, { waitMs: 80 }).catch(() => {});
    await clearCorrlinksSession(win);
    const second = await attemptLogin(win, {
      email: secondEmail,
      password: secondPassword,
      label: 'second',
      clearSession: true,
      fast: useFast,
      skipSignInDelay,
    });

    const finalSecond = {
      ...second,
      primaryError: primary.message,
      usedSecondAccount: true,
    };

    if (finalSecond.state === 'timeout') {
      forceCloseCorrWindow();
      return setStatus({
        ...finalSecond,
        message: `${finalSecond.message} — CorrLinks window force-closed`,
      });
    }

    return finishWithCompose(finalSecond);
  }

  // Only fall back on lock — other primary failures stop here.
  if (primary.state === 'timeout') {
    forceCloseCorrWindow();
    return setStatus({
      ...getStatus(),
      message: `${primary.message} — CorrLinks window force-closed`,
    });
  }

  return getStatus();
}

/**
 * Create the CorrLinks embed and start navigating to login immediately so the
 * webview paints while the renderer finishes prep / SportsData sync.
 * Pass bounds from the renderer so the view is never created at 0×0.
 */
async function warmCorrlinksPanel(options = {}) {
  if (!hostWindow || hostWindow.isDestroyed()) {
    return { ok: false, message: 'Control window is not ready' };
  }
  const slot = String(options.slot || '').toLowerCase() === 'accounts' ? 'accounts' : 'loop';
  const refresh = options.refresh !== false;
  if (slot === 'accounts') {
    setActiveCorrSlot('accounts');
    if (options.bounds) {
      setCorrBounds({ ...options.bounds, slot: 'accounts', force: true });
    }
    const win = getOrCreateAccountsWindow();
    corrBoundsHold = true;
    win.show();
    win.focus();
    setStatus({
      state: 'loading',
      message: 'Opening CorrLinks accounts…',
      url: CORRLINKS.loginUrl,
    });
    if (refresh) {
      void win.loadURL(CORRLINKS.loginUrl).catch((error) => {
        const msg = String(error?.message || error);
        if (!/ERR_ABORTED|-3/.test(msg)) {
          console.warn('[corrlinks] accounts warm loadURL:', msg);
        }
      });
    }
    applyAccountsViewBounds(accountsBounds);
    return {
      ok: true,
      slot: 'accounts',
      bounds: { ...accountsBounds },
      visible: accountsBounds.width >= 8 && accountsBounds.height >= 8,
      hold: corrBoundsHold,
    };
  }

  setActiveCorrSlot('loop');
  hideAccountsCorrView();
  ensureVisibleCorrBounds(options.bounds || preferredLivePaneBounds(), {
    fill: Boolean(options.fill),
  });
  const win = getOrCreateLoopWindow();
  ensureVisibleCorrBounds(options.bounds || preferredLivePaneBounds(), {
    fill: Boolean(options.fill),
  });
  corrBoundsHold = true;
  win.show();
  win.focus();
  setStatus({
    state: 'loading',
    message: 'Opening CorrLinks…',
    url: CORRLINKS.loginUrl,
  });
  if (refresh) {
    void win.loadURL(CORRLINKS.loginUrl).catch((error) => {
      const msg = String(error?.message || error);
      if (!/ERR_ABORTED|-3/.test(msg)) {
        console.warn('[corrlinks] warm loadURL:', msg);
      }
    });
  }
  applyCorrViewBounds(corrBounds);
  return {
    ok: true,
    slot: 'loop',
    bounds: { ...corrBounds },
    visible: corrBounds.width >= 8 && corrBounds.height >= 8,
    hold: corrBoundsHold,
  };
}

async function loginInmate(
  inmate,
  {
    fetchFileText,
    subject = null,
    exchangeFiles = null,
    send = false,
    /** 'primary' | 'second' — same choice the loop regroup uses */
    preferVia = null,
    /** Exact login email override (wins over preferVia when it matches primary/second). */
    loginEmail = null,
  } = {}
) {
  const primary = inmate?.corrlinks_account || {};
  const second = inmate?.second_corrlinks_account || {};

  const want = String(loginEmail || '').trim().toLowerCase();
  const secondKey = String(second.email || '').trim().toLowerCase();
  const useSecond =
    (want && secondKey && want === secondKey) ||
    (!want && String(preferVia || '').toLowerCase() === 'second' && second.email && second.password);

  // Loop-style: when a specific account is chosen, login that account only (no surprise fallback).
  const email = useSecond ? second.email : primary.email;
  const password = useSecond ? second.password : primary.password;
  const secondEmail = useSecond ? null : second.email;
  const secondPassword = useSecond ? null : second.password;
  // Do not hard-clear just because via=second — reuse when already on that account.
  // attemptLogin force-logouts only when switching away from a different session.
  const clearSession = false;

  // Paint the embed first — downloads finish in the background before compose/send.
  setActiveCorrSlot('loop');
  const win = getOrCreateLoopWindow();
  ensureVisibleCorrBounds(preferredLivePaneBounds(), { fill: true });
  corrBoundsHold = true;
  win.show();
  win.focus();
  setStatus({
    state: 'loading',
    message: `Preparing CorrLinks login (${useSecond ? 'second' : 'primary'}: ${email})`,
    email,
    attempt: useSecond ? 'second' : 'primary',
  });
  // Quiet: login status owns the UI; files are usually already prefetched on select.
  const downloadPromise = downloadExchangeParts(inmate, fetchFileText, {
    exchangeFiles,
    quiet: true,
  });
  try {
    // Prefer the already-warming login page; short budget for single-send.
    await loadLoginPage(win, {
      clearSession,
      timeoutMs: 4500,
      fast: true,
    });
    ensureVisibleCorrBounds(preferredLivePaneBounds(), { fill: true });
  } catch (error) {
    const msg = String(error?.message || error || 'Failed to load CorrLinks login');
    if (/object has been destroyed|corrlinks panel was closed|force.?stop/i.test(msg)) {
      return setStatus({
        state: 'error',
        sent: false,
        loggedIn: false,
        message: `Aborted — CorrLinks window closed (${msg})`,
      });
    }
    throw error;
  }

  const run = () =>
    loginToCorrlinks({
      email,
      password,
      secondEmail,
      secondPassword,
      recipientName: inmate?.name || null,
      inmateId: inmate?.inmate_id || null,
      exchangeParts: [],
      exchangeSkipped: [],
      exchangePartsPromise: downloadPromise,
      subject,
      send: Boolean(send),
      // Session already cleared + login page loaded above.
      clearSession: false,
      pageAlreadyLoaded: true,
      attemptLabel: useSecond ? 'second' : 'primary',
      // Inmate send/login: short form/result waits.
      fast: true,
    });

  try {
    return await run();
  } catch (error) {
    const msg = String(error?.message || error);
    if (/object has been destroyed|corrlinks panel was closed|force.?stop/i.test(msg)) {
      return setStatus({
        state: 'error',
        sent: false,
        loggedIn: false,
        message: `Aborted — CorrLinks window closed (${msg})`,
      });
    }
    throw error;
  }
}

/**
 * Account login only — no compose. Used by the grouped loop before recipients.
 */
async function loginAccount(
  { email, password, secondEmail, secondPassword } = {},
  _options = {}
) {
  // Account-only probes must start from a clean session (no inherited cookies/dialogs).
  const run = async () => {
    const useLoop = Boolean(_options.fillPane);
    setActiveCorrSlot(useLoop ? 'loop' : 'accounts');
    const win = useLoop ? getOrCreateLoopWindow() : getOrCreateAccountsWindow();
    if (useLoop) {
      ensureVisibleCorrBounds(preferredLivePaneBounds(), { fill: true });
    }
    // Keep a real-sized pane for the whole probe — 0×0 / hidden views never mount Syncfusion.
    setLoginGeometryLock(true);
    if (useLoop) {
      ensureVisibleCorrBounds(corrBounds.width >= 8 ? corrBounds : parkCorrBounds(null));
    } else {
      setCorrBounds({
        ...(accountsBounds.width >= 8 ? accountsBounds : parkCorrBounds(null)),
        slot: 'accounts',
        force: true,
      });
    }
    win.show();
    win.focus();
    return loginToCorrlinks({
      email,
      password,
      secondEmail,
      secondPassword,
      skipCompose: true,
      clearSession: true,
      attemptLabel: 'primary',
      awaitUserSubmit: Boolean(_options.awaitUserSubmit),
    });
  };

  try {
    return await run();
  } catch (error) {
    const msg = String(error?.message || error);
    // Recreated panel / mid-navigation races — hard reset once and retry.
    if (/script failed to execute|object has been destroyed/i.test(msg)) {
      forceCloseCorrWindow();
      await new Promise((r) => setTimeout(r, 200));
      return run();
    }
    throw error;
  }
}

/** Logout / clear CorrLinks session so the next account probe starts clean. */
async function logoutCorrlinksSession() {
  if (!hostWindow || hostWindow.isDestroyed()) {
    return setStatus({ state: 'idle', message: 'No CorrLinks host window' });
  }
  if (!getCorrWebContents()) {
    return setStatus({ state: 'idle', message: 'No CorrLinks session' });
  }
  const win = getOrCreateWindow();
  await forceLogoutExistingSession(win);
  return setStatus({
    state: 'idle',
    message: 'Logged out of CorrLinks — ready for next account',
    loggedIn: false,
  });
}

/**
 * Compose for one inmate on an already-logged-in CorrLinks session.
 * Does not attempt login.
 */
async function composeForInmate(
  inmate,
  { fetchFileText, subject = null, exchangeFiles = null, send = false } = {}
) {
  if (!inmate) throw new Error('Inmate is required for compose');
  setActiveCorrSlot('loop');
  const win = getOrCreateLoopWindow();
  ensureVisibleCorrBounds(preferredLivePaneBounds(), { fill: true });
  win.show();
  win.focus();

  const { exchangeParts, exchangeSkipped } = await downloadExchangeParts(inmate, fetchFileText, {
    exchangeFiles,
  });
  const recipientName = inmate?.name || null;
  const inmateId = inmate?.inmate_id || null;

  // Clear prior recipient send flags so a leaked sent:true cannot look successful.
  setStatus(
    freshSendStatusReset({
      state: 'compose',
      message: `Composing for ${recipientName || inmateId || inmate.id}…`,
      recipientName,
      inmateId,
      exchangePartCount: exchangeParts.length,
      send: Boolean(send),
    })
  );

  try {
    const compose = await composeAllParts(win, {
      recipientName,
      inmateId,
      exchangeParts,
      exchangeSkipped,
      subject,
      send: Boolean(send),
    });
    if (compose.sessionLost) {
      return setStatus(
        freshSendStatusReset({
          state: 'error',
          message: compose.recipient?.reason || 'Session lost — not logged in',
          url: compose.url || null,
          recipient: compose.recipient || null,
          loggedIn: false,
          sessionLost: true,
          recipientIdMatched: false,
        })
      );
    }
    const { toMsg, subMsg, bodyMsg, pendingMsg } = summarizeCompose(compose);
    const sentAny = Number(compose.sendSummary?.sent) > 0;
    const sendFailed = Boolean(compose.sendSummary?.failed);
    const subjectFailed = compose.subjectResult && compose.subjectResult.ok === false;
    const recipientIdMatched = inmateId
      ? Boolean(
          compose.recipient?.idOk ||
            compose.recipient?.verified?.idOk ||
            compose.recipient?.verified?.checkedInRow
        )
      : true;
    const hardFail =
      !sentAny &&
      (sendFailed ||
        subjectFailed ||
        compose.recipient?.ok === false ||
        (Boolean(send) && inmateId && !recipientIdMatched));
    const draft = {
      state: hardFail ? 'error' : sentAny || compose.recipient?.ok ? 'success' : 'error',
      message:
        inmateId && !recipientIdMatched && Boolean(send)
          ? `To inmate id mismatch · expected ${inmateId}`
          : `${toMsg} · ${subMsg} · ${bodyMsg}${pendingMsg}`,
      url: compose.url || CORRLINKS.composeUrl,
      recipient: compose.recipient || null,
      subject: compose.subject || null,
      subjectResult: compose.subjectResult || null,
      bodyResult: compose.bodyResult || null,
      sendResult: compose.sendResult || null,
      sentParts: compose.sentParts || [],
      failedParts: compose.failedParts || [],
      sendSummary: compose.sendSummary || {
        total: exchangeParts.length,
        sent: 0,
        failed: 0,
      },
      pastedPart: compose.pastedPart || null,
      pendingParts: compose.pendingParts || [],
      exchangeSkipped: compose.exchangeSkipped || [],
      loggedIn: true,
      sessionLost: false,
      recipientIdMatched,
      // Only true when this compose confirmed a Send — never leftover merge.
      sent: sentAny && recipientIdMatched,
    };
    if (Boolean(send) && !composeSendConfirmed(draft)) {
      draft.state = 'error';
      draft.sent = false;
    }
    return setStatus(draft);
  } catch (error) {
    return setStatus(
      freshSendStatusReset({
        state: 'error',
        message: `Compose failed: ${error.message || String(error)}`,
        recipientName,
        inmateId,
      })
    );
  }
}

module.exports = {
  loginToCorrlinks,
  loginInmate,
  loginAccount,
  composeForInmate,
  logoutCorrlinksSession,
  getStatus,
  getOrCreateWindow,
  warmCorrlinksPanel,
  forceCloseCorrWindow,
  clearAndCloseCorrWindow,
  setHostWindow,
  setCorrBounds,
  setCorrBoundsHold,
  selectComposeRecipient,
  clearComposeToField,
  fillComposeSubject,
  fillComposeBody,
  clickComposeSend,
  goToCompose,
  composeAllParts,
  reloadCorrlinksPanel,
  openCorrlinksExternal,
  clearCorrlinksPanelSession,
  zoomCorrlinksPanel,
  hasCorrlinksPanelSession,
};
