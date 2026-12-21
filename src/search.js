"use strict";

const http2 = require("node:http2");

const log = require("./logger").defaultLogger;
const { DEFAULT_COUNTRY, localeForCountry, normalizeCountry } = require("./qobuz_location");

const HTTP_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
};

const BANDCAMP_API_URL = "https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic";
const QOBUZ_API_URL = "https://www.qobuz.com/api.json/0.2/album/search";
const DEFAULT_QOBUZ_APP_ID = "712109809";
const FALLBACK_QOBUZ_APP_IDS = ["231339556", "546568742"];
const TIMEOUT_MS = 10000;
const MAX_RETRIES = 3;
const CACHE_TTL_MS = 10 * 60 * 1000;
const RESULT_LIMIT = 1;
const MIN_MATCH_SCORE = 240;
const EDITION_MARKERS =
  /\b(?:deluxe|edition|expanded|remaster(?:ed)?|anniversary|bonus|version|mono|stereo|explicit)\b/g;

const responseCache = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildUrl(url, params) {
  const next = new URL(url);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        next.searchParams.set(key, String(value));
      }
    }
  }
  return next.toString();
}

function getCached(key) {
  const cached = responseCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    responseCache.delete(key);
    return null;
  }
  return cached.value;
}

function setCached(key, value) {
  responseCache.set(key, {
    value,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

// Single attempt over Node's built-in fetch (undici, HTTP/1.1).
async function requestJsonFetchOnce(finalUrl, { method, headers, body }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const resp = await fetch(finalUrl, {
      method,
      headers: { ...HTTP_HEADERS, ...(headers || {}) },
      body,
      signal: controller.signal,
    });

    if (resp.ok) {
      const data = await resp.json();
      return { ok: true, data, status: resp.status };
    }

    return { ok: false, status: resp.status, error: new Error(`HTTP ${resp.status}`) };
  } catch (error) {
    // A non-JSON 200 (bot challenge) lands here via resp.json() throwing; it is
    // reported as status-less so the caller retries instead of treating it as final.
    return { ok: false, status: null, error };
  } finally {
    clearTimeout(timer);
  }
}

// Single attempt over HTTP/2. Bandcamp's edge serves an HTML bot-challenge page to
// undici's HTTP/1.1 TLS fingerprint but answers HTTP/2 clients with JSON (measured
// live 2026-12-04, issue #87: 12/12 fetch requests challenged, 3/3 http2 requests
// returned JSON for the same URL/headers). Built-in module, no new dependency.
function requestJsonH2Once(finalUrl, { method, headers, body }) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(finalUrl);
    } catch (error) {
      resolve({ ok: false, status: null, error });
      return;
    }
    const session = http2.connect(target.origin);
    const reqHeaders = {
      ":method": method,
      ":path": target.pathname + target.search,
      ...HTTP_HEADERS,
      ...(headers || {}),
    };
    if (body != null) reqHeaders["content-length"] = String(Buffer.byteLength(body));
    const req = session.request(reqHeaders);
    let text = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { session.close(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { req.close(http2.constants.NGHTTP2_CANCEL); } catch {}
      finish({ ok: false, status: null, error: new Error("timeout") });
    }, TIMEOUT_MS);
    session.on("error", () => {});
    req.on("response", (respHeaders) => {
      const status = respHeaders[":status"];
      const ct = String(respHeaders["content-type"] || "");
      // Same rule as the fetch path: a 200 that is not JSON is a challenge and must
      // be retried, so it is reported as status-less rather than as a final 200.
      if (status !== 200 || !ct.includes("json")) {
        req.resume();
        finish({ ok: false, status: null, error: new Error(`HTTP ${status} ${ct || "no content-type"}`) });
      }
    });
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      try {
        finish({ ok: true, data: JSON.parse(text), status: 200 });
      } catch (error) {
        finish({ ok: false, status: null, error });
      }
    });
    req.on("error", (error) => finish({ ok: false, status: null, error }));
    req.end(body != null ? body : undefined);
  });
}

