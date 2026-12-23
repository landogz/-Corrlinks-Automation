/**
 * BOBO NFL board from SportsData (live by default).
 * GET {BOBO_BASE_URL}/api/v1/bobos/nfl?date=YYYY-MM-DD
 */

const { SportsDataClient } = require('../sportsdataClient');
const { getSportsDataConfig, getBobosBaseUrl } = require('../config');
const { bobosFileDateForSend } = require('./dates');

function rewriteBobosFileUrl(url, baseUrl) {
  const raw = String(url || '').trim();
  const base = String(baseUrl || '').replace(/\/$/, '');
  if (!raw) return null;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(raw)) {
    return `${base}${raw.replace(/^https?:\/\/[^/]+/i, '')}`;
  }
  if (raw.startsWith('/')) return `${base}${raw}`;
  if (!/^https?:\/\//i.test(raw)) return `${base}/${raw.replace(/^\.\//, '')}`;
  return raw;
}

function createBobosSession() {
  const client = new SportsDataClient();
  client.getConfig = () => ({
    ...getSportsDataConfig(),
    baseUrl: getBobosBaseUrl(),
  });
  return client;
}

let bobosSession = null;

function getBobosSession() {
  if (!bobosSession) bobosSession = createBobosSession();
  return bobosSession;
}

function resetBobosSession() {
  if (bobosSession) bobosSession.resetSession();
  bobosSession = null;
}

/**
 * @param {{ date?: string|null, sendNyDate?: string|null }} opts
 */
async function fetchBobosNflBoard({ date = null, sendNyDate = null } = {}, retry = true) {
  const fileDate = String(date || bobosFileDateForSend(sendNyDate) || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fileDate)) {
    return { ok: false, updates: [], message: 'BOBO NFL needs a YYYY-MM-DD file date' };
  }

  const client = getBobosSession();
  const { baseUrl } = client.getConfig();
  await client.ensureAuth();

  const url = `${baseUrl}/api/v1/bobos/nfl?date=${encodeURIComponent(fileDate)}`;
  const response = await client.http.get(url, {
    headers: {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: `${baseUrl}/bobos`,
    },
    maxRedirects: 0,
    validateStatus: (status) => status >= 200 && status < 500,
  });

  const isLoginRedirect =
    [301, 302, 303].includes(response.status) ||
    response.status === 401 ||
    response.status === 419 ||
    (typeof response.data === 'string' && /Login to your account|Unauthenticated/i.test(response.data)) ||
    (typeof response.data === 'object' && /Unauthenticated/i.test(String(response.data?.message || '')));

  if (isLoginRedirect) {
    if (!retry) {
      return { ok: false, updates: [], date: fileDate, message: 'BOBO NFL login failed' };
    }
    client.authenticated = false;
    await client.login();
    return fetchBobosNflBoard({ date: fileDate, sendNyDate }, false);
  }

  if (response.status !== 200 || !response.data?.status) {
    const message =
      (typeof response.data === 'object' && response.data?.message) ||
      `BOBO NFL request failed (HTTP ${response.status})`;
    return { ok: false, updates: [], date: fileDate, message };
  }

  const data = response.data.data || {};
  const files = Array.isArray(data.files) ? data.files : [];
  const fullText = typeof data.text === 'string' ? data.text : '';
  const updates = [];

  for (let index = 0; index < files.length; index += 1) {
    const item = files[index] || {};
    const fileUrl = rewriteBobosFileUrl(item.url || data.url, baseUrl);
    let text = '';
    if (files.length === 1 && fullText) {
      text = fullText;
    } else if (fileUrl) {
      try {
        const got = await client.fetchExchangeFileText(fileUrl);
        text = got.text || '';
      } catch (error) {
        return {
          ok: false,
          updates: [],
          date: fileDate,
          message: `BOBO file not ready (${item.filename || fileUrl}): ${error.message || error}`,
        };
      }
    }
    if (!text && fullText && files.length === 1) text = fullText;
    updates.push({
      part: Number(item.part) || index + 1,
      filename: item.filename || data.filename || `nfl-part-${index + 1}.txt`,
      url: fileUrl,
      path: item.path || null,
      characters: text ? text.length : Number(item.characters) || 0,
      text,
      date: data.date || fileDate,
      empty: Boolean(data.empty),
    });
    if (fileUrl && text) {
      client.exchangeFileCache.set(fileUrl, {
        text,
        characters: text.length,
        cachedAt: Date.now(),
      });
    }
  }

  if (!updates.length && fullText) {
    updates.push({
      part: 1,
      filename: data.filename || 'nfl.txt',
      url: rewriteBobosFileUrl(data.url, baseUrl),
      path: data.file || null,
      characters: fullText.length,
      text: fullText,
      date: data.date || fileDate,
      empty: Boolean(data.empty),
    });
    const cachedUrl = updates[updates.length - 1].url;
    if (cachedUrl && fullText) {
      client.exchangeFileCache.set(cachedUrl, {
        text: fullText,
        characters: fullText.length,
        cachedAt: Date.now(),
      });
    }
  }

  if (!updates.length) {
    return {
      ok: false,
      updates: [],
      date: fileDate,
      message: response.data.message || 'No BOBO NFL files available',
    };
  }

  return {
    ok: true,
    updates,
    date: data.date || fileDate,
    empty: Boolean(data.empty),
    rows: Number(data.rows) || 0,
    message: response.data.message || 'BOBO NFL board ready',
  };
}

module.exports = {
  fetchBobosNflBoard,
  resetBobosSession,
  rewriteBobosFileUrl,
  getBobosSession,
};
