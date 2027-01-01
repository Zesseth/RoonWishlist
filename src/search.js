"use strict";

const http2 = require("node:http2");

const log = require("./logger").defaultLogger;
const { DEFAULT_COUNTRY, localeForCountry, normalizeCountry, supportsCountry } = require("./qobuz_location");

const HTTP_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
};

// Storefront HTML pages answer a plain API client with 403; with document-ish
// headers they are served server-rendered (measured live: 200 with the embedded
// price data, 403 without).
const PAGE_HEADERS = {
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
};

const BANDCAMP_API_URL = "https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic";
const BANDCAMP_MOBILE_API_URL = "https://bandcamp.com/api/mobile/24/tralbum_details";
const QOBUZ_API_URL = "https://www.qobuz.com/api.json/0.2/album/search";
const DEFAULT_QOBUZ_APP_ID = "712109809";
const FALLBACK_QOBUZ_APP_IDS = ["231339556", "546568742"];
const TIMEOUT_MS = 10000;
const PRICE_ENRICHMENT_DEADLINE_MS = 15000;
const MAX_RETRIES = 3;
const MAX_PAGE_CHARS = 2 * 1024 * 1024;
const CACHE_TTL_MS = 10 * 60 * 1000;
const RESULT_LIMIT = 1;
const MIN_MATCH_SCORE = 240;
const EDITION_MARKERS =
  /\b(?:deluxe|edition|expanded|remaster(?:ed)?|anniversary|bonus|version|mono|stereo|explicit)\b/g;

// Cache caps (quiet neighbour, --max-old-space-size=128): expired entries are
// swept on every write, the entry count is capped, and storefront HTML pages
// (cache keys prefixed "text ") additionally share a byte budget, so a nightly
// refresh over many albums cannot grow the heap without bound.
const MAX_CACHE_ENTRIES = 500;
const MAX_TEXT_CACHE_BYTES = 8 * 1024 * 1024;
const responseCache = new Map();
let textCacheBytes = 0;

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    let settled = false;
    const timer = setTimeout(done, ms);
    function done() {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      done();
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function priceDeadlineError() {
  return new Error("price enrichment deadline exceeded");
}

function createPriceEnrichmentDeadline(deadlineMs = PRICE_ENRICHMENT_DEADLINE_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  return {
    signal: controller.signal,
    clear() {
      clearTimeout(timer);
    },
  };
}

function forwardAbort(signal, controller) {
  if (!signal) return () => {};
  if (signal.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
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

function isTextCacheKey(key) {
  return key.startsWith("text ");
}

function dropCacheEntry(key) {
  const entry = responseCache.get(key);
  if (entry && isTextCacheKey(key)) textCacheBytes -= entry.bytes || 0;
  responseCache.delete(key);
}

function getCached(key) {
  const cached = responseCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    dropCacheEntry(key);
    return null;
  }
  return cached.value;
}

function setCached(key, value) {
  const now = Date.now();
  const isText = isTextCacheKey(key);
  const bytes = typeof value === "string" ? value.length : 0;
  // A single page larger than the whole text budget is never cached.
  if (isText && bytes > MAX_TEXT_CACHE_BYTES) return;
  // Replace any existing entry for this key first: its bytes must be
  // subtracted before the new ones are counted, otherwise overlapping lookups
  // for the same uncached page inflate textCacheBytes (Copilot review, PR #86).
  if (responseCache.has(key)) dropCacheEntry(key);
  // Opportunistic sweep: expired entries would otherwise only be removed when
  // the exact same URL is requested again, so one-off URLs accumulate.
  for (const k of [...responseCache.keys()]) {
    if (responseCache.get(k).expiresAt <= now) dropCacheEntry(k);
  }
  // Evict oldest entries (Map keeps insertion order) until the caps hold.
  while (responseCache.size >= MAX_CACHE_ENTRIES || (isText && textCacheBytes + bytes > MAX_TEXT_CACHE_BYTES)) {
    const oldest = responseCache.keys().next().value;
    if (oldest === undefined) break;
    dropCacheEntry(oldest);
  }
  if (isText) textCacheBytes += bytes;
  responseCache.set(key, { value, expiresAt: now + CACHE_TTL_MS, bytes });
}

// Single attempt over Node's built-in fetch (undici, HTTP/1.1).
async function requestJsonFetchOnce(finalUrl, { method, headers, body, signal: parentSignal, redirect }) {
  const controller = new AbortController();
  const removeAbortListener = forwardAbort(parentSignal, controller);
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const resp = await fetch(finalUrl, {
      method,
      headers: { ...HTTP_HEADERS, ...(headers || {}) },
      body,
      signal: controller.signal,
      ...(redirect ? { redirect } : {}),
    });

    if (resp.ok) {
      const data = await resp.json();
      return { ok: true, data, status: resp.status };
    }

    return { ok: false, status: resp.status, error: new Error(`HTTP ${resp.status}`) };
  } catch (error) {
    // A non-JSON 200 (bot challenge) lands here via resp.json() throwing; it is
    // reported as status-less so the caller retries instead of treating it as final.
    return {
      ok: false,
      status: null,
      error: parentSignal && parentSignal.aborted ? priceDeadlineError() : error,
    };
  } finally {
    clearTimeout(timer);
    removeAbortListener();
    controller.abort();
  }
}

// Single attempt over HTTP/2. Bandcamp's edge serves an HTML bot-challenge page to
// undici's HTTP/1.1 TLS fingerprint but answers HTTP/2 clients with JSON (measured
// live 2026-12-04, issue #87: 12/12 fetch requests challenged, 3/3 http2 requests
// returned JSON for the same URL/headers). Built-in module, no new dependency.
function requestJsonH2Once(finalUrl, { method, headers, body, signal: parentSignal }) {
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
    let onParentAbort = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (parentSignal && onParentAbort) parentSignal.removeEventListener("abort", onParentAbort);
      try { session.close(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { req.close(http2.constants.NGHTTP2_CANCEL); } catch {}
      finish({ ok: false, status: null, error: new Error("timeout") });
    }, TIMEOUT_MS);
    onParentAbort = () => {
      try { req.close(http2.constants.NGHTTP2_CANCEL); } catch {}
      finish({ ok: false, status: null, error: priceDeadlineError() });
    };
    session.on("error", () => {});
    req.on("response", (respHeaders) => {
      if (settled) return;
      const status = respHeaders[":status"];
      const ct = String(respHeaders["content-type"] || "");
      // Same rule as the fetch path: a 200 that is not JSON is a challenge and must
      // be retried, so it is reported as status-less rather than as a final 200.
      if (status !== 200 || !ct.includes("json")) {
        // session.close() is graceful: cancel this failed stream before removing
        // its abort protection, or its body can keep downloading after retries.
        try { req.close(http2.constants.NGHTTP2_CANCEL); } catch {}
        finish({ ok: false, status: null, error: new Error(`HTTP ${status} ${ct || "no content-type"}`) });
      }
    });
    req.on("data", (chunk) => {
      if (settled) return;
      text += chunk;
    });
    req.on("end", () => {
      if (settled) return;
      try {
        finish({ ok: true, data: JSON.parse(text), status: 200 });
      } catch (error) {
        finish({ ok: false, status: null, error });
      }
    });
    req.on("error", (error) => finish({ ok: false, status: null, error }));
    if (parentSignal) {
      if (parentSignal.aborted) {
        onParentAbort();
        return;
      }
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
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
  const attemptOptions = { method, headers: options.headers, body, signal: options.signal, redirect: options.redirect };
  let lastResult = { ok: false, status: null, error: null };

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    if (options.signal && options.signal.aborted) {
      return { ok: false, status: null, error: priceDeadlineError() };
    }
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
      await sleep(backoffMs * attempt, options.signal);
    }
  }

  return lastResult;
}