async function requestJson(url, options = {}) {
  const method = options.method || "GET";
  const finalUrl = buildUrl(url, options.params);
  const body = typeof options.body === "string" ? options.body : null;
  const cacheKey = `${method} ${finalUrl} ${body || ""}`;
  const cached = getCached(cacheKey);
  if (cached) {
    return { ok: true, data: cached, status: 200, cached: true };
  }

  const maxRetries = options.retries || MAX_RETRIES;
  const backoffMs = options.backoffMs || 200;
  const attemptOptions = { method, headers: options.headers, body };
  let lastResult = { ok: false, status: null, error: null };

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    const result = options.h2
      ? await requestJsonH2Once(finalUrl, attemptOptions)
      : await requestJsonFetchOnce(finalUrl, attemptOptions);

    if (result.ok) {
      setCached(cacheKey, result.data);
      return { ok: true, data: result.data, status: result.status, cached: false };
    }

    lastResult = result;
    if (result.status && result.status < 500 && result.status !== 429) {
      return lastResult;
    }

    if (attempt < maxRetries) {
      await sleep(backoffMs * attempt);
    }
  }

  return lastResult;
}

function normalizeText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function simplifyTitle(value) {
  return normalizeText(
    String(value || "")
      .replace(/\[[^\]]*\]|\([^\)]*\)/g, " ")
      .replace(EDITION_MARKERS, " "),
  );
}

// Strip only standalone edition marker words, keeping parenthetical/bracketed
// segments intact — unlike simplifyTitle, which removes those segments entirely.
// EDITION_MARKERS is case-sensitive, so lowercase first.
function stripEditionWords(value) {
  return String(value || "").toLowerCase().replace(EDITION_MARKERS, " ");
}

function getTokens(value) {
  return new Set(
    String(value || "")
      .split(" ")
      .map((part) => part.trim())
      .filter(Boolean),
  );
}

function tokenOverlap(left, right) {
  const leftTokens = getTokens(left);
  const rightTokens = getTokens(right);
  if (!leftTokens.size || !rightTokens.size) return 0;

  let matches = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) matches += 1;
  }

  return matches / Math.max(leftTokens.size, rightTokens.size);
}

function scoreField(actual, expected) {
  const actualExact = normalizeText(actual);
  const expectedExact = normalizeText(expected);
  if (!actualExact || !expectedExact) return 0;
  if (actualExact === expectedExact) return 100;

  const actualSimple = simplifyTitle(actual);
  const expectedSimple = simplifyTitle(expected);
  if (actualSimple && actualSimple === expectedSimple) return 85;
  if (actualExact.includes(expectedExact) || expectedExact.includes(actualExact)) {
    // Containment is only the same album when the extra material is punctuation or an
    // edition marker: "Tales from the Thousand Lakes / Black Winter Day" is a combined
    // release, not an edition of the wanted album, and must not earn containment
    // credit (measured live, issue #87). Both strings are already normalized lowercase
    // here, so the case-sensitive EDITION_MARKERS still matches the remainder.
    const longer = actualExact.length >= expectedExact.length ? actualExact : expectedExact;
    const shorter = longer === actualExact ? expectedExact : actualExact;
    const remainder = longer.slice(longer.indexOf(shorter) + shorter.length);
    if (!remainder.replace(EDITION_MARKERS, " ").replace(/[^a-z0-9]/g, "")) return 65;
  }

  return Math.round(tokenOverlap(actualSimple || actualExact, expectedSimple || expectedExact) * 50);
}

