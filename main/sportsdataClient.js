const axios = require('axios');
const { CookieJar } = require('tough-cookie');
const { getSportsDataConfig } = require('./config');

function extractCsrfToken(html) {
  if (!html || typeof html !== 'string') return null;

  const patterns = [
    /name="_token"\s+value="([^"]+)"/i,
    /name='_token'\s+value='([^']+)'/i,
    /value="([^"]+)"\s+name="_token"/i,
    /<meta\s+name="csrf-token"\s+content="([^"]+)"/i,
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return match[1];
  }

  return null;
}

function mapCredential(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const email = raw.email || raw.gmail || raw.corrlinks_email || '';
  const password = raw.password || '';
  if (!email && !password) return null;
  return {
    email: email || null,
    gmail: raw.gmail || email || null,
    corrlinks_email: raw.corrlinks_email || email || null,
    password: password || null,
    google_password: raw.google_password || null,
  };
}

/**
 * New API shape: data.inmate_accounts[] with nested corrlinks_account + second_corrlinks_account.
 * Legacy shape data.groups{} is still accepted as a fallback.
 */
function normalizeInmateAccounts(payload) {
  const data = payload?.data || {};
  const { normalizeExchangeFiles } = require('./exchangeFiles');

  if (Array.isArray(data.inmate_accounts)) {
    return data.inmate_accounts.map((inmate) => ({
      id: inmate.id,
      name: inmate.name || '',
      inmate_id: inmate.inmate_id || null,
      sub_options: inmate.sub_options || null,
      sub_exp_date: inmate.sub_exp_date || null,
      status: inmate.status || 'none',
      facility: inmate.facility || null,
      corrlinks_account: mapCredential(inmate.corrlinks_account),
      second_corrlinks_account: mapCredential(inmate.second_corrlinks_account),
      inmate_exchange: normalizeExchangeFiles(inmate.inmate_exchange),
    }));
  }

  // Legacy grouped shape → flatten to inmate rows when possible.
  const groups = data.groups || {};
  const flattened = [];
  for (const [key, group] of Object.entries(groups)) {
    const primary = mapCredential({
      email: group.gmail || group.corrlinks_email || key,
      password: group.password,
      google_password: group.google_password,
    });
    const inmates = Array.isArray(group.inmate_accounts) ? group.inmate_accounts : [];
    if (!inmates.length) {
      flattened.push({
        id: key,
        name: key,
        inmate_id: null,
        sub_options: null,
        sub_exp_date: null,
        status: 'none',
        facility: null,
        corrlinks_account: primary,
        second_corrlinks_account: null,
      });
      continue;
    }
    for (const inmate of inmates) {
      flattened.push({
        id: inmate.id,
        name: inmate.name || '',
        inmate_id: inmate.inmate_id || null,
        sub_options: inmate.sub_options || null,
        sub_exp_date: inmate.sub_exp_date || null,
        status: inmate.status || 'none',
        facility: inmate.facility || null,
        corrlinks_account: primary,
        second_corrlinks_account: mapCredential(
          inmate.second_corrlinks_account
            ? { email: inmate.second_corrlinks_account, password: null }
            : null
        ),
      });
    }
  }
  return flattened;
}

/** @deprecated use normalizeInmateAccounts */
function normalizeGroups(payload) {
  return normalizeInmateAccounts(payload);
}

function asCookieList(setCookie) {
  if (!setCookie) return [];
  return Array.isArray(setCookie) ? setCookie : [setCookie];
}

class SportsDataClient {
  constructor() {
    this.jar = new CookieJar();
    this.authenticated = false;
    this.lastError = null;
    /** @type {Map<string, { text: string, characters: number, cachedAt: number }>} */
    this.exchangeFileCache = new Map();
    /** In-flight downloads keyed by URL (dedupe parallel prefetch/send). */
    this.exchangeFileInflight = new Map();

    this.http = axios.create({
      timeout: 30000,
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 400,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });

    this.http.interceptors.request.use(async (config) => {
      const url = this.resolveUrl(config);
      const cookie = await this.jar.getCookieString(url);
      if (cookie) {
        config.headers = config.headers || {};
        config.headers.Cookie = cookie;
      }
      return config;
    });

    this.http.interceptors.response.use(async (response) => {
      const url = this.resolveUrl(response.config);
      for (const cookie of asCookieList(response.headers['set-cookie'])) {
        await this.jar.setCookie(cookie, url);
      }
      return response;
    });
  }

