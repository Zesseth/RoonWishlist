"use strict";

const fs = require("fs");
const path = require("path");

// Data dir is configurable so it can live outside the install dir on a server
// (e.g. ROON_WISHLIST_DATA_DIR=/var/lib/roon-wishlist).
const DATA_DIR = process.env.ROON_WISHLIST_DATA_DIR || path.join(__dirname, "..", "data");
const DATA_FILE = path.join(DATA_DIR, "wishlist.json");

// In-memory cache keyed on the file's mtime, so repeated reads (every getAll/status
// call) don't re-parse the JSON unless the file actually changed. This keeps the hot
// path syscall-light without risking staleness if the file is edited externally.
let cache = null;
let cacheMtimeMs = -1;

function load() {
  let stat;
  try {
    stat = fs.statSync(DATA_FILE);
  } catch {
    // File doesn't exist yet (or is unreadable): empty wishlist.
    cache = [];
    cacheMtimeMs = -1;
    return cache;
  }
  if (cache && stat.mtimeMs === cacheMtimeMs) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    if (!Array.isArray(cache)) cache = [];
  } catch {
    cache = [];
  }
  cacheMtimeMs = stat.mtimeMs;
  return cache;
}

// Atomic write: write to a temp file and rename over the target so a crash mid-write
// can never leave a truncated/corrupt wishlist.json. Updates the cache in lock-step.
function save(list) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), "utf8");
  fs.renameSync(tmp, DATA_FILE);
  cache = list;
  try {
    cacheMtimeMs = fs.statSync(DATA_FILE).mtimeMs;
  } catch {
    cacheMtimeMs = -1;
  }
}

function add(album) {
  const list = load().slice();
  const key = albumKey(album);
  if (list.find((a) => albumKey(a) === key)) return false;
  list.push(normalizeAlbum(album));
  save(list);
  return true;
}

function upsert(album) {
  const list = load().slice();
  const key = albumKey(album);
  const idx = list.findIndex((a) => albumKey(a) === key);
  if (idx === -1) {
    list.push(normalizeAlbum(album));
    save(list);
    return "added";
  }

  const next = normalizeAlbum(album, list[idx]);
  if (sameAlbum(list[idx], next)) return "unchanged";
  list[idx] = next;
  save(list);
  return "updated";
}

function remove(album) {
  const list = load();
  const key = albumKey(album);
  const filtered = list.filter((a) => albumKey(a) !== key);
  if (filtered.length === list.length) return false;
  save(filtered);
  return true;
}

function replaceAll(albums) {
  const seen = new Set();
  const next = [];
  for (const album of albums || []) {
    const normalized = normalizeAlbum(album);
    if (!normalized.artist || !normalized.title) continue;
    const key = albumKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(normalized);
  }
  save(next);
  return next.length;
}

function getAll() {
  // Return a copy so callers can't mutate the cached array in place.
  return load().slice();
}

function albumKey(album) {
  return `${(album.artist || "").toLowerCase().trim()}||${(album.title || "").toLowerCase().trim()}`;
}

function normalizeAlbum(album, existing) {
  const next = {
    ...(existing || {}),
    ...(album || {}),
    artist: String(album && album.artist ? album.artist : (existing && existing.artist) || "").trim(),
    title: String(album && album.title ? album.title : (existing && existing.title) || "").trim(),
  };
  const buyLinks = normalizeBuyLinks(album && album.buyLinks);
  if (buyLinks) next.buyLinks = buyLinks;
  else if (album && Object.prototype.hasOwnProperty.call(album, "buyLinks")) next.buyLinks = [];
  else if (existing && Array.isArray(existing.buyLinks)) next.buyLinks = normalizeBuyLinks(existing.buyLinks);
  if (existing && existing.addedAt) next.addedAt = existing.addedAt;
  else next.addedAt = album && album.addedAt ? album.addedAt : new Date().toISOString();
  // The stored source normally wins, so a routine upsert (a status flag, a link
  // refresh) can never quietly re-label where an entry came from. The one exception is
  // an album the low-quality scan found that the user has since tagged in Roon: Roon is
  // the master for tagged albums, and leaving it labelled "low-quality" makes the tag
  // invisible to every roon-tag code path (ownership flagging, untag removal) while the
  // clean step keeps deleting an entry the next sync adds straight back.
  if (existing && existing.source) {
    next.source = promoteSource(existing.source, album && album.source);
  } else if (album && album.source) {
    next.source = album.source;
  } else if (!next.source) {
    next.source = "manual";
  }
  return next;
}

function promoteSource(existingSource, incomingSource) {
  // Deliberately only this one promotion. A hand-added entry stays "manual" even when
  // tagged, so untagging in Roon still cannot delete something the user typed in.
  if (existingSource === "low-quality" && incomingSource === "roon-tag") return "roon-tag";
  return existingSource;
}

// Buy links are rendered as clickable hrefs in the web UI, so a stored link must
// be a plain http(s) URL — anything else (javascript:, data:, file:, ...) would
// be a stored-XSS vector. Outbound fetches of store URLs are host-checked
// separately in src/search.js.
function isSafeStoreUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || ""));
  } catch {
    return false;
  }
  return parsed.protocol === "https:" || parsed.protocol === "http:";
}

function normalizeBuyLinks(links) {
  if (!Array.isArray(links)) return undefined;
  return links
    .map((link) => {
      const normalized = {
        store: String(link && link.store ? link.store : "").trim(),
        title: String(link && link.title ? link.title : "").trim(),
        artist: String(link && link.artist ? link.artist : "").trim(),
        url: String(link && link.url ? link.url : "").trim(),
      };
      // A link keeps a numeric price only when the store's own payload carried
      // one and its ISO 4217 currency is known — never an estimate or a bare
      // ambiguous amount. displayPrice is the store's formatted string (e.g.
      // "13,99 €") and may stand alone; quality labels the tier the price
      // refers to (e.g. "24-bit/96 kHz" on Qobuz).
      // Only a number or a non-blank numeric string can carry a price:
      // Number(null), Number("") and Number(false) all evaluate to 0 (and
      // Number(true) to 1), so any other type is rejected before coercing —
      // a missing price must never become a "free" price.
      const rawPrice = link && link.price;
      const price = typeof rawPrice === "number" ||
        (typeof rawPrice === "string" && rawPrice.trim() !== "")
        ? Number(rawPrice)
        : NaN;
      const currency = String(link && link.currency ? link.currency : "").trim().toUpperCase();
      const hasCurrency = /^[A-Z]{3}$/.test(currency);
      if (hasCurrency) normalized.currency = currency;
      if (Number.isFinite(price) && price >= 0 && hasCurrency) normalized.price = price;
      const displayPrice = String(link && link.displayPrice ? link.displayPrice : "").trim();
      if (displayPrice) normalized.displayPrice = displayPrice.slice(0, 40);
      if (link && link.priceMinimum === true &&
          (normalized.price !== undefined || normalized.displayPrice)) {
        normalized.priceMinimum = true;
      }
      const quality = String(link && link.quality ? link.quality : "").trim();
      if (quality) normalized.quality = quality.slice(0, 60);
      return normalized;
    })
    .filter((link) => link.store && isSafeStoreUrl(link.url));
}

function sameAlbum(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

module.exports = { add, upsert, remove, replaceAll, getAll, isSafeStoreUrl };