// The compact form — lowercase with every space and punctuation mark removed — is
// equal exactly when two names differ only in punctuation/spacing ("I.C.S. Vortex"
// vs the stores' "ICS Vortex", issue #78). It only ever *adds* matches and cannot
// conflate genuinely different names ("j.s. bach" does not compact-match "bach").
function compactForm(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// Artist matching is deliberately stricter than title matching. Store results may
// name a different act that merely references the wishlist artist, e.g. Bandcamp
// cover/tribute/stem bands whose band name embeds the original artist
// ("Metallica (First to Eleven Stems)", "Metallica Tribute"). Arbitrary
// parenthetical segments and substring containment must not earn credit, or those
// results pass the credibility threshold as false positives.
function scoreArtistField(actual, expected) {
  const actualExact = normalizeText(actual);
  const expectedExact = normalizeText(expected);
  if (!actualExact || !expectedExact) return 0;
  if (actualExact === expectedExact) return 100;

  // Punctuation variants of one name are the same act, not a near miss: exact
  // credit, or the dotted spelling from Roon's metadata loses to the store's
  // undotted one on token overlap (measured: 13/100, below credibility — #78).
  const actualCompact = compactForm(actual);
  const expectedCompact = compactForm(expected);
  if (expectedCompact && actualCompact === expectedCompact) return 100;

  const actualSimple = normalizeText(stripEditionWords(actual));
  const expectedSimple = normalizeText(stripEditionWords(expected));
  if (actualSimple && actualSimple === expectedSimple) return 85;

  return Math.round(tokenOverlap(actualSimple || actualExact, expectedSimple || expectedExact) * 50);
}

function scoreResult(result, artist, title) {
  const titleScore = scoreField(result.title, title);
  const artistScore = scoreArtistField(result.artist, artist);
  return {
    titleScore,
    artistScore,
    totalScore: titleScore * 2 + artistScore + (titleScore > 0 && artistScore > 0 ? 25 : 0),
  };
}

function dedupeResults(results) {
  const seen = new Set();
  return results.filter((result) => {
    const key = `${result.store}|${result.url}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function rankResults(results, artist, title) {
  const ranked = dedupeResults(results)
    .map((result) => {
      const score = scoreResult(result, artist, title);
      return {
        ...result,
        _titleScore: score.titleScore,
        _artistScore: score.artistScore,
        _score: score.totalScore,
      };
    })
    .sort(
      (left, right) =>
        right._score - left._score ||
        left.title.length - right.title.length ||
        left.artist.length - right.artist.length,
    );

  const credible = ranked.filter(
    (result) =>
      result._titleScore > 0 &&
      result._artistScore > 0 &&
      result._score >= MIN_MATCH_SCORE,
  );

  return credible
    .slice(0, RESULT_LIMIT)
    .map(({ _titleScore, _artistScore, _score, ...result }) => result);
}

function stripEditionMarkers(value) {
  return String(value || "")
    .replace(/\[[^\]]*\]|\([^\)]*\)/g, " ")
    .replace(EDITION_MARKERS, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildQuery(artist, title) {
  const simplifiedTitle = stripEditionMarkers(title);
  const effectiveTitle = simplifiedTitle || String(title || "").trim();
  return [String(artist || "").trim(), effectiveTitle]
    .filter(Boolean)
    .join(" ");
}

function isBandcampUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    // Host alone is not enough: javascript://bandcamp.com/... parses with
    // hostname "bandcamp.com", and the resulting link would be dropped later
    // by normalizeBuyLinks — wiping previously stored valid links on sync.
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "bandcamp.com" || host.endsWith(".bandcamp.com");
  } catch {
    return false;
  }
}

function isQobuzUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    // Same scheme rule as isBandcampUrl: a non-http(s) URL can parse with a
    // matching hostname and would be dropped later by normalizeBuyLinks.
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "qobuz.com" || host.endsWith(".qobuz.com");
  } catch {
    return false;
  }
}

function toBandcampUrl(item) {
  if (!item) return null;
  let url = null;
  if (item.item_url_path && /^https?:\/\//.test(item.item_url_path)) {
    url = item.item_url_path;
  } else if (item.item_url_root && item.item_url_path) {
    url = `${item.item_url_root.replace(/\/$/, "")}/${String(item.item_url_path).replace(/^\//, "")}`;
  }
  // Only an album page is a usable buy link: falling back to the bare artist root
  // would store a link that points at no album at all (issue #87). The host must
  // be Bandcamp's own — the autocomplete payload is an API response, and the
  // resulting URL is both stored and fetched for the price lookup.
  return url && /\/album\//.test(url) && isBandcampUrl(url) ? url : null;
}

function getQobuzAppIds() {
  return [...new Set([process.env.ROON_WISHLIST_QOBUZ_APP_ID, DEFAULT_QOBUZ_APP_ID, ...FALLBACK_QOBUZ_APP_IDS].filter(Boolean))];
}

// Punctuation can zero out Bandcamp's autocomplete at the query level: measured,
// "I.C.S. Vortex" finds nothing while "ICS Vortex" finds the album (issue #78).
// Periods and commas are removed outright (initials stay glued: "I.C.S." ->
// "ICS"); anything else non-alphanumeric becomes a space.
function stripPunctuation(value) {
  return String(value || "")
    .replace(/[.,]/g, "")
    .replace(/[^a-zA-Z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// The Bandcamp autocomplete API is called over HTTP/2 first (see requestJsonH2Once —
// its edge bot-challenges undici's fetch transport), with plain fetch kept as fallback.
async function bandcampApiCall(payload) {
  const headers = {
    "Content-Type": "application/json; charset=UTF-8",
    Origin: "https://bandcamp.com",
    Referer: "https://bandcamp.com/",
  };
  const body = JSON.stringify(payload);
  let response = await requestJson(BANDCAMP_API_URL, {
    method: "POST",
    h2: true,
    retries: 4,
    backoffMs: 400,
    headers,
    body,
  });
  if (!response.ok) {
    response = await requestJson(BANDCAMP_API_URL, { method: "POST", headers, body });
  }
  return response;
}

async function bandcampRanked(query, artist, title) {
  const response = await bandcampApiCall({
    search_text: query,
    search_filter: "a",
    full_page: false,
    fan_id: null,
  });

  if (!response.ok) return [];

  const results = Array.isArray(response.data && response.data.auto && response.data.auto.results)
    ? response.data.auto.results
    : [];

  return rankResults(
    results
      .filter((item) => item && item.type === "a" && item.name && item.band_name && toBandcampUrl(item))
      .map((item) => ({
        store: "Bandcamp",
        title: item.name.trim(),
        artist: item.band_name.trim(),
        url: toBandcampUrl(item),
      })),
    artist,
    title,
  );
}

async function searchBandcamp(artist, title) {
  const query = buildQuery(artist, title);
  if (!query) return [];

  let ranked = await bandcampRanked(query, artist, title);
  if (!ranked.length) {
    // One retry with the punctuation stripped: an empty first answer is usually
    // either this exact failure or an album that is not there.
    const fallbackQuery = buildQuery(stripPunctuation(artist), stripPunctuation(title));
    if (fallbackQuery && fallbackQuery !== query) {
      ranked = await bandcampRanked(fallbackQuery, artist, title);
    }
  }
  if (!ranked.length && title) {
    // Last resort, title only: the artist spelling in Roon metadata can differ from
    // Bandcamp's enough that the combined query misses while the title alone hits
    // (issue #87). Ranking still requires the artist to match, so a same-titled
    // album by a different act cannot sneak in.
    const titleOnly = buildQuery("", title);
    if (titleOnly && titleOnly !== query) {
      ranked = await bandcampRanked(titleOnly, artist, title);
    }
  }
  return ranked;
}

async function searchQobuz(artist, title, country = DEFAULT_COUNTRY) {
  const query = buildQuery(artist, title);
  if (!query) return [];

  let hadFailures = false;

  for (const appId of getQobuzAppIds()) {
    const response = await requestJson(QOBUZ_API_URL, {
      params: {
        query,
        limit: 25,
        offset: 0,
        app_id: appId,
        country: normalizeCountry(country) || DEFAULT_COUNTRY,
      },
    });

    if (!response.ok) {
      hadFailures = true;
      continue;
    }

    const items =
      response.data &&
      response.data.albums &&
      Array.isArray(response.data.albums.items)
        ? response.data.albums.items
        : [];

    return rankResults(
      items
        .filter(
          (item) =>
            item &&
            item.title &&
            item.artist &&
            item.artist.name &&
            item.url &&
            isQobuzUrl(/^https?:\/\//.test(item.url) ? item.url : `https://www.qobuz.com${item.url}`) &&
            item.purchasable !== false,
        )
        .map((item) => ({
          store: "Qobuz",
          title: String(item.title).trim(),
          artist: String(item.artist.name).trim(),
          url: localizeQobuzUrl(
            /^https?:\/\//.test(item.url) ? item.url : `https://www.qobuz.com${item.url}`,
            country,
          ),
        })),
      artist,
      title,
    );
  }

  if (hadFailures) {
    log.warn("[search] Qobuz search failed for all configured app IDs.");
  }

  return [];
}

/**
 * Decides catalogue availability from Qobuz album/search result items.
 *
 * Measured live (issue #34): the public album/search payload carries explicit
 * `streamable` and `purchasable` flags on every album. A credible match that
 * Qobuz itself marks `streamable: false` is a purchase-only release — in the
 * catalogue, but not streamable anywhere — which is exactly the "buy it before
 * it is gone everywhere" state, so it must not count as available. A payload
 * without the flag (older builds, cached shapes) falls back to catalogue
 * existence, the pre-measurement semantics.
 *
 * Exported so the decision can be tested against captured payloads without
 * depending on Qobuz being reachable.
 */
function availableOnQobuz(items, artist, title) {
  const ranked = rankResults(
    (Array.isArray(items) ? items : [])
      .filter((item) => item && item.title && item.artist && item.artist.name)
      .map((item) => ({
        store: "Qobuz",
        title: String(item.title).trim(),
        artist: String(item.artist.name).trim(),
        // Dedupe key only, never surfaced: every result must carry its own URL or
        // the album id, because rankResults dedupes on store|url — one shared
        // placeholder collapsed the whole result set to its first item and hid
        // the wanted album whenever it was not the top result (measured live:
        // Machinae Supremacy's self-titled album answered "not available" while
        // sitting streamable at result #6).
        url:
          /^https?:\/\//.test(item.url || "")
            ? item.url
            : `https://www.qobuz.com${item.url || `/album/${item.id || ""}`}`,
        streamable: item.streamable,
      })),
    artist,
    title,
  );
  return ranked.length > 0 && ranked[0].streamable !== false;
}

/**
 * Is the album in Qobuz's streaming catalogue right now? (issue #34)
 *
 * Deliberately looser than searchQobuz: that function also requires `purchasable`
 * and returns at most RESULT_LIMIT links, because its job is a credible buy link.
 * This one asks whether the album is streamable at all, so no purchase filter and
 * the explicit `streamable` flag decide — an album that stopped being purchasable
 * but is still streamable must count as available, and a purchase-only release
 * must not. The same scoring machinery (rankResults) stays in use so a different
 * act's similarly-titled album cannot satisfy the probe on its own.
 */
async function isOnQobuz(artist, title, country = DEFAULT_COUNTRY) {
  const query = buildQuery(artist, title);
  if (!query) return null;
  for (const appId of getQobuzAppIds()) {
    const response = await requestJson(QOBUZ_API_URL, {
      params: {
        query,
        limit: 25,
        offset: 0,
        app_id: appId,
        country: normalizeCountry(country) || DEFAULT_COUNTRY,
      },
    });
    if (!response.ok) continue;
    const items =
      response.data &&
      response.data.albums &&
      Array.isArray(response.data.albums.items)
        ? response.data.albums.items
        : [];
    return availableOnQobuz(items, artist, title);
  }
  return null;
}

async function searchAll(artist, title, country = DEFAULT_COUNTRY) {
  const [bandcamp, qobuz] = await Promise.all([
    searchBandcamp(artist, title),
    searchQobuz(artist, title, country),
  ]);
  return [...bandcamp, ...qobuz];
}

function localizeQobuzUrl(url, country) {
  const locale = localeForCountry(country);
  return String(url).replace(/(https?:\/\/www\.qobuz\.com\/)[a-z]{2}-[a-z]{2}(?=\/)/i, `$1${locale}`);
}

module.exports = {
  searchAll,
  searchBandcamp,
  searchQobuz,
  isOnQobuz,
  availableOnQobuz,
  localizeQobuzUrl,
  buildQuery,
  rankResults,
  toBandcampUrl,
};