  resetSession() {
    this.jar = new CookieJar();
    this.authenticated = false;
    this.lastError = null;
    this.exchangeFileCache.clear();
    this.exchangeFileInflight.clear();
  }

  getCachedExchangeFile(url) {
    const key = String(url || '').trim();
    if (!key) return null;
    return this.exchangeFileCache.get(key) || null;
  }

  /**
   * Prefetch exchange TXT bodies so single-send compose does not wait on download.
   * @param {Array<{ url?: string }|string>} filesOrUrls
   */
  async prefetchExchangeFiles(filesOrUrls = []) {
    const urls = [
      ...new Set(
        (Array.isArray(filesOrUrls) ? filesOrUrls : [])
          .map((item) => (typeof item === 'string' ? item : item?.url))
          .map((u) => String(u || '').trim())
          .filter(Boolean)
      ),
    ];
    if (!urls.length) return { ok: true, cached: 0, fetched: 0 };
    let cached = 0;
    let fetched = 0;
    await Promise.all(
      urls.map(async (url) => {
        if (this.getCachedExchangeFile(url)) {
          cached += 1;
          return;
        }
        await this.fetchExchangeFileText(url);
        fetched += 1;
      })
    );
    return { ok: true, cached, fetched, total: urls.length };
  }

  resolveUrl(config) {
    const base = config.baseURL || '';
    if (/^https?:\/\//i.test(config.url)) return config.url;
    return `${base}${config.url}`;
  }

  getConfig() {
    return getSportsDataConfig();
  }

  async requestWithRedirects(method, url, options = {}, maxHops = 8) {
    let currentUrl = url;
    let currentMethod = method;
    let currentOptions = { ...options };
    let lastResponse = null;

    for (let hop = 0; hop < maxHops; hop += 1) {
      const response = await this.http.request({
        method: currentMethod,
        url: currentUrl,
        ...currentOptions,
        maxRedirects: 0,
        validateStatus: (status) => status >= 200 && status < 400,
      });
      lastResponse = response;

      if (![301, 302, 303, 307, 308].includes(response.status)) {
        return response;
      }

      const location = response.headers.location;
      if (!location) return response;

      currentUrl = new URL(location, currentUrl).toString();
      if ([301, 302, 303].includes(response.status) && currentMethod.toUpperCase() !== 'HEAD') {
        // Browser-like: POST redirects become GET without body.
        currentMethod = 'GET';
        currentOptions = {
          headers: {
            ...(currentOptions.headers || {}),
            Accept: currentOptions.headers?.Accept || 'text/html,application/xhtml+xml',
          },
        };
        delete currentOptions.data;
      }
    }

    return lastResponse;
  }

  async login() {
    const { baseUrl, email, password } = this.getConfig();
    if (!email || !password) {
      throw new Error('SPORTSDATA_EMAIL and SPORTSDATA_PASSWORD must be set in .env');
    }

    this.authenticated = false;
    this.lastError = null;

    const loginPage = await this.requestWithRedirects('GET', `${baseUrl}/login`);
    const html = typeof loginPage.data === 'string' ? loginPage.data : '';
    const csrf = extractCsrfToken(html);
    if (!csrf) {
      throw new Error('Could not find CSRF token on SportsData login page');
    }

    const body = new URLSearchParams({
      _token: csrf,
      email,
      password,
      remember: 'true',
    });

    const authResponse = await this.http.post(`${baseUrl}/authenticate`, body.toString(), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: baseUrl,
        Referer: `${baseUrl}/login`,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 400,
    });

    const location = authResponse.headers.location || '';
    let finalHtml = typeof authResponse.data === 'string' ? authResponse.data : '';
    let redirectedTo = location || null;

    if (location) {
      const follow = await this.requestWithRedirects('GET', new URL(location, baseUrl).toString(), {
        headers: {
          Referer: `${baseUrl}/login`,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });
      redirectedTo = follow.request?.res?.responseUrl || follow.config.url || redirectedTo;
      finalHtml = typeof follow.data === 'string' ? follow.data : finalHtml;
    }

    const stillOnLogin =
      /\/login/i.test(String(redirectedTo || '')) ||
      (/name="password"/i.test(finalHtml) &&
        /loginForm|Authenticate|Login to your account/i.test(finalHtml));

    if (stillOnLogin && !location) {
      this.lastError = 'SportsData login failed — check email/password';
      throw new Error(this.lastError);
    }

    // If we got a redirect away from login, treat as success even if HTML sniff is ambiguous.
    if (/\/login/i.test(String(redirectedTo || '')) && /invalid|credentials|incorrect/i.test(finalHtml)) {
      this.lastError = 'SportsData login failed — check email/password';
      throw new Error(this.lastError);
    }

    if (!location && stillOnLogin) {
      this.lastError = 'SportsData login failed — check email/password';
      throw new Error(this.lastError);
    }

    this.authenticated = true;
    return { ok: true, email, redirectedTo };
  }

  async ensureAuth() {
    if (!this.authenticated) {
      await this.login();
    }
  }

  async fetchCorrlinksAccounts(retry = true) {
    const { baseUrl } = this.getConfig();
    await this.ensureAuth();

    try {
      const response = await this.http.get(`${baseUrl}/api/v1/insidescore/corrlinks-accounts`, {
        headers: {
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `${baseUrl}/insidescore/corrlinks-accounts`,
        },
        maxRedirects: 0,
        validateStatus: (status) => status >= 200 && status < 500,
      });

      const isLoginRedirect =
        [301, 302, 303].includes(response.status) ||
        response.status === 401 ||
        response.status === 419 ||
        (typeof response.data === 'string' && /Login to your account/i.test(response.data));

      if (isLoginRedirect) {
        this.authenticated = false;
        if (!retry) {
          throw new Error('SportsData session expired and re-login failed');
        }
        await this.login();
        return this.fetchCorrlinksAccounts(false);
      }

      if (response.status !== 200 || !response.data?.status) {
        const message =
          (typeof response.data === 'object' && response.data?.message) ||
          `Unexpected SportsData response (HTTP ${response.status})`;
        throw new Error(message);
      }

      const accounts = normalizeInmateAccounts(response.data);
      // Daily TXT URLs come only from this payload; drop cached bodies so same
      // storage URL is re-fetched after SportsData regenerates the file.
      this.exchangeFileCache.clear();
      this.exchangeFileInflight.clear();
      return {
        ok: true,
        message: response.data.message || 'Corrlinks accounts loaded.',
        accounts,
        inmateCount: response.data?.data?.inmate_count ?? accounts.length,
        exchangeDate: response.data?.data?.exchange_date || null,
      };
    } catch (error) {
      this.lastError = error.message;
      throw error;
    }
  }

  /**
   * Download an Inmate Exchange TXT file (session cookie required for some storage paths).
   * Results are cached so select → send does not re-download the same part.
   */
  async fetchExchangeFileText(url) {
    if (!url) throw new Error('Exchange file URL is required');
    const key = String(url).trim();
    const hit = this.exchangeFileCache.get(key);
    if (hit?.text != null) {
      return {
        ok: true,
        url: key,
        text: hit.text,
        characters: hit.characters ?? hit.text.length,
        cached: true,
      };
    }

    const inflight = this.exchangeFileInflight.get(key);
    if (inflight) return inflight;

    const downloadOnce = async () => {
      await this.ensureAuth();
      const response = await this.http.get(key, {
        headers: {
          Accept: 'text/plain,text/*,*/*',
          Referer: `${this.getConfig().baseUrl}/insidescore/inmate-exchange`,
        },
        responseType: 'text',
        transformResponse: [(data) => data],
        maxRedirects: 5,
        timeout: 15000,
        validateStatus: (status) => status >= 200 && status < 400,
      });
      return typeof response.data === 'string' ? response.data : String(response.data ?? '');
    };

    const job = (async () => {
      let text = await downloadOnce();
      if (/Login to your account/i.test(text) && /name="password"/i.test(text)) {
        this.authenticated = false;
        await this.login();
        text = await downloadOnce();
      }

      const result = {
        ok: true,
        url: key,
        text,
        characters: text.length,
        cached: false,
      };
      this.exchangeFileCache.set(key, {
        text,
        characters: text.length,
        cachedAt: Date.now(),
      });
      return result;
    })().finally(() => {
      this.exchangeFileInflight.delete(key);
    });

    this.exchangeFileInflight.set(key, job);
    return job;
  }

  /**
   * GET|POST /api/v1/insidescore/inmate-exchange/all
   * Optional ?date=YYYY-MM-DD. Supports a single data object or an array of { date, file, url }.
   */
  async fetchInmateExchangeAll({ date = null, method = 'GET' } = {}, retry = true) {
    const { baseUrl } = this.getConfig();
    await this.ensureAuth();

    const params = new URLSearchParams();
    const dateValue = String(date || '').trim();
    if (dateValue) params.set('date', dateValue);
    const qs = params.toString();
    const url = `${baseUrl}/api/v1/insidescore/inmate-exchange/all${qs ? `?${qs}` : ''}`;
    const httpMethod = String(method || 'GET').toUpperCase() === 'POST' ? 'post' : 'get';

    const response = await this.http.request({
      url,
      method: httpMethod,
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: `${baseUrl}/insidescore/inmate-exchange`,
      },
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 500,
    });

    const isLoginRedirect =
      [301, 302, 303].includes(response.status) ||
      response.status === 401 ||
      response.status === 419 ||
      (typeof response.data === 'string' && /Login to your account/i.test(response.data));

    if (isLoginRedirect) {
      this.authenticated = false;
      if (!retry) throw new Error('SportsData session expired and re-login failed');
      await this.login();
      return this.fetchInmateExchangeAll({ date: dateValue || null, method: httpMethod }, false);
    }

    if (response.status !== 200 || !response.data?.status) {
      const message =
        (typeof response.data === 'object' && response.data?.message) ||
        `Unexpected SportsData response (HTTP ${response.status})`;
      return { ok: false, items: [], message };
    }

    const raw = response.data.data;
    // Prefer data.generations[] (history list). Fall back to array or single {date,file,url}.
    let list = [];
    if (Array.isArray(raw?.generations) && raw.generations.length) {
      list = raw.generations;
    } else if (Array.isArray(raw)) {
      list = raw;
    } else if (raw && (raw.url || raw.file)) {
      list = [raw];
    }

    const items = list
      .filter((item) => item && (item.url || item.file))
      .map((item) => {
        const file = item.file || null;
        const filename =
          item.filename ||
          (file ? String(file).split('/').pop() : null) ||
          'all.txt';
        return {
          date: item.date || raw?.date || null,
          file,
          filename,
          url: item.url || null,
        };
      })
      .filter((item) => item.url);

    if (!items.length) {
      return {
        ok: false,
        items: [],
        message: response.data.message || 'No Inmate Exchange All file available',
      };
    }

    return {
      ok: true,
      items,
      // Convenience fields for the latest / primary file
      date: raw?.date || items[0].date,
      file: raw?.file || items[0].file,
      url: raw?.url || items[0].url,
      message: response.data.message || 'Inmate Exchange All generated.',
    };
  }

