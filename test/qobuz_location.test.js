"use strict";

const assert = require("node:assert");
const { describe, it } = require("node:test");
const {
  detectCountry,
  normalizeCountry,
  localeForCountry,
} = require("../src/qobuz_location");
const { localizeQobuzUrl } = require("../src/search");

describe("Qobuz location", () => {
  it("detects a country from common locale formats", () => {
    assert.strictEqual(detectCountry({ LANG: "fi_FI.UTF-8" }), "FI");
    assert.strictEqual(detectCountry({ LC_ALL: "sv-SE" }), "SE");
  });

  it("prefers the explicit environment override", () => {
    assert.strictEqual(
      detectCountry({ ROON_WISHLIST_QOBUZ_COUNTRY: "DE", LANG: "fi_FI.UTF-8" }),
      "DE",
    );
  });

  it("falls back to Finland when no country can be detected", () => {
    assert.strictEqual(detectCountry({}), "FI");
    assert.strictEqual(normalizeCountry(" fi "), "FI");
    assert.strictEqual(normalizeCountry("FIN"), "");
  });

  it("maps countries to Qobuz URL locales", () => {
    assert.strictEqual(localeForCountry("FI"), "fi-en");
    assert.strictEqual(localeForCountry("US"), "us-en");
    assert.strictEqual(localeForCountry("DE"), "de-de");
    assert.strictEqual(localeForCountry("XX"), "fi-en");
  });

  it("localizes an existing Qobuz URL without changing its album path", () => {
    assert.strictEqual(
      localizeQobuzUrl("https://www.qobuz.com/fr-fr/album/ride-the-lightning/abc", "FI"),
      "https://www.qobuz.com/fi-en/album/ride-the-lightning/abc",
    );
  });

  it("adds the configured locale when the Qobuz URL has none and preserves its query", () => {
    assert.strictEqual(
      localizeQobuzUrl("https://www.qobuz.com/album/ride-the-lightning/abc?foo=bar", "FI"),
      "https://www.qobuz.com/fi-en/album/ride-the-lightning/abc?foo=bar",
    );
    assert.strictEqual(
      localizeQobuzUrl("https://qobuz.com/album/ride-the-lightning/abc", "DE"),
      "https://qobuz.com/de-de/album/ride-the-lightning/abc",
    );
  });

  it("leaves non-Qobuz and invalid URLs unchanged", () => {
    assert.strictEqual(localizeQobuzUrl("https://example.com/album/x/123", "FI"), "https://example.com/album/x/123");
    assert.strictEqual(localizeQobuzUrl("not a url", "FI"), "not a url");
  });
});