// Raw-text variant used for the storefront HTML pages the price lookups scrape.
// Fetch-only (HTTP/1.1): the Bandcamp edge may answer those with a bot-challenge
// page, which the price parsers simply fail to read — graceful no-price. The cache
// key is prefixed so text entries never collide with requestJson's parsed data.
// Reads a response body as text but stops (and cancels) as soon as maxChars is
// exceeded, so an oversized storefront page is never fully buffered in memory.
async function readTextCapped(resp, maxChars) {
  // Minimal fetch shims (tests) may not expose a readable stream.
  // Read errors propagate to requestText's retry loop; only the size limit
  // returns null (Copilot review, PR #86).
  if (!resp.body || typeof resp.body.getReader !== "function") {
    const text = await resp.text();
    return text.length > maxChars ? null : text;
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > maxChars) {
      await reader.cancel().catch(() => {});
      return null;
    }
  }
  text += decoder.decode();
  return text;
}

async function requestText(url, options = {}) {
  const method = options.method || "GET";
  const finalUrl = buildUrl(url, options.params);
  const body = typeof options.body === "string" ? options.body : null;
  const cacheKey = `text ${method} ${finalUrl} ${body || ""}`;
  const cached = getCached(cacheKey);
  if (cached) {
    return { ok: true, text: cached, status: 200, cached: true };
  }

  let lastResult = { ok: false, status: null, error: null };

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    if (options.signal && options.signal.aborted) {
      return { ok: false, status: null, error: priceDeadlineError() };
    }
    const controller = new AbortController();
    const removeAbortListener = forwardAbort(options.signal, controller);
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const resp = await fetch(finalUrl, {
        method,
        headers: { ...HTTP_HEADERS, ...(options.headers || {}) },
        body,
        signal: controller.signal,
        // Optional price fetches never follow redirects: an off-site Location
        // would bypass the initial host allowlist (Copilot review, PR #86).
        redirect: "manual",
      });

      if (resp.ok) {
        // Refuse oversized pages before buffering them: the content-length
        // header catches most cases up front and the capped reader stops as
        // soon as the limit is exceeded (chunked answers included). 2 MB is
        // well above any real album page.
        const declared = resp.headers && typeof resp.headers.get === "function"
          ? Number(resp.headers.get("content-length") || 0)
          : 0;
        if (declared > MAX_PAGE_CHARS) {
          return { ok: false, status: resp.status, error: new Error("page too large") };
        }
        const text = await readTextCapped(resp, MAX_PAGE_CHARS);
        if (text === null) {
          return { ok: false, status: resp.status, error: new Error("page too large") };
        }
        setCached(cacheKey, text);
        return { ok: true, text, status: resp.status, cached: false };
      }

      lastResult = {
        ok: false,
        status: resp.status,
        error: new Error(`HTTP ${resp.status}`),
      };

      if (resp.status < 500 && resp.status !== 429) {
        return lastResult;
      }
    } catch (error) {
      lastResult = {
        ok: false,
        status: null,
        error: options.signal && options.signal.aborted ? priceDeadlineError() : error,
      };
    } finally {
      clearTimeout(timer);
      removeAbortListener();
      // Release unread response bodies on the early-return paths (oversized
      // Content-Length, non-OK status); a no-op once the body was fully read
      // (Copilot review, PR #86).
      controller.abort();
    }

    if (attempt < MAX_RETRIES) {
      await sleep(200 * attempt, options.signal);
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

// Release identity for the Hi-Res preference (Copilot review, PR #86): a
// parenthetical/bracketed segment with an edition marker (remaster, deluxe,
// ...) describes the same release and is removed — but only when nothing named
// remains once the marker words, edition numbers/ordinals ("2017", "25th"),
// generic edition nouns and punctuation are taken away. A segment that also
// names a recording variant (live, acoustic, instrumental, demo, orchestral,
// remix) or any other named qualifier ("Taylor's Version") is kept: those are
// different recordings, not editions of the base release. Generic edition
// words ("Bonus Track", "Limited Edition") are naming only — the same album
// with extra material or a market label — so they do not make a distinct
// release (owner decision, PR #86). These words are deliberately local to
// releaseIdentity: adding them to the shared EDITION_MARKERS would also
// change search scoring (stripEditionWords). EDITION_MARKERS is
// case-sensitive and global, so test a lowercase copy with a non-global regex.
const EDITION_MARKER_TEST = new RegExp(EDITION_MARKERS.source);
const RECORDING_QUALIFIER_TEST = /\b(?:live|acoustic|instrumental|demo|orchestral|remix)\b/i;
const EDITION_NONNAME_TEST = /^(?:\d+(?:st|nd|rd|th)?|tracks?|limited|special|international)$/;
function releaseIdentity(title) {
  const stripped = String(title || "").replace(/\([^)]*\)|\[[^\]]*\]/g, (seg) => {
    const lower = seg.toLowerCase();
    const isEdition = EDITION_MARKER_TEST.test(lower);
    const isRecordingVariant = RECORDING_QUALIFIER_TEST.test(lower);
    if (!isEdition || isRecordingVariant) return seg;
    const hasNamedRemainder = lower
      .replace(EDITION_MARKERS, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .some((token) => token && !EDITION_NONNAME_TEST.test(token));
    return hasNamedRemainder ? seg : " ";
  });
  return normalizeText(stripped);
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
  // would store a link that points at no album at all (issue #87). The scheme is
  // validated (no javascript:/data: stored-XSS vectors) but the host is NOT
  // restricted: Bandcamp artists can use custom domains (Copilot review,
  // PR #86). Server-side price fetching never requests the custom host; the
  // mobile fallback contacts only Bandcamp's fixed API endpoint.
  if (!url || !/\/album\//.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

function getQobuzAppIds() {
  return [...new Set([process.env.ROON_WISHLIST_QOBUZ_APP_ID, DEFAULT_QOBUZ_APP_ID, ...FALLBACK_QOBUZ_APP_IDS].filter(Boolean))];
}

function unescapeHtmlAttribute(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// The schema.org JSON-LD blocks carry the offer's currency (priceCurrency) when
// data-tralbum does not spell it out.
function parseBandcampLdJsonCurrency(html) {
  const blocks = String(html || "").match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g) || [];
  for (const block of blocks) {
    const inner = block
      .replace(/^<script type="application\/ld\+json">/, "")
      .replace(/<\/script>$/, "");
    let data;
    try {
      data = JSON.parse(inner);
    } catch {
      continue;
    }
    const entries = Array.isArray(data) ? data : [data];
    for (const entry of entries) {
      const offers = entry && entry.offers;
      const list = Array.isArray(offers) ? offers : offers ? [offers] : [];
      for (const offer of list) {
        if (offer && typeof offer.priceCurrency === "string" && offer.priceCurrency) {
          return offer.priceCurrency;
        }
      }
    }
  }
  return null;
}

// The tralbum payload (embedded in the album page's data-tralbum attribute, or
// returned by the mobile tralbum_details API) holds the digital album's price in
// `current`: set_price when the artist set a fixed price (is_set_price),
// otherwise minimum_price — the floor of a name-your-price release, still the
// store's own number. packages[] are physical editions (vinyl/CD), not the
// digital download this wishlist buys. Only store-provided values are returned.
function bandcampPriceFromTralbumData(data) {
  const current = data && data.current;
  if (!current || typeof current !== "object") return null;

  let price = null;
  let priceMinimum = false;
  if (current.is_set_price) {
    // The artist-set price is the purchase price of a fixed-price release;
    // current.price can diverge from it, so it is only a fallback
    // (Copilot review, PR #86).
    if (typeof current.set_price === "number") price = current.set_price;
    else if (typeof current.price === "number") price = current.price;
  } else if (typeof current.minimum_price === "number") {
    // A non-fixed release's minimum is a floor, not a fixed purchase price.
    price = current.minimum_price;
    priceMinimum = price > 0;
  } else if (typeof current.price === "number") {
    price = current.price;
  } else if (typeof current.set_price === "number") {
    price = current.set_price;
  }

  const validPrice = Number.isFinite(price) && price >= 0;
  return {
    price: validPrice ? price : null,
    currency: typeof current.currency === "string" && current.currency ? current.currency : null,
    ...(validPrice && priceMinimum ? { priceMinimum: true } : {}),
  };
}

// Same payload, read out of the album page HTML (attribute value is HTML-escaped).
function parseBandcampTralbum(html) {
  const match = String(html || "").match(/data-tralbum="([^"]*)"/);
  if (!match) return null;
  let data;
  try {
    data = JSON.parse(unescapeHtmlAttribute(match[1]));
  } catch {
    return null;
  }
  const parsed = bandcampPriceFromTralbumData(data);
  if (!parsed) return null;
  if (!parsed.currency) parsed.currency = parseBandcampLdJsonCurrency(html);
  return parsed;
}

// The album page is the primary source; when Bandcamp answers with its bot
// challenge page instead (no data-tralbum), fall back to the mobile JSON API
// keyed by the album/band ids the autocomplete result already carried. Either
// way the price is the store's own value; any failure just means no price.
async function attachBandcampPrice(result, options = {}) {
  if (!result) return result;
  const next = { ...result };
  const deadline = createPriceEnrichmentDeadline(options.deadlineMs);
  try {
    // Only the album-page fetch is restricted to Bandcamp hosts. Custom-domain
    // results can still use the mobile fallback below, which always contacts
    // Bandcamp's fixed API endpoint with the autocomplete ids.
    if (isBandcampUrl(result.url)) {
      const resp = await requestText(result.url, { headers: PAGE_HEADERS, signal: deadline.signal });
      if (deadline.signal.aborted) return next;
      if (resp.ok) {
        const parsed = parseBandcampTralbum(resp.text);
        // An amount without a currency is not displayable or persistable. Try
        // the mobile fallback for a complete price instead of returning early.
        if (parsed && parsed.price !== null && (parsed.currency || next.currency)) {
          next.price = parsed.price;
          if (parsed.currency) next.currency = parsed.currency;
          if (parsed.priceMinimum) next.priceMinimum = true;
          else delete next.priceMinimum;
          return next;
        }
      }
    }

    if (result._albumId && result._bandId) {
      // Public clients call tralbum_details with band_id + tralbum_id +
      // tralbum_type=a; send both id spellings (the endpoint ignores unknown
      // params) until the exact shape is verified live from the home server —
      // this environment only receives Bandcamp's bot-challenge page.
      const params = {
        band_id: result._bandId,
        album_id: result._albumId,
        tralbum_id: result._albumId,
        tralbum_type: "a",
      };
      // Same edge as the autocomplete API: HTTP/2 first, plain fetch as fallback.
      // HTTP/2 does not follow Location headers; plain fetch rejects redirects.
      let api = await requestJson(BANDCAMP_MOBILE_API_URL, {
        params,
        h2: true,
        retries: 4,
        backoffMs: 400,
        signal: deadline.signal,
      });
      if (deadline.signal.aborted) return next;
      if (!api.ok) {
        api = await requestJson(BANDCAMP_MOBILE_API_URL, {
          params,
          redirect: "manual",
          signal: deadline.signal,
        });
      }
      if (deadline.signal.aborted) return next;
      if (api.ok) {
        const parsed = bandcampPriceFromTralbumData(api.data);
        if (parsed && parsed.price !== null) {
          next.price = parsed.price;
          if (parsed.currency && !next.currency) next.currency = parsed.currency;
          if (parsed.priceMinimum) next.priceMinimum = true;
          else delete next.priceMinimum;
        }
      }
    }
    return next;
  } finally {
    deadline.clear();
  }
}

function qobuzQualityLabel(bitDepth, samplingRate) {
  if (Number.isFinite(bitDepth) && Number.isFinite(samplingRate) && bitDepth > 0 && samplingRate > 0) {
    return `${bitDepth}-bit/${samplingRate} kHz`;
  }
  return null;
}

// Price straight from a Qobuz album object (an album/search item or an album/get
// response), in the storefront of the requested country. Only store-provided
// values are ever returned. When the payload offers several tiers — a per-format
// `formats` list, or a separate `hires_price` — the Hi-Res tier wins, because
// that is the edition this wishlist exists to buy; otherwise the album's single
// `price` is used. No price in the payload -> null (never an estimate).
function qobuzPriceFromAlbum(album) {
  if (!album || typeof album !== "object") return null;

  let price = null;
  let currency = typeof album.currency === "string" && album.currency ? album.currency : null;
  let displayPrice = typeof album.display_price === "string" && album.display_price ? album.display_price : null;
  let quality = null;

  if (Array.isArray(album.formats) && album.formats.length) {
    const offers = album.formats.filter((f) => f && Number.isFinite(f.price) && f.price >= 0);
    if (offers.length) {
      offers.sort(
        (a, b) =>
          (b.maximum_bit_depth || 0) - (a.maximum_bit_depth || 0) ||
          (b.maximum_sampling_rate || 0) - (a.maximum_sampling_rate || 0),
      );
      const best = offers[0];
      price = best.price;
      quality = qobuzQualityLabel(best.maximum_bit_depth, best.maximum_sampling_rate);
      if (typeof best.currency === "string" && best.currency) currency = best.currency;
      // The formatted price must come from the same tier as the numeric price;
      // the album-level display_price may describe a different tier.
      displayPrice = typeof best.display_price === "string" && best.display_price ? best.display_price : null;
    }
  }
  if (price === null && album.hires === true && Number.isFinite(album.hires_price) && album.hires_price >= 0) {
    price = album.hires_price;
    quality = qobuzQualityLabel(album.maximum_bit_depth, album.maximum_sampling_rate);
    // The album-level display_price may describe another tier (e.g. CD), so it
    // must not survive a tier-specific price — the UI formats the number instead.
    displayPrice = null;
  }
  if (price === null && Number.isFinite(album.price) && album.price >= 0) {
    price = album.price;
    quality = qobuzQualityLabel(album.maximum_bit_depth, album.maximum_sampling_rate);
  }
  if (price === null) return null;
  return { price, currency, displayPrice, quality };
}

// The public api.json payloads carry no price (measured live: neither album/search
// items nor album/get have price fields), but the localized storefront page embeds
// schema.org JSON-LD offers. Measured live (Netherworlds, issue #48): that amount
// can be the Sublime subscriber price, so attachQobuzPrice never uses it as a
// list-price fallback. This parser remains exported for measured page-data tests;
// parseQobuzPageCurrency below reads only an unambiguous currency when a modal
// amount needs verification. Standalone parsing policy: digital (OnlineOnly)
// offers win over physical ones, and the highest remaining price is the Hi-Res
// proxy paired with its own currency.
function parseQobuzPagePrice(html) {
  const blocks = String(html || "").match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g) || [];
  const collected = [];
  for (const block of blocks) {
    const inner = block
      .replace(/^<script type="application\/ld\+json">/, "")
      .replace(/<\/script>$/, "");
    let data;
    try {
      data = JSON.parse(inner);
    } catch {
      continue;
    }
    const entries = Array.isArray(data) ? data : [data];
    for (const entry of entries) {
      if (!entry || !/^(Product|MusicAlbum)$/i.test(String(entry["@type"] || ""))) continue;
      const offers = entry.offers;
      const list = Array.isArray(offers) ? offers : offers ? [offers] : [];
      for (const offer of list) {
        // Only a number or a non-blank numeric string can carry a price:
        // Number(null), Number("") and Number(false) all evaluate to 0.
        const raw = offer && offer.price;
        const value = typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "")
          ? Number(raw)
          : NaN;
        if (!Number.isFinite(value) || value < 0) continue;
        collected.push({
          price: value,
          currency: typeof offer.priceCurrency === "string" && offer.priceCurrency ? offer.priceCurrency : null,
          // Measured on a live Qobuz album page (PR #86): offers carry
          // availability, and the digital download is "OnlineOnly".
          onlineOnly: typeof offer.availability === "string" && offer.availability.includes("OnlineOnly"),
          hasAvailability: typeof offer.availability === "string" && offer.availability.length > 0,
        });
      }
    }
  }
  if (!collected.length) return null;
  // Measured page structure (PR #86): one edition per page, one digital offer.
  // If a page ever lists several offers, prefer the digital downloads
  // (OnlineOnly) over physical formats so a vinyl price cannot win; among
  // digital offers the highest price is the Hi-Res proxy (owner decision).
  // A page offering only physical formats yields no download price at all.
  const digital = collected.filter((o) => o.onlineOnly);
  if (!digital.length && collected.some((o) => o.hasAvailability)) return null;
  const pool = digital.length ? digital : collected;
  let best = pool[0];
  for (const o of pool) {
    if (o.price > best.price) best = o;
  }
  return { price: best.price, currency: best.currency };
}