  /**
   * Manual All export generate — POST /inmate-exchange/all (?date= optional).
   */
  async generateInmateExchangeAll({ date = null } = {}) {
    return this.fetchInmateExchangeAll({ date, method: 'POST' });
  }

  /**
   * GET /api/v1/insidescore/inmate-exchange/weekly
   * Optional ?league=NFL | CFB | NCAAFB
   */
  async fetchInmateExchangeWeekly({ league = null, withCharacters = true } = {}, retry = true) {
    const { baseUrl } = this.getConfig();
    await this.ensureAuth();

    const params = new URLSearchParams();
    if (league) params.set('league', String(league).trim());
    const qs = params.toString();
    const url = `${baseUrl}/api/v1/insidescore/inmate-exchange/weekly${qs ? `?${qs}` : ''}`;

    const response = await this.http.get(url, {
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: `${baseUrl}/insidescore/inmate-exchange`,
      },
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 500,
    });

    const isLoginRedirect =
      [301, 302, 303].includes(response.status) ||
      response.status === 401 ||
      response.status === 419 ||
      (typeof response.data === 'string' && /Login to your account/i.test(response.data));

    if (isLoginRedirect) {
      this.authenticated = false;
      if (!retry) throw new Error('SportsData session expired and re-login failed');
      await this.login();
      return this.fetchInmateExchangeWeekly({ league, withCharacters }, false);
    }

    if (response.status !== 200 || !response.data?.status) {
      const message =
        (typeof response.data === 'object' && response.data?.message) ||
        `Unexpected SportsData response (HTTP ${response.status})`;
      return { ok: false, updates: [], message };
    }

    const payload = response.data.data || {};
    const list = Array.isArray(payload.updates) ? payload.updates : [];
    const updates = [];
    const downloadErrors = [];

    for (let index = 0; index < list.length; index += 1) {
      const item = list[index];
      if (!item?.url || item.empty) continue;
      let characters = null;
      // Always prove the storage TXT exists — API meta can list a URL that 404s.
      try {
        const file = await this.fetchExchangeFileText(item.url);
        characters = file.characters;
      } catch (error) {
        const status = error?.response?.status;
        const name =
          item.filename || String(item.file || '').split('/').pop() || item.url;
        downloadErrors.push(
          status
            ? `${name} HTTP ${status}`
            : `${name}: ${error.message || String(error)}`
        );
        continue;
      }
      if (!withCharacters) characters = null;
      const leagueCode = String(item.league || league || '').toUpperCase();
      const displayLeague =
        leagueCode === 'NCAAFB' || leagueCode === 'CFB' ? 'CFB' : leagueCode || 'Weekly';
      updates.push({
        part: index + 1,
        league: displayLeague,
        apiLeague: leagueCode || null,
        label: item.label || 'Weekly Update',
        date: item.date || payload.week_start || null,
        dates: item.dates || payload.week_dates || [],
        week_start: item.week_start || payload.week_start || null,
        week_end: item.week_end || payload.week_end || null,
        filename: item.filename || String(item.file || '').split('/').pop() || 'weekly.txt',
        file: item.file || null,
        url: item.url,
        characters,
        empty: Boolean(item.empty),
      });
    }