// Returns an ISO currency only when all Qobuz Product/MusicAlbum JSON-LD offers
// agree on one valid code. This verifies the currency of a modal list price;
// JSON-LD amounts are never used as a list-price fallback (Copilot review, PR #86).
function parseQobuzPageCurrency(html) {
  const blocks = String(html || "").match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g) || [];
  const currencies = new Set();
  for (const block of blocks) {
    const inner = block
      .replace(/^<script type="application\/ld\+json">/, "")
      .replace(/<\/script>$/, "");
    let data;
    try {
      data = JSON.parse(inner);
    } catch {
      continue;
    }
    const entries = Array.isArray(data) ? data : [data];
    for (const entry of entries) {
      if (!entry || !/^(Product|MusicAlbum)$/i.test(String(entry["@type"] || ""))) continue;
      const offers = entry.offers;
      const list = Array.isArray(offers) ? offers : offers ? [offers] : [];
      for (const offer of list) {
        const currency = offer && offer.priceCurrency;
        if (typeof currency === "string" && /^[A-Z]{3}$/.test(currency)) currencies.add(currency);
      }
    }
  }
  return currencies.size === 1 ? currencies.values().next().value : null;
}

// Parses a displayed price like "€17,79" or "17,79 €" (measured on Qobuz
// fi-en) into a number and an ISO currency code (Copilot review, PR #86):
// thousands separators in both EU ("1.234,56") and US ("1,234.56") styles,
// prefix and suffix currency symbols. Ambiguous formats (a single separator
// with exactly three trailing digits) and ambiguous symbols (a bare $ could
// be USD/CAD/AUD) are rejected instead of storing partial or guessed values.
// Negative prices are rejected; only unambiguous symbols (€, £) map to a
// currency, otherwise currency is null.
function parseDisplayedPrice(text) {
  const m = String(text || "").trim().match(/^([^\d.,]*)\s*([\d.,]+)\s*([^\d.,]*)$/);
  if (!m) return null;
  const prefix = m[1].trim();
  const suffix = m[3].trim();
  // A minus sign in the affixes means a negative displayed price.
  if (prefix.includes("-") || suffix.includes("-")) return null;
  const num = m[2];
  const hasComma = num.includes(",");
  const hasDot = num.includes(".");
  let normalized;
  if (hasComma && hasDot) {
    // Both separators: the rightmost one is the decimal separator, the other
    // a thousands separator. The grouping is validated strictly — malformed
    // store text ("17,79.00") must leave the link without a price instead of
    // a guessed amount (Copilot review, PR #86).
    const decimalSep = num.lastIndexOf(",") > num.lastIndexOf(".") ? "," : ".";
    const thousandsSep = decimalSep === "," ? "." : ",";
    const decIndex = num.lastIndexOf(decimalSep);
    const intPart = num.slice(0, decIndex);
    const decPart = num.slice(decIndex + 1);
    if (!/^\d{1,2}$/.test(decPart)) return null;
    const groups = intPart.split(thousandsSep);
    if (!/^\d{1,3}$/.test(groups[0])) return null;
    if (groups.slice(1).some((group) => !/^\d{3}$/.test(group))) return null;
    normalized = groups.join("") + "." + decPart;
  } else if (hasComma || hasDot) {
    const sep = hasComma ? "," : ".";
    const parts = num.split(sep);
    const last = parts[parts.length - 1];
    if (parts.length === 2) {
      if (last.length === 3) {
        // "1,234" / "1.234": ambiguous (thousands grouping vs. a three-decimal
        // price in the other locale) — reject rather than guess.
        return null;
      }
      if (!/^\d+$/.test(parts[0]) || !/^\d{1,2}$/.test(last)) return null;
      normalized = parts[0] + "." + last;
    } else {
      // Several separators: thousands grouping ("1,234,567" / "1.234.567").
      // Every group after the first must be exactly three digits, so
      // separator-only or misgrouped text ("...", "1,234,56") is rejected.
      if (!/^\d{1,3}$/.test(parts[0])) return null;
      if (parts.slice(1).some((group) => !/^\d{3}$/.test(group))) return null;
      normalized = parts.join("");
    }
  } else {
    normalized = num;
  }
  const price = Number(normalized);
  if (!Number.isFinite(price) || price < 0) return null;
  // Conflicting prefix/suffix symbols are rejected; a bare $ is ambiguous
  // (USD/CAD/AUD storefronts), so currency stays null rather than guessed.
  if (prefix && suffix && prefix !== suffix) return null;
  const currencyMap = { "€": "EUR", "£": "GBP" };
  const symbol = prefix || suffix;
  return { price, currency: currencyMap[symbol] || null };
}