    if (!updates.length) {
      return {
        ok: false,
        updates: [],
        week_start: payload.week_start || null,
        week_end: payload.week_end || null,
        message: downloadErrors.length
          ? `Weekly file not ready on SportsData (${downloadErrors.join('; ')})`
          : response.data.message || 'No weekly update files available',
      };
    }

    return {
      ok: true,
      updates,
      week_start: payload.week_start || null,
      week_end: payload.week_end || null,
      message: response.data.message || 'Weekly updates ready',
    };
  }

  /**
   * History rows from /inmate-exchange/all only — no multi-day probing.
   */
  async fetchInmateExchangeHistory({ withCharacters = true } = {}) {
    const meta = await this.fetchInmateExchangeAll();
    if (!meta.ok || !meta.items?.length) {
      return {
        ok: true,
        count: 0,
        rows: [],
        skippedNoOdds: 0,
        message: meta.message || 'No Inmate Exchange All file available',
      };
    }

    const rows = [];
    let skippedNoOdds = 0;
    for (const item of meta.items) {
      let characters = null;
      let text = '';
      try {
        // Always peek at content so "No odds for …" days can be hidden from the table.
        const file = await this.fetchExchangeFileText(item.url);
        text = file.text || '';
        characters = withCharacters ? file.characters : null;
      } catch (_) {
        characters = null;
        text = '';
      }

      if (/no odds\s+for/i.test(text)) {
        skippedNoOdds += 1;
        continue;
      }

      rows.push({
        date: item.date || null,
        file: item.file || 'all.txt',
        filename:
          item.filename ||
          String(item.file || '')
            .split('/')
            .pop() ||
          'all.txt',
        url: item.url,
        characters: withCharacters ? characters : characters ?? (text ? text.length : null),
        ok: true,
      });
    }

    rows.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    return {
      ok: true,
      count: rows.length,
      rows,
      skippedNoOdds,
      message: meta.message || null,
    };
  }
}

module.exports = {
  SportsDataClient,
  normalizeInmateAccounts,
  normalizeGroups,
  mapCredential,
  extractCsrfToken,
};