// Parses the Qobuz purchase modal (structure measured from a live page,
// PR #86): each quality offer is a radio input id="offer-item-<n>" with a
// label span (id="offer-item-<n>-label", title = quality name, e.g.
// "Hi-Res 48 kHz") and a price div (id="offer-item-<n>-price") holding the
// LIST price. The page JSON-LD can carry the Sublime subscriber price
// instead, so the modal is the source for list prices. Returns the Hi-Res
// labeled offer's price when present, otherwise the highest offer (regular
// edition fallback, owner decision), together with that offer's own quality
// label. An unlabeled tier is unverified and is never used for a price.
function parseQobuzPurchaseModal(html) {
  const doc = String(html || "");
  const offers = [];
  let hiresLabelSeen = false;
  const inputRe = /<input\b[^>]*\bid="offer-item-(\d+)"[^>]*>/g;
  const inputs = [...doc.matchAll(inputRe)];
  for (let i = 0; i < inputs.length; i += 1) {
    const m = inputs[i];
    const n = m[1];
    // Scope label and price extraction to this radio input's own offer. The
    // previous document-wide 800-char search could read the next offer's price
    // when this offer's price container was empty (Copilot review, PR #86).
    const start = m.index;
    const end = i + 1 < inputs.length ? inputs[i + 1].index : doc.length;
    const offerDoc = doc.slice(start, end);
    const labelEnd = offerDoc.indexOf("</label>");
    const scope = labelEnd === -1 ? offerDoc : offerDoc.slice(0, labelEnd);
    const labelMatch = scope.match(new RegExp(`id="offer-item-${n}-label"[^>]*title="([^"]*)"`));
    const label = labelMatch ? labelMatch[1].trim() : "";
    // Without the store's tier label, the amount cannot be labeled truthfully.
    if (!label) continue;
    // Track Hi-Res presence separately from price parse success — a Hi-Res
    // offer whose price cannot be parsed must not be substituted with another
    // tier's price.
    if (/hi-?res/i.test(label)) hiresLabelSeen = true;
    const priceMatch = scope.match(new RegExp(`id="offer-item-${n}-price"[\\s\\S]{0,800}?font-bold text-primary">\\s*([^<]+?)\\s*<`));
    if (!priceMatch) continue;
    const parsed = parseDisplayedPrice(priceMatch[1]);
    if (!parsed) continue;
    offers.push({ label, hires: /hi-?res/i.test(label), price: parsed.price, currency: parsed.currency });
  }
  const hires = offers.filter((o) => o.hires);
  // A Hi-Res offer exists but none of its prices parsed: omit the price
  // rather than mislabel another tier's price as Hi-Res (Copilot review,
  // PR #86). Negative prices are already rejected by parseDisplayedPrice.
  if (hiresLabelSeen && !hires.length) return null;
  if (!offers.length) return null;
  const pool = hires.length ? hires : offers;
  let best = pool[0];
  for (const o of pool) {
    if (o.price > best.price) best = o;
  }
  return { price: best.price, currency: best.currency, quality: best.label };
}

// Fetches the purchase modal for an album URL (measured endpoint pattern:
// <locale>/v4/ajax/purchase-modal/album/<album-id>) and returns its Hi-Res
// list price. The endpoint's anonymous behavior is unverified from the dev
// machine (the storefront blocks this IP). A null result means no verified
// list price; JSON-LD amounts are not used as a fallback because they can be
// Sublime subscriber prices (issue #48, Copilot review PR #86).
async function fetchQobuzModalPrice(albumUrl, options = {}) {
  const m = String(albumUrl || "").match(/^(https?:\/\/(?:www\.)?qobuz\.com(?:\/[a-z]{2}-[a-z]{2})?)\/album\/[^/]+\/([^/?#]+)/i);
  if (!m) return null;
  const modalUrl = `${m[1]}/v4/ajax/purchase-modal/album/${m[2]}`;
  if (!isQobuzUrl(modalUrl)) return null;
  const resp = await requestText(modalUrl, { headers: PAGE_HEADERS, signal: options.signal });
  if (!resp.ok) return null;
  return parseQobuzPurchaseModal(resp.text);
}

async function attachQobuzPrice(result, options = {}) {
  // The URL comes from the Qobuz payload: only fetch Qobuz's own storefront pages.
  if (!result || !isQobuzUrl(result.url)) return result;
  const country = options.country || DEFAULT_COUNTRY;
  const next = { ...result, url: localizeQobuzUrl(result.url, country) };
  if (next.price === undefined && !result._priceLocaleUnsupported) {
    const deadline = createPriceEnrichmentDeadline(options.deadlineMs);
    try {
      // Owner decision (issue #48, PR #86): only the purchase modal is a
      // verified LIST-price source. Page JSON-LD can carry the Sublime
      // subscriber price, so a modal failure leaves the link without a price.
      const modal = await fetchQobuzModalPrice(next.url, { signal: deadline.signal });
      if (deadline.signal.aborted) return next;
      // The modal tier label is part of the price's identity. Never attach an
      // amount whose tier is unverified, and never relabel it with the search
      // item's maximum quality (which may describe a different offer).
      if (modal && modal.quality && modal.currency) {
        next.price = modal.price;
        next.currency = modal.currency;
        next.quality = modal.quality;
      } else if (modal && modal.quality) {
        // The modal amount is valid but its display symbol was ambiguous or
        // unmapped. Read ONLY an unambiguous ISO currency from the localized
        // page; never substitute the page's amount (Copilot review, PR #86).
        const resp = await requestText(next.url, { headers: PAGE_HEADERS, signal: deadline.signal });
        if (deadline.signal.aborted) return next;
        if (resp.ok) {
          const currency = parseQobuzPageCurrency(resp.text);
          if (currency) {
            next.price = modal.price;
            next.currency = currency;
            next.quality = modal.quality;
          }
        }
      }
    } finally {
      deadline.clear();
    }
  }
  if (next.price !== undefined && !next.quality) {
    // Prices carried by the search item itself retain its quality label.
    next.quality = qobuzQualityLabel(result._bit, result._sr);
  }
  return next;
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
        // Helper ids for the mobile-API price fallback; stripped before returning.
        _albumId: item.id,
        _bandId: item.band_id,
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
  // The autocomplete response carries no price, so each found link gets its own
  // price lookup (album page, mobile-API fallback; both cached).
  const withPrices = await Promise.all(ranked.map((result) => attachBandcampPrice(result)));
  return withPrices.map(({ _albumId, _bandId, ...result }) => result);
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

    const mapped = items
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
      .map((item) => {
        const result = {
          store: "Qobuz",
          title: String(item.title).trim(),
          artist: String(item.artist.name).trim(),
          url: localizeQobuzUrl(
            /^https?:\/\//.test(item.url) ? item.url : `https://www.qobuz.com${item.url}`,
            country,
          ),
        };
        // Copilot review (PR #86): localeForCountry falls back to fi-en for
        // unmapped countries (e.g. NZ) — mark the result so attachQobuzPrice
        // omits the page-fetched price instead of storing a wrong-locale
        // storefront price. A price carried by the search item itself is in
        // the requested country's storefront and stays valid.
        if (!supportsCountry(country)) result._priceLocaleUnsupported = true;
        // Price straight from the search item when the payload carries one;
        // attachQobuzPrice below reads it off the store page otherwise.
        const info = qobuzPriceFromAlbum(item);
        if (info) Object.assign(result, info);
        // Helper fields for edition/price selection; stripped before returning.
        result._hires = item.hires === true;
        result._bit = item.maximum_bit_depth;
        result._sr = item.maximum_sampling_rate;
        return result;
      });

    const ranked = rankResults(mapped, artist, title);
    if (!ranked.length) return [];

    // Qobuz lists each quality as its own purchasable album entry. When several
    // editions match, the Hi-Res one wins — both for the link and the price —
    // because that is the download this wishlist exists to buy (issue #48).
    const credible = mapped
      .map((result) => ({ result, score: scoreResult(result, artist, title) }))
      .filter(({ score }) => score.titleScore > 0 && score.artistScore > 0 && score.totalScore >= MIN_MATCH_SCORE);
    // The Hi-Res preference applies only within the best match's release and
    // artist: release identity is compared explicitly (an edition-marker
    // parenthetical like "(2017 Remaster)" is the same release, any other
    // parenthetical like "(Live at Wembley)" is a different recording) and
    // the artist score must tie, so a companion release, a live recording or
    // a different (partially matching) artist cannot jump ahead of a better
    // match (Copilot review thread, PR #86).
    const topScore = scoreResult(ranked[0], artist, title);
    const topIdentity = releaseIdentity(ranked[0].title);
    // Quality first; equal-quality ties use the same match ranking as
    // rankResults instead of relying on API order (Copilot review, PR #86).
    const hiresOffers = credible
      .filter(({ result, score }) => result._hires && releaseIdentity(result.title) === topIdentity && score.artistScore === topScore.artistScore)
      .sort(
        (left, right) =>
          (right.result._bit || 0) - (left.result._bit || 0) ||
          (right.result._sr || 0) - (left.result._sr || 0) ||
          right.score.totalScore - left.score.totalScore ||
          left.result.title.length - right.result.title.length ||
          left.result.artist.length - right.result.artist.length,
      );
    const chosen = hiresOffers.length ? hiresOffers[0].result : ranked[0];

    const withPrice = await attachQobuzPrice(chosen, { country });
    const { _hires, _bit, _sr, _priceLocaleUnsupported, ...clean } = withPrice;
    return [clean];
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
  const value = String(url);
  const locale = localeForCountry(country);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return value;
  }
  const host = parsed.hostname.toLowerCase();
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      (host !== "www.qobuz.com" && host !== "qobuz.com")) {
    return value;
  }
  const segments = parsed.pathname.split("/");
  if (segments.length > 1 && /^[a-z]{2}-[a-z]{2}$/i.test(segments[1])) {
    segments[1] = locale;
  } else {
    segments.splice(1, 0, locale);
  }
  parsed.pathname = segments.join("/");
  return parsed.toString();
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
  parseBandcampTralbum,
  bandcampPriceFromTralbumData,
  parseQobuzPagePrice,
  parseQobuzPurchaseModal,
  parseDisplayedPrice,
  qobuzPriceFromAlbum,
  // Focused transport/cache/parser tests; production callers use the functions above.
  _test: {
    requestText,
    requestJsonH2Once,
    setCached,
    getCached,
    dropCacheEntry,
    responseCache,
    getTextCacheBytes: () => textCacheBytes,
    attachBandcampPrice,
    attachQobuzPrice,
    releaseIdentity,
    parseQobuzPageCurrency,
    MAX_PAGE_CHARS,
    MAX_CACHE_ENTRIES,
    MAX_TEXT_CACHE_BYTES,
    PRICE_ENRICHMENT_DEADLINE_MS,
  },
};
