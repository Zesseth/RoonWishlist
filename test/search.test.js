"use strict";

const assert = require("node:assert");
const { describe, it } = require("node:test");
const { EventEmitter } = require("node:events");
const http2 = require("node:http2");
const {
  searchBandcamp,
  searchQobuz,
  searchAll,
  availableOnQobuz,
  buildQuery,
  rankResults,
  toBandcampUrl,
  parseBandcampTralbum,
  parseQobuzPagePrice,
  parseQobuzPurchaseModal,
  parseDisplayedPrice,
  qobuzPriceFromAlbum,
  _test: searchTestInternals,
} = require("../src/search");

describe("buildQuery", () => {
  it("should keep plain titles unchanged", () => {
    assert.strictEqual(buildQuery("Metallica", "Ride The Lightning"), "Metallica Ride The Lightning");
  });

  it("should strip parenthetical edition markers from the query", () => {
    assert.strictEqual(
      buildQuery("Metallica", "Ride The Lightning (Remastered)"),
      "Metallica Ride The Lightning",
    );
  });

  it("should strip bracketed edition markers and standalone marker words", () => {
    assert.strictEqual(
      buildQuery("Pink Floyd", "The Wall [Deluxe Edition]"),
      "Pink Floyd The Wall",
    );
  });

  it("should fall back to the raw title when stripping removes everything", () => {
    assert.strictEqual(buildQuery("Artist", "(Remastered)"), "Artist (Remastered)");
  });

  it("should return only the artist when the title is empty", () => {
    assert.strictEqual(buildQuery("Adele", ""), "Adele");
  });
});

describe("rankResults", () => {
  const exactMatch = {
    store: "Bandcamp",
    title: "Master Of Puppets",
    artist: "Metallica",
    url: "https://metallica.bandcamp.com/album/master-of-puppets",
  };

  it("should reject a cover/stem band whose name embeds the wishlist artist in parentheses", () => {
    const results = rankResults(
      [
        {
          store: "Bandcamp",
          title: "Master Of Puppets",
          artist: "Metallica (First to Eleven Stems)",
          url: "https://firsttoelevenstems.bandcamp.com/album/master-of-puppets",
        },
      ],
      "Metallica",
      "Master of Puppets (Remastered)",
    );
    assert.deepStrictEqual(results, []);
  });

  it("should reject a tribute act whose name appends the wishlist artist", () => {
    const results = rankResults(
      [
        {
          store: "Bandcamp",
          title: "Master Of Puppets",
          artist: "Metallica Tribute",
          url: "https://metallicatribute.bandcamp.com/album/master-of-puppets",
        },
      ],
      "Metallica",
      "Master of Puppets (Remastered)",
    );
    assert.deepStrictEqual(results, []);
  });

  it("should keep an exact artist and title match", () => {
    const results = rankResults([exactMatch], "Metallica", "Master of Puppets (Remastered)");
    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].url, exactMatch.url);
  });

  it("should keep a match when only the artist name has an edition marker word", () => {
    const results = rankResults(
      [
        {
          store: "Bandcamp",
          title: "Master Of Puppets",
          artist: "Metallica (Deluxe)",
          url: "https://metallica.bandcamp.com/album/master-of-puppets",
        },
      ],
      "Metallica",
      "Master of Puppets (Remastered)",
    );
    assert.strictEqual(results.length, 1);
  });

  it("should still allow an exact-title result with a partial but overlapping artist name", () => {
    const results = rankResults(
      [
        {
          store: "Bandcamp",
          title: "Abbey Road",
          artist: "The Beatles",
          url: "https://thebeatles.bandcamp.com/album/abbey-road",
        },
      ],
      "Beatles",
      "Abbey Road",
    );
    assert.strictEqual(results.length, 1);
  });

  it("should reject a combined release whose title merely contains the wanted title", () => {
    // Measured live (issue #87): Bandcamp's autocomplete for "Amorphis Tales from
    // the Thousand Lakes" returns only the combined "... / Black Winter Day" release.
    // Substring containment must not make that pass as the wanted album.
    const results = rankResults(
      [
        {
          store: "Bandcamp",
          title: "Tales from the Thousand Lakes / Black Winter Day",
          artist: "Amorphis",
          url: "https://relapsealumni.bandcamp.com/album/tales-from-the-thousand-lakes-black-winter-day",
        },
      ],
      "Amorphis",
      "Tales from the Thousand Lakes",
    );
    assert.deepStrictEqual(results, []);
  });

  it("should keep a standalone edition-marker word as a containment match", () => {
    // "Master of Puppets Remastered" (no parentheses) is an edition of the wanted
    // album, not a different release: the remainder is only an edition marker.
    const results = rankResults(
      [
        {
          store: "Bandcamp",
          title: "Master of Puppets Remastered",
          artist: "Metallica",
          url: "https://metallica.bandcamp.com/album/master-of-puppets-remastered",
        },
      ],
      "Metallica",
      "Master of Puppets",
    );
    assert.strictEqual(results.length, 1);
  });
});

describe("toBandcampUrl (issue #87)", () => {
  it("returns the full album URL from item_url_path", () => {
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "https://machinaesupremacy.bandcamp.com",
        item_url_path: "https://machinaesupremacy.bandcamp.com/album/machinae-supremacy",
      }),
      "https://machinaesupremacy.bandcamp.com/album/machinae-supremacy",
    );
  });

  it("joins a relative item_url_path with the artist root", () => {
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "https://machinaesupremacy.bandcamp.com/",
        item_url_path: "/album/machinae-supremacy",
      }),
      "https://machinaesupremacy.bandcamp.com/album/machinae-supremacy",
    );
  });

  it("returns null when only the artist root is present — that is not an album link", () => {
    assert.strictEqual(toBandcampUrl({ item_url_root: "https://amorphis.bandcamp.com" }), null);
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "https://relapsealumni.bandcamp.com",
        item_url_path: "https://relapsealumni.bandcamp.com/track/black-winter-day",
      }),
      null,
    );
    assert.strictEqual(toBandcampUrl({}), null);
    assert.strictEqual(toBandcampUrl(null), null);
  });

  it("allows custom-domain album links over http(s) — only the scheme and album path are validated (Copilot review, PR #86)", () => {
    // Bandcamp artists can use custom domains; the stored link is not fetched
    // server-side unless the host is Bandcamp's own (attachBandcampPrice guard).
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "https://artist-example.com",
        item_url_path: "/album/something",
      }),
      "https://artist-example.com/album/something",
    );
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "https://machinaesupremacy.bandcamp.com",
        item_url_path: "/album/machinae-supremacy",
      }),
      "https://machinaesupremacy.bandcamp.com/album/machinae-supremacy",
    );
    // Non-album paths and non-http(s) schemes are still rejected.
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "https://artist-example.com",
        item_url_path: "/merch",
      }),
      null,
    );
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "javascript://artist-example.com",
        item_url_path: "/album/something",
      }),
      null,
    );
  });

  it("returns null for a non-http(s) scheme even on a matching host (javascript://bandcamp.com parses with that hostname)", () => {
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "javascript://bandcamp.com",
        item_url_path: "/album/something",
      }),
      null,
    );
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "ftp://bandcamp.com",
        item_url_path: "/album/something",
      }),
      null,
    );
  });
});

describe("search module", () => {
  describe("searchBandcamp", () => {
    it("should return array for valid input", async () => {
      const result = await searchBandcamp("The Beatles", "Abbey Road");
      assert.ok(Array.isArray(result));
    });

    it("should find an album the autocomplete ranks first over HTTP/2 (issue #87)", async () => {
      // Live call, like the other store tests. "Amorphis Chapters" has "Chapters" by
      // Amorphis as the top autocomplete result at relapsealumni.bandcamp.com, but
      // Bandcamp's edge bot-challenges undici's fetch transport for this endpoint —
      // this exercises the HTTP/2 path.
      const results = await searchBandcamp("Amorphis", "Chapters");
      assert.ok(results.length >= 1, "expected the search to find Chapters");
      assert.strictEqual(results[0].artist, "Amorphis");
      assert.strictEqual(results[0].url, "https://relapsealumni.bandcamp.com/album/chapters");
    });

    it("should return empty array for empty input", async () => {
      const result = await searchBandcamp("", "");
      assert.deepStrictEqual(result, []);
    });

    it("should handle artist without title", async () => {
      const result = await searchBandcamp("Adele", "");
      assert.ok(Array.isArray(result));
    });
  });

  describe("searchQobuz", () => {
    it("should return array for valid input", async () => {
      const result = await searchQobuz("The Beatles", "Abbey Road");
      assert.ok(Array.isArray(result));
    });

    it("should return empty array for empty input", async () => {
      const result = await searchQobuz("", "");
      assert.deepStrictEqual(result, []);
    });

    it("should handle artist without title", async () => {
      const result = await searchQobuz("Adele", "");
      assert.ok(Array.isArray(result));
    });
  });

  describe("searchAll", () => {
    it("should search both platforms for valid input", async () => {
      const result = await searchAll("The Beatles", "Abbey Road");
      assert.ok(Array.isArray(result));
    });

    it("should return empty array for empty input", async () => {
      const result = await searchAll("", "");
      assert.deepStrictEqual(result, []);
    });

    it("should combine results from both platforms", async () => {
      const result = await searchAll("Pink Floyd", "The Wall");
      assert.ok(Array.isArray(result));
      // Result is combined array, could be empty if no results
    });
  });
});

describe("availableOnQobuz", () => {
  // Shape captured from the live public album/search payload (issue #34): every
  // album item carries explicit streamable/purchasable flags.
  const qobuzItem = (artist, title, streamable) => ({
    title,
    artist: { name: artist },
    streamable,
    purchasable: streamable !== false,
  });

  it("counts a streamable catalogue hit as available", () => {
    assert.strictEqual(
      availableOnQobuz([qobuzItem("Opeth", "Blackwater Park", true)], "Opeth", "Blackwater Park"),
      true,
    );
  });

  it("does not count a purchase-only release: in the catalogue but not streamable", () => {
    assert.strictEqual(
      availableOnQobuz([qobuzItem("Opeth", "Blackwater Park", false)], "Opeth", "Blackwater Park"),
      false,
    );
  });

  it("falls back to catalogue existence when the payload has no streamable flag", () => {
    const item = qobuzItem("Opeth", "Blackwater Park", undefined);
    delete item.streamable;
    assert.strictEqual(availableOnQobuz([item], "Opeth", "Blackwater Park"), true);
  });

  it("does not let a different act's similarly-titled album satisfy the probe", () => {
    assert.strictEqual(
      availableOnQobuz([qobuzItem("Pink Floyd", "Wish You Were Here", true)], "Opeth", "Wish You Were Here"),
      false,
    );
  });

  it("returns false for an empty catalogue answer", () => {
    assert.strictEqual(availableOnQobuz([], "Opeth", "Blackwater Park"), false);
  });

  it("finds the album when it is not the first search result", () => {
    // Live shape from the Machinae Supremacy self-titled case: the search returns
    // the artist's other albums first and the wanted one further down. All items
    // must survive to the ranking stage, which needs a distinct dedupe key per
    // result — a shared placeholder URL collapsed the set to its first item and
    // the probe answered "not available" for a streamable album.
    const album = (title, id) => ({
      title,
      artist: { name: "Machinae Supremacy" },
      url: `https://www.qobuz.com/fi-en/album/${id}`,
      id,
      streamable: true,
    });
    assert.strictEqual(
      availableOnQobuz(
        [
          album("A View From The End Of The World", "aaaa"),
          album("Overworld", "bbbb"),
          album("Phantom Shadow", "cccc"),
          album("Rise Of A Digital Nation", "dddd"),
          album("Deus Ex Machinae", "eeee"),
          album("Machinae Supremacy", "tk9cknzw7gdyn"),
        ],
        "Machinae Supremacy",
        "Machinae Supremacy",
      ),
      true,
    );
  });

  it("dedupes on the album identity when the API omits urls", () => {
    const album = (title, id) => ({
      title,
      artist: { name: "Machinae Supremacy" },
      id,
      streamable: true,
    });
    assert.strictEqual(
      availableOnQobuz(
        [
          album("A View From The End Of The World", "aaaa"),
          album("Machinae Supremacy", "tk9cknzw7gdyn"),
        ],
        "Machinae Supremacy",
        "Machinae Supremacy",
      ),
      true,
    );
  });
});

describe("artist punctuation matching (issue #78)", () => {
  const stormSeeker = {
    store: "Qobuz",
    title: "Storm Seeker",
    artist: "ICS Vortex",
    url: "https://www.qobuz.com/album/storm-seeker-ics-vortex",
  };

  it("accepts the store's undotted artist when the wishlist artist is dotted", () => {
    const results = rankResults([stormSeeker], "I.C.S. Vortex", "Storm Seeker");
    assert.strictEqual(results.length, 1);
  });

  it("accepts the dotted artist when the store result is the dotted spelling", () => {
    const results = rankResults(
      [{ ...stormSeeker, artist: "I.C.S. Vortex" }],
      "ICS Vortex",
      "Storm Seeker",
    );
    assert.strictEqual(results.length, 1);
  });

  it("counts the album as available on Qobuz under the dotted spelling", () => {
    // The exact shape of the live false negative: Roon's metadata said
    // "I.C.S. Vortex", Qobuz's catalogue says "ICS Vortex", and the probe
    // answered "not available" for an album that is streamable.
    assert.strictEqual(
      availableOnQobuz(
        [
          {
            title: "Storm Seeker",
            artist: { name: "ICS Vortex" },
            streamable: true,
            purchasable: true,
          },
        ],
        "I.C.S. Vortex",
        "Storm Seeker",
      ),
      true,
    );
  });
});

describe("searchBandcamp punctuation fallback (issue #78)", () => {
  it("finds the album although the wishlist artist is dotted", async () => {
    // Bandcamp's autocomplete returns nothing for "I.C.S. Vortex" at the query
    // level; the fallback re-asks with the punctuation stripped and finds the
    // Soulseller Records page. Live call, like the other store tests.
    const results = await searchBandcamp("I.C.S. Vortex", "Storm Seeker");
    assert.ok(Array.isArray(results));
    assert.ok(results.length >= 1, "expected the fallback query to find the album");
    assert.strictEqual(results[0].artist, "ICS Vortex");
  });
});

describe("releaseIdentity recording qualifiers (PR #86)", () => {
  const base = searchTestInternals.releaseIdentity("Studio Album");

  it("keeps recording variants even when they contain version or edition", () => {
    for (const segment of [
      "(Live Version)",
      "(Acoustic Version)",
      "(Instrumental Edition)",
      "(Demo Version)",
      "(Orchestral Version)",
      "(2020 Remix Edition)",
      "[Live Version]",
    ]) {
      assert.notStrictEqual(searchTestInternals.releaseIdentity(`Studio Album ${segment}`), base, segment);
    }
  });

  it("still removes segments that only identify an edition", () => {
    for (const segment of [
      "(2017 Remaster)",
      "(Deluxe Edition)",
      "(Expanded Edition)",
      "(25th Anniversary)",
      "(Remastered 2017)",
      "(Version 2)",
      "(Bonus Track)",
      "(Limited Edition)",
      "(Special Edition)",
      "(International Version)",
    ]) {
      assert.strictEqual(searchTestInternals.releaseIdentity(`Studio Album ${segment}`), base, segment);
    }
  });

  it("keeps named qualifiers that contain an edition marker word (Copilot review, PR #86)", () => {
    for (const segment of ["(Taylor's Version)", "(Taylor's Version) [Remastered]"]) {
      assert.notStrictEqual(searchTestInternals.releaseIdentity(`Studio Album ${segment}`), base, segment);
    }
  });
});

describe("price extraction (issue #48)", () => {
  // Bandcamp embeds the sale data HTML-escaped in the data-tralbum attribute.
  const tralbumHtml = (tralbum) => {
    const encoded = JSON.stringify(tralbum).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    return `<div class="tralbum" data-tralbum="${encoded}"></div>`;
  };

  describe("parseBandcampTralbum", () => {
    it("reads a fixed price and currency from data-tralbum", () => {
      const parsed = parseBandcampTralbum(
        tralbumHtml({ current: { type: "album", is_set_price: true, set_price: 9, minimum_price: 9, currency: "EUR" } }),
      );
      assert.deepStrictEqual(parsed, { price: 9, currency: "EUR" });
    });

    it("prefers set_price over a diverging current.price on a fixed-price release (Copilot review, PR #86)", () => {
      const parsed = parseBandcampTralbum(
        tralbumHtml({ current: { type: "album", is_set_price: true, price: 2, set_price: 9, currency: "EUR" } }),
      );
      assert.deepStrictEqual(parsed, { price: 9, currency: "EUR" });
    });

    it("uses the store-stated minimum for a name-your-price release", () => {
      const parsed = parseBandcampTralbum(
        tralbumHtml({ current: { type: "album", is_set_price: null, set_price: 7, minimum_price: 7, currency: "EUR" } }),
      );
      assert.strictEqual(parsed.price, 7);
      assert.strictEqual(parsed.currency, "EUR");
      assert.strictEqual(parsed.priceMinimum, true);
    });

    it("uses minimum_price instead of a non-fixed current.price and marks it as a minimum", () => {
      const parsed = parseBandcampTralbum(
        tralbumHtml({ current: { type: "album", is_set_price: false, price: 0, minimum_price: 7, currency: "EUR" } }),
      );
      assert.strictEqual(parsed.price, 7);
      assert.strictEqual(parsed.priceMinimum, true);
    });

    it("keeps a zero price for a free release instead of dropping it", () => {
      const parsed = parseBandcampTralbum(
        tralbumHtml({ current: { type: "album", is_set_price: null, minimum_price: 0, currency: "EUR" } }),
      );
      assert.strictEqual(parsed.price, 0);
      assert.strictEqual(parsed.priceMinimum, undefined);
    });

    it("rejects a negative price instead of storing it (Copilot review, PR #86)", () => {
      const parsed = parseBandcampTralbum(
        tralbumHtml({ current: { type: "album", is_set_price: true, set_price: -5, currency: "EUR" } }),
      );
      assert.strictEqual(parsed.price, null);
    });

    it("falls back to the ld+json priceCurrency when data-tralbum has none", () => {
      const html =
        tralbumHtml({ current: { type: "album", is_set_price: true, set_price: 8 } }) +
        '<script type="application/ld+json">{"@type":"MusicAlbum","offers":{"@type":"Offer","price":8,"priceCurrency":"USD"}}</script>';
      const parsed = parseBandcampTralbum(html);
      assert.strictEqual(parsed.price, 8);
      assert.strictEqual(parsed.currency, "USD");
    });

    it("returns null price when the page carries no price data at all", () => {
      assert.strictEqual(parseBandcampTralbum("<html><body>client challenge</body></html>"), null);
      const parsed = parseBandcampTralbum(tralbumHtml({ current: { type: "album" } }));
      assert.deepStrictEqual(parsed, { price: null, currency: null });
    });
  });

  describe("qobuzPriceFromAlbum", () => {
    it("prefers the hi-res price field on a hires album", () => {
      const info = qobuzPriceFromAlbum({
        price: 9.99,
        hires: true,
        hires_price: 13.99,
        maximum_bit_depth: 24,
        maximum_sampling_rate: 96,
        currency: "EUR",
        display_price: "13,99 €",
      });
      assert.strictEqual(info.price, 13.99);
      assert.strictEqual(info.quality, "24-bit/96 kHz");
      assert.strictEqual(info.currency, "EUR");
      // The album-level display_price may describe another tier, so it is
      // dropped when the price comes from hires_price; the UI formats the number.
      assert.strictEqual(info.displayPrice, null);
    });

    it("picks the highest-quality entry when the payload carries per-format offers", () => {
      const info = qobuzPriceFromAlbum({
        formats: [
          { price: 9.99, maximum_bit_depth: 16, maximum_sampling_rate: 44.1 },
          { price: 17.99, maximum_bit_depth: 24, maximum_sampling_rate: 192 },
        ],
      });
      assert.strictEqual(info.price, 17.99);
      assert.strictEqual(info.quality, "24-bit/192 kHz");
    });

    it("falls back to the single album price when no tier-specific field exists", () => {
      const info = qobuzPriceFromAlbum({ price: 8.99, hires: false, maximum_bit_depth: 16, maximum_sampling_rate: 44.1 });
      assert.strictEqual(info.price, 8.99);
      assert.strictEqual(info.quality, "16-bit/44.1 kHz");
    });

    it("drops the album-level display price when the price comes from hires_price (it may describe another tier)", () => {
      const info = qobuzPriceFromAlbum({
        price: 9.99,
        display_price: "9,99 €",
        hires: true,
        hires_price: 13.99,
        maximum_bit_depth: 24,
        maximum_sampling_rate: 96,
        currency: "EUR",
      });
      assert.strictEqual(info.price, 13.99);
      assert.strictEqual(info.displayPrice, null);
    });

    it("returns null when the payload carries no price at all", () => {
      assert.strictEqual(qobuzPriceFromAlbum({ title: "X", hires: true }), null);
      assert.strictEqual(qobuzPriceFromAlbum(null), null);
    });

    it("rejects negative prices in every field (Copilot review, PR #86)", () => {
      assert.strictEqual(qobuzPriceFromAlbum({ price: -5 }), null);
      assert.strictEqual(qobuzPriceFromAlbum({ hires: true, hires_price: -5 }), null);
      const info = qobuzPriceFromAlbum({
        formats: [
          { price: -3, maximum_bit_depth: 24, maximum_sampling_rate: 192 },
          { price: 9.99, maximum_bit_depth: 16, maximum_sampling_rate: 44.1 },
        ],
      });
      assert.strictEqual(info.price, 9.99);
    });
  });

  describe("parseQobuzPagePrice", () => {
    const pageWithLdJson = (ldjson) =>
      `<html><head><script type="application/ld+json">${JSON.stringify(ldjson)}</script></head><body></body></html>`;

    it("reads offers.price and priceCurrency from the Product JSON-LD (measured live shape)", () => {
      const html = pageWithLdJson({
        "@context": "https://schema.org/",
        "@type": "Product",
        name: "OK Computer OKNOTOK 1997 2017",
        offers: { "@type": "Offer", priceCurrency: "EUR", price: 20.49 },
      });
      assert.deepStrictEqual(parseQobuzPagePrice(html), { price: 20.49, currency: "EUR" });
    });

    it("takes the highest price as the Hi-Res tier proxy, paired with its own currency (owner decision)", () => {
      const html = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "EUR", price: 9.99 },
          { "@type": "Offer", priceCurrency: "EUR", price: 17.99 },
        ],
      });
      assert.deepStrictEqual(parseQobuzPagePrice(html), { price: 17.99, currency: "EUR" });
    });

    it("keeps the price when several offers agree on it", () => {
      const html = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "EUR", price: 17.99 },
          { "@type": "Offer", priceCurrency: "EUR", price: 17.99 },
        ],
      });
      assert.deepStrictEqual(parseQobuzPagePrice(html), { price: 17.99, currency: "EUR" });
    });

    it("ignores null and blank offer prices instead of counting them as 0 (Number(null) === 0)", () => {
      const html = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "EUR", price: null },
          { "@type": "Offer", priceCurrency: "EUR", price: "" },
          { "@type": "Offer", priceCurrency: "EUR", price: 20.49 },
        ],
      });
      assert.deepStrictEqual(parseQobuzPagePrice(html), { price: 20.49, currency: "EUR" });
      const allNull = pageWithLdJson({
        "@type": "Product",
        offers: [{ "@type": "Offer", priceCurrency: "EUR", price: null }],
      });
      assert.strictEqual(parseQobuzPagePrice(allNull), null);
    });

    it("pairs the price with its own offer's currency instead of mixing offers", () => {
      const html = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "USD", price: 10 },
          { "@type": "Offer", priceCurrency: "EUR", price: 20 },
        ],
      });
      assert.deepStrictEqual(parseQobuzPagePrice(html), { price: 20, currency: "EUR" });
      // Equal prices in different currencies: the first offer wins the tie deterministically.
      const tie = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "USD", price: 10 },
          { "@type": "Offer", priceCurrency: "EUR", price: 10 },
        ],
      });
      assert.deepStrictEqual(parseQobuzPagePrice(tie), { price: 10, currency: "USD" });
    });

    it("reads the measured live offer shape (OnlineOnly digital download)", () => {
      // Captured from a live Qobuz hi-res album page (Puscifer — Normal Isn't,
      // album id wcuzyrlh0dj1i, hires 24-bit/96 kHz per the search API).
      const html = pageWithLdJson({
        "@context": "https://schema.org/",
        "@type": "Product",
        name: "Normal Isn't",
        sku: "wcuzyrlh0dj1i",
        offers: {
          "@type": "Offer",
          url: "https://www.qobuz.com/fr-fr/album/normal-isnt-puscifer/wcuzyrlh0dj1i",
          priceCurrency: "EUR",
          price: 8.69,
          itemCondition: "https://schema.org/NewCondition",
          availability: "https://schema.org/OnlineOnly",
          seller: { "@type": "Organization", name: "Qobuz" },
        },
      });
      assert.deepStrictEqual(parseQobuzPagePrice(html), { price: 8.69, currency: "EUR" });
    });

    it("prefers a digital (OnlineOnly) offer over a pricier physical one", () => {
      const html = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "EUR", price: 8.69, availability: "https://schema.org/OnlineOnly" },
          { "@type": "Offer", priceCurrency: "EUR", price: 29.99, availability: "https://schema.org/InStoreOnly" },
        ],
      });
      assert.deepStrictEqual(parseQobuzPagePrice(html), { price: 8.69, currency: "EUR" });
    });

    it("returns null when the page offers only physical formats", () => {
      const html = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "EUR", price: 29.99, availability: "https://schema.org/InStoreOnly" },
        ],
      });
      assert.strictEqual(parseQobuzPagePrice(html), null);
    });

    it("rejects negative offer prices (Copilot review, PR #86)", () => {
      const html = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "EUR", price: -5 },
          { "@type": "Offer", priceCurrency: "EUR", price: 20.49 },
        ],
      });
      assert.deepStrictEqual(parseQobuzPagePrice(html), { price: 20.49, currency: "EUR" });
      const allNegative = pageWithLdJson({
        "@type": "Product",
        offers: [{ "@type": "Offer", priceCurrency: "EUR", price: -5 }],
      });
      assert.strictEqual(parseQobuzPagePrice(allNegative), null);
    });

    it("ignores boolean offer prices instead of coercing them to 0 or 1", () => {
      const html = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "EUR", price: false },
          { "@type": "Offer", priceCurrency: "EUR", price: 20.49 },
        ],
      });
      assert.deepStrictEqual(parseQobuzPagePrice(html), { price: 20.49, currency: "EUR" });
    });

    it("ignores non-product JSON-LD and analytics blobs, returns null without any offer", () => {
      const html =
        pageWithLdJson({ "@type": "MusicAlbum", name: "X" }) +
        '<script type="application/ld+json">{"items":[{"price":2.49}]}</script>';
      assert.strictEqual(parseQobuzPagePrice(html), null);
      assert.strictEqual(parseQobuzPagePrice("<html>no data</html>"), null);
    });
  });

  describe("parseQobuzPageCurrency (PR #86)", () => {
    const pageWithLdJson = (ldjson) =>
      `<html><head><script type="application/ld+json">${JSON.stringify(ldjson)}</script></head><body></body></html>`;

    it("returns the ISO currency only when all product offers agree", () => {
      const html = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "USD", price: 10 },
          { "@type": "Offer", priceCurrency: "USD", price: 17.79 },
        ],
      });
      assert.strictEqual(searchTestInternals.parseQobuzPageCurrency(html), "USD");
    });

    it("rejects conflicting, malformed and non-product currencies", () => {
      const conflicting = pageWithLdJson({
        "@type": "Product",
        offers: [
          { "@type": "Offer", priceCurrency: "USD", price: 10 },
          { "@type": "Offer", priceCurrency: "EUR", price: 17.79 },
        ],
      });
      assert.strictEqual(searchTestInternals.parseQobuzPageCurrency(conflicting), null);
      const malformed = pageWithLdJson({
        "@type": "Product",
        offers: [{ "@type": "Offer", priceCurrency: "usd", price: 10 }],
      });
      assert.strictEqual(searchTestInternals.parseQobuzPageCurrency(malformed), null);
      const nonProduct = pageWithLdJson({
        "@type": "Organization",
        offers: [{ "@type": "Offer", priceCurrency: "EUR", price: 10 }],
      });
      assert.strictEqual(searchTestInternals.parseQobuzPageCurrency(nonProduct), null);
    });
  });

  describe("parseQobuzPurchaseModal", () => {
    // Structure measured from a live Qobuz purchase modal (Insomnium —
    // Netherworlds, album id btgw77vsgh88f): radio inputs offer-item-<n>,
    // label spans whose title is the quality name, price divs with the list
    // price, and optional Sublime banner attributes on the wrapper.
    const modalHtml = (offers) =>
      offers
        .map(
          (o, i) => `
<div class="relative inline-block isolate group " data-offer-value="${1000 + i}"${o.banner ? ` data-offer-banner-price="${o.banner}" data-offer-banner-original-price="${o.price}"` : ""}>
<input type="radio" id="offer-item-${100 + i}" name="eqho-purchase-modal-offer" value="${1000 + i}" class="sr-only peer">
<label for="offer-item-${100 + i}">
<span id="offer-item-${100 + i}-label" class="typo-main-heading-xs font-bold text-primary" title="${o.label}">
${o.label}
</span>
<div id="offer-item-${100 + i}-price" class="flex flex-wrap">
<span class="flex gap-8 items-center">
<span class="typo-main-heading-xs font-bold text-primary">
${o.price}
</span>
</span>
</div>
</label>
</div>`,
        )
        .join("\n");

    it("picks the Hi-Res labeled offer's list price (measured: Hi-Res 48 kHz €17,79 over CD Quality €15,49)", () => {
      const html = modalHtml([
        { label: "Hi-Res 48 kHz", price: "€17,79", banner: "€11,89" },
        { label: "CD Quality", price: "€15,49" },
      ]);
      assert.deepStrictEqual(parseQobuzPurchaseModal(html), { price: 17.79, currency: "EUR", quality: "Hi-Res 48 kHz" });
    });

    it("prefers the Hi-Res label even when another offer is pricier", () => {
      const html = modalHtml([
        { label: "Hi-Res 48 kHz", price: "€10,00" },
        { label: "CD Quality", price: "€15,49" },
      ]);
      assert.deepStrictEqual(parseQobuzPurchaseModal(html), { price: 10, currency: "EUR", quality: "Hi-Res 48 kHz" });
    });

    it("falls back to the regular offer when no Hi-Res label exists", () => {
      const html = modalHtml([{ label: "CD Quality", price: "€15,49" }]);
      assert.deepStrictEqual(parseQobuzPurchaseModal(html), { price: 15.49, currency: "EUR", quality: "CD Quality" });
    });

    it("omits an amount when the offer tier has no store label", () => {
      const html = modalHtml([{ label: "", price: "€15,49" }]);
      assert.strictEqual(parseQobuzPurchaseModal(html), null);
    });

    it("returns null when no offer items are present", () => {
      assert.strictEqual(parseQobuzPurchaseModal("<html><body>no modal</body></html>"), null);
    });

    it("omits the price when a Hi-Res offer exists but its price cannot be parsed (Copilot review, PR #86)", () => {
      const html = modalHtml([
        { label: "Hi-Res 48 kHz", price: "€abc" },
        { label: "CD Quality", price: "€15,49" },
      ]);
      assert.strictEqual(parseQobuzPurchaseModal(html), null);
    });

    it("does not read the next offer's price when the Hi-Res price container is empty (Copilot review, PR #86)", () => {
      const html = `
<div><input type="radio" id="offer-item-100" name="eqho-purchase-modal-offer">
<label for="offer-item-100"><span id="offer-item-100-label" title="Hi-Res 48 kHz">Hi-Res 48 kHz</span>
<div id="offer-item-100-price" class="flex flex-wrap"></div></label></div>
<div><input type="radio" id="offer-item-101" name="eqho-purchase-modal-offer">
<label for="offer-item-101"><span id="offer-item-101-label" title="CD Quality">CD Quality</span>
<div id="offer-item-101-price" class="flex flex-wrap"><span class="flex gap-8 items-center"><span class="typo-main-heading-xs font-bold text-primary">€15,49</span></span></div></label></div>`;
      assert.strictEqual(parseQobuzPurchaseModal(html), null);
    });

    it("parses displayed prices with comma decimals and currency symbols", () => {
      assert.deepStrictEqual(parseDisplayedPrice("€17,79"), { price: 17.79, currency: "EUR" });
      assert.deepStrictEqual(parseDisplayedPrice("€8,69"), { price: 8.69, currency: "EUR" });
      assert.deepStrictEqual(parseDisplayedPrice("17.79"), { price: 17.79, currency: null });
      assert.strictEqual(parseDisplayedPrice("no price"), null);
    });

    it("handles thousands separators and suffix symbols, rejects ambiguous input (Copilot review, PR #86)", () => {
      assert.deepStrictEqual(parseDisplayedPrice("€1.234,56"), { price: 1234.56, currency: "EUR" });
      assert.deepStrictEqual(parseDisplayedPrice("€1,234.56"), { price: 1234.56, currency: "EUR" });
      assert.deepStrictEqual(parseDisplayedPrice("17,79 €"), { price: 17.79, currency: "EUR" });
      // A bare $ is ambiguous (USD/CAD/AUD) — price kept, currency null.
      assert.deepStrictEqual(parseDisplayedPrice("$10.00"), { price: 10, currency: null });
      // A single separator with exactly three trailing digits is ambiguous.
      assert.strictEqual(parseDisplayedPrice("1,234"), null);
      assert.strictEqual(parseDisplayedPrice("1.234"), null);
      // Negative displayed prices are rejected.
      assert.strictEqual(parseDisplayedPrice("-€5"), null);
      assert.strictEqual(parseDisplayedPrice("€5-"), null);
    });

    it("rejects malformed separators instead of storing a guessed price (Copilot review, PR #86)", () => {
      // Separator-only text must not become a zero price.
      assert.strictEqual(parseDisplayedPrice("€..."), null);
      assert.strictEqual(parseDisplayedPrice("€"), null);
      // Mixed styles with misgrouped thousands must not become a wrong amount.
      assert.strictEqual(parseDisplayedPrice("€17,79.00"), null);
      assert.strictEqual(parseDisplayedPrice("1,234,56"), null);
      assert.strictEqual(parseDisplayedPrice("17,"), null);
      // Well-formed grouping in both styles still parses.
      assert.deepStrictEqual(parseDisplayedPrice("€1.234.567,89"), { price: 1234567.89, currency: "EUR" });
      assert.deepStrictEqual(parseDisplayedPrice("€1,234,567.89"), { price: 1234567.89, currency: "EUR" });
    });
  });

  describe("price-fetch transport and cache guards (PR #86)", () => {
    function clearCache() {
      for (const key of [...searchTestInternals.responseCache.keys()]) {
        searchTestInternals.dropCacheEntry(key);
      }
    }

    async function withStubbedFetch(handler, run) {
      const originalFetch = globalThis.fetch;
      clearCache();
      globalThis.fetch = async (url, options) => handler(String(url), options || {});
      try {
        return await run();
      } finally {
        globalThis.fetch = originalFetch;
        clearCache();
      }
    }

    function withCleanCache(run) {
      clearCache();
      try {
        run();
      } finally {
        clearCache();
      }
    }

    it("cancels failed HTTP/2 streams and ignores data after settlement", async () => {
      const originalConnect = http2.connect;
      let request;
      const closeCodes = [];
      http2.connect = () => {
        const session = new EventEmitter();
        session.close = () => {};
        session.request = () => {
          request = new EventEmitter();
          request.close = (code) => closeCodes.push(code);
          request.resume = () => {
            throw new Error("failed streams must be canceled, not resumed");
          };
          request.end = () => {
            process.nextTick(() => {
              request.emit("response", { ":status": 503, "content-type": "text/html" });
            });
          };
          return request;
        };
        return session;
      };
      try {
        const result = await searchTestInternals.requestJsonH2Once(
          "https://example.test/h2-failure",
          { method: "GET", headers: {} },
        );
        assert.strictEqual(result.ok, false);
        assert.deepStrictEqual(closeCodes, [http2.constants.NGHTTP2_CANCEL]);
        assert.doesNotThrow(() => request.emit("data", {
          toString() {
            throw new Error("late data was accumulated");
          },
        }));
        assert.doesNotThrow(() => request.emit("end"));
      } finally {
        http2.connect = originalConnect;
      }
    });

    it("rejects redirects for optional price fetches", async () => {
      let calls = 0;
      let redirect;
      await withStubbedFetch((url, options) => {
        calls += 1;
        redirect = options.redirect;
        return { ok: false, status: 302, headers: { get: () => null }, text: async () => "" };
      }, async () => {
        const result = await searchTestInternals.attachBandcampPrice({
          store: "Bandcamp",
          title: "Redirect Album",
          artist: "Redirect Band",
          url: "https://redirectband.bandcamp.com/album/redirect-album",
        }, { deadlineMs: 100 });
        assert.strictEqual(result.url, "https://redirectband.bandcamp.com/album/redirect-album");
        assert.strictEqual(result.price, undefined);
      });
      assert.strictEqual(calls, 1);
      assert.strictEqual(redirect, "manual");
    });

    it("rejects an oversized Content-Length before reading the body and aborts the attempt", async () => {
      let textCalled = false;
      let signal;
      await withStubbedFetch((url, options) => {
        signal = options.signal;
        return {
          ok: true,
          status: 200,
          headers: {
            get: (name) => String(name).toLowerCase() === "content-length"
              ? String(searchTestInternals.MAX_PAGE_CHARS + 1)
              : null,
          },
          text: async () => {
            textCalled = true;
            return "";
          },
        };
      }, async () => {
        const result = await searchTestInternals.requestText("https://example.test/content-length");
        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.error.message, "page too large");
      });
      assert.strictEqual(textCalled, false);
      assert.strictEqual(signal.aborted, true);
    });

    it("cancels a streamed response as soon as the character cap is exceeded", async () => {
      const encoder = new TextEncoder();
      const chunks = [
        encoder.encode("x".repeat(searchTestInternals.MAX_PAGE_CHARS)),
        encoder.encode("x"),
      ];
      let reads = 0;
      let cancelled = false;
      await withStubbedFetch(() => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              reads += 1;
              return reads <= chunks.length
                ? { done: false, value: chunks[reads - 1] }
                : { done: true };
            },
            cancel: async () => {
              cancelled = true;
            },
          }),
        },
        text: async () => {
          throw new Error("the streaming body must be used");
        },
      }), async () => {
        const result = await searchTestInternals.requestText("https://example.test/stream-cap");
        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.error.message, "page too large");
      });
      assert.strictEqual(reads, 2);
      assert.strictEqual(cancelled, true);
    });

    it("retries after a response-body read error", async () => {
      let attempts = 0;
      await withStubbedFetch(() => {
        attempts += 1;
        if (attempts === 1) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            body: {
              getReader: () => ({
                read: async () => {
                  throw new Error("read failed");
                },
                cancel: async () => {},
              }),
            },
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => "recovered",
        };
      }, async () => {
        const result = await searchTestInternals.requestText("https://example.test/read-retry");
        assert.strictEqual(result.ok, true);
        assert.strictEqual(result.text, "recovered");
      });
      assert.strictEqual(attempts, 2);
    });

    it("rejects an oversized shim response that has no stream", async () => {
      await withStubbedFetch(() => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "x".repeat(searchTestInternals.MAX_PAGE_CHARS + 1),
      }), async () => {
        const result = await searchTestInternals.requestText("https://example.test/shim-cap");
        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.error.message, "page too large");
      });
    });

    it("returns a Qobuz link without a price when the enrichment deadline expires", async () => {
      const started = Date.now();
      let calls = 0;
      await withStubbedFetch((url, options) => {
        calls += 1;
        return new Promise((resolve, reject) => {
          const signal = options.signal;
          const abort = () => reject(new Error("aborted"));
          if (signal.aborted) {
            abort();
            return;
          }
          signal.addEventListener("abort", abort, { once: true });
        });
      }, async () => {
        const result = await searchTestInternals.attachQobuzPrice({
          store: "Qobuz",
          title: "Deadline Album",
          artist: "Deadline Band",
          url: "https://www.qobuz.com/fi-en/album/deadline-album/123",
          _bit: 24,
          _sr: 96,
        }, { deadlineMs: 20 });
        assert.strictEqual(result.url, "https://www.qobuz.com/fi-en/album/deadline-album/123");
        assert.strictEqual(result.price, undefined);
      });
      assert.strictEqual(calls, 1);
      assert.ok(Date.now() - started < 1000, "the deadline must abort the pending fetch");
    });

    it("returns a Bandcamp link without a price when the enrichment deadline expires", async () => {
      const started = Date.now();
      let calls = 0;
      await withStubbedFetch((url, options) => {
        calls += 1;
        return new Promise((resolve, reject) => {
          const signal = options.signal;
          const abort = () => reject(new Error("aborted"));
          if (signal.aborted) {
            abort();
            return;
          }
          signal.addEventListener("abort", abort, { once: true });
        });
      }, async () => {
        const result = await searchTestInternals.attachBandcampPrice({
          store: "Bandcamp",
          title: "Deadline Album",
          artist: "Deadline Band",
          url: "https://deadlineband.bandcamp.com/album/deadline-album",
        }, { deadlineMs: 20 });
        assert.strictEqual(result.url, "https://deadlineband.bandcamp.com/album/deadline-album");
        assert.strictEqual(result.price, undefined);
      });
      assert.strictEqual(calls, 1);
      assert.ok(Date.now() - started < 1000, "the deadline must abort the pending fetch");
    });

    it("subtracts a replaced cache entry before counting its replacement", () => {
      withCleanCache(() => {
        searchTestInternals.setCached("text same-key", "x".repeat(100));
        searchTestInternals.setCached("text same-key", "y".repeat(150));
        assert.strictEqual(searchTestInternals.responseCache.size, 1);
        assert.strictEqual(searchTestInternals.getTextCacheBytes(), 150);
        assert.strictEqual(searchTestInternals.getCached("text same-key"), "y".repeat(150));
      });
    });

    it("evicts oldest entries at the entry cap", () => {
      withCleanCache(() => {
        for (let i = 0; i < searchTestInternals.MAX_CACHE_ENTRIES + 10; i += 1) {
          searchTestInternals.setCached(`json ${i}`, { i });
        }
        assert.strictEqual(searchTestInternals.responseCache.size, searchTestInternals.MAX_CACHE_ENTRIES);
        assert.strictEqual(searchTestInternals.getCached("json 0"), null);
        assert.deepStrictEqual(
          searchTestInternals.getCached(`json ${searchTestInternals.MAX_CACHE_ENTRIES + 9}`),
          { i: searchTestInternals.MAX_CACHE_ENTRIES + 9 },
        );
      });
    });

    it("evicts oldest text pages at the shared byte budget", () => {
      withCleanCache(() => {
        const page = "x".repeat(1024 * 1024);
        for (let i = 0; i < 9; i += 1) {
          searchTestInternals.setCached(`text page ${i}`, page);
        }
        assert.strictEqual(searchTestInternals.responseCache.size, 8);
        assert.strictEqual(searchTestInternals.getTextCacheBytes(), searchTestInternals.MAX_TEXT_CACHE_BYTES);
        assert.strictEqual(searchTestInternals.getCached("text page 0"), null);
        assert.strictEqual(searchTestInternals.getCached("text page 8"), page);
      });
    });

    it("never caches a single page larger than the whole text budget", () => {
      withCleanCache(() => {
        searchTestInternals.setCached("text huge", "x".repeat(searchTestInternals.MAX_TEXT_CACHE_BYTES + 1));
        assert.strictEqual(searchTestInternals.responseCache.size, 0);
        assert.strictEqual(searchTestInternals.getTextCacheBytes(), 0);
      });
    });
  });

  describe("search wiring with a stubbed fetch", () => {
    // Shared modal markup builder for the wiring tests below (same measured
    // structure as in the parseQobuzPurchaseModal describe above).
    const modalHtml = (offers) =>
      offers
        .map(
          (o, i) => `
<div class="relative inline-block isolate group " data-offer-value="${1000 + i}">
<input type="radio" id="offer-item-${100 + i}" name="eqho-purchase-modal-offer" value="${1000 + i}" class="sr-only peer">
<label for="offer-item-${100 + i}">
<span id="offer-item-${100 + i}-label" class="typo-main-heading-xs font-bold text-primary" title="${o.label}">
${o.label}
</span>
<div id="offer-item-${100 + i}-price" class="flex flex-wrap">
<span class="flex gap-8 items-center">
<span class="typo-main-heading-xs font-bold text-primary">
${o.price}
</span>
</span>
</div>
</label>
</div>`,
        )
        .join("\n");
    const jsonResponse = (data) => ({
      ok: true,
      status: 200,
      json: async () => data,
      text: async () => JSON.stringify(data),
    });
    const textResponse = (text) => ({
      ok: true,
      status: 200,
      text: async () => text,
      json: async () => JSON.parse(text),
    });

    function stubFetch(handler) {
      const originalFetch = globalThis.fetch;
      const originalConnect = http2.connect;
      globalThis.fetch = async (url, options) => handler(String(url), options || {});
      // Bandcamp API calls go over HTTP/2 first (issue #87); stub that transport too
      // so the autocomplete/mobile-API calls reach the same handler. Those URLs are
      // always JSON, so the fake session always answers with a JSON content-type.
      http2.connect = (origin) => {
        const session = new EventEmitter();
        session.close = () => {};
        session.request = (headers) => {
          const req = new EventEmitter();
          const url = `${origin}${headers[":path"]}`;
          req.resume = () => {};
          req.close = () => {};
          req.end = () => {
            process.nextTick(async () => {
              try {
                const resp = await handler(url, headers);
                if (!resp.ok) {
                  req.emit("response", { ":status": resp.status, "content-type": "text/html" });
                  req.emit("end");
                  return;
                }
                const text = await resp.text();
                req.emit("response", { ":status": 200, "content-type": "application/json" });
                req.emit("data", text);
                req.emit("end");
              } catch (error) {
                req.emit("error", error);
              }
            });
          };
          return req;
        };
        return session;
      };
      return () => {
        globalThis.fetch = originalFetch;
        http2.connect = originalConnect;
      };
    }

    it("searchBandcamp attaches the price read from the album page", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("autocomplete_elastic")) {
          return jsonResponse({
            auto: {
              results: [
                { type: "a", name: "Price Album", band_name: "Price Band", item_url_path: "https://priceband.bandcamp.com/album/price-album" },
              ],
            },
          });
        }
        return textResponse(tralbumHtml({ current: { type: "album", is_set_price: true, set_price: 7.5, currency: "EUR" } }));
      });
      try {
        const results = await searchBandcamp("Price Band", "Price Album");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, 7.5);
        assert.strictEqual(results[0].currency, "EUR");
      } finally {
        restore();
      }
    });

    it("searchBandcamp leaves the link without a price when the page has none", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("autocomplete_elastic")) {
          return jsonResponse({
            auto: {
              results: [
                { type: "a", name: "No Price Album", band_name: "Price Band", item_url_path: "https://priceband.bandcamp.com/album/no-price-album" },
              ],
            },
          });
        }
        return textResponse("<html><body>client challenge</body></html>");
      });
      try {
        const results = await searchBandcamp("Price Band", "No Price Album");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, undefined);
      } finally {
        restore();
      }
    });

    it("searchBandcamp falls back to the mobile tralbum API when the page is a bot challenge", async () => {
      const seen = [];
      const restore = stubFetch((url) => {
        seen.push(url);
        if (url.includes("autocomplete_elastic")) {
          return jsonResponse({
            auto: {
              results: [
                { type: "a", name: "Api Album", band_name: "Price Band", item_url_path: "https://priceband.bandcamp.com/album/api-album", id: 555, band_id: 777 },
              ],
            },
          });
        }
        if (url.includes("api/mobile/")) {
          return jsonResponse({ current: { type: "album", is_set_price: true, set_price: 6.5, currency: "EUR" } });
        }
        return textResponse("<html><body>client challenge</body></html>");
      });
      try {
        const results = await searchBandcamp("Price Band", "Api Album");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, 6.5);
        assert.strictEqual(results[0].currency, "EUR");
        assert.strictEqual(results[0]._albumId, undefined, "helper id fields must be stripped from results");
        assert.ok(
          seen.some((u) => u.includes("api/mobile/24/tralbum_details") && u.includes("album_id=555") && u.includes("band_id=777") && u.includes("tralbum_id=555") && u.includes("tralbum_type=a")),
          "the mobile API must be called with the autocomplete item's ids (both id spellings until verified live)",
        );
      } finally {
        restore();
      }
    });

    it("searchBandcamp tries the mobile fallback when the page price lacks currency", async () => {
      const seen = [];
      const restore = stubFetch((url) => {
        seen.push(url);
        if (url.includes("autocomplete_elastic")) {
          return jsonResponse({
            auto: {
              results: [
                {
                  type: "a",
                  name: "Currency Fallback Album",
                  band_name: "Currency Fallback Band",
                  item_url_path: "https://priceband.bandcamp.com/album/currency-fallback",
                  id: 557,
                  band_id: 779,
                },
              ],
            },
          });
        }
        if (url.includes("api/mobile/")) {
          return jsonResponse({ current: { type: "album", is_set_price: true, set_price: 7.5, currency: "EUR" } });
        }
        return textResponse(tralbumHtml({ current: { type: "album", is_set_price: true, set_price: 7.5 } }));
      });
      try {
        const results = await searchBandcamp("Currency Fallback Band", "Currency Fallback Album");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, 7.5);
        assert.strictEqual(results[0].currency, "EUR");
        assert.ok(seen.some((u) => u.includes("api/mobile/24/tralbum_details")), "the incomplete page price must not skip the mobile fallback");
      } finally {
        restore();
      }
    });

    it("searchBandcamp uses the fixed mobile API for custom-domain links without fetching the custom host", async () => {
      const seen = [];
      const restore = stubFetch((url) => {
        seen.push(url);
        if (url.includes("autocomplete_elastic")) {
          return jsonResponse({
            auto: {
              results: [
                {
                  type: "a",
                  name: "Custom Album",
                  band_name: "Custom Band",
                  item_url_root: "https://music.example.test",
                  item_url_path: "/album/custom-album",
                  id: 556,
                  band_id: 778,
                },
              ],
            },
          });
        }
        if (url.includes("api/mobile/")) {
          return jsonResponse({ current: { type: "album", is_set_price: false, minimum_price: 6.5, currency: "EUR" } });
        }
        throw new Error(`unexpected request: ${url}`);
      });
      try {
        const results = await searchBandcamp("Custom Band", "Custom Album");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].url, "https://music.example.test/album/custom-album");
        assert.strictEqual(results[0].price, 6.5);
        assert.strictEqual(results[0].priceMinimum, true);
        assert.ok(seen.some((u) => u.includes("api/mobile/24/tralbum_details")));
        assert.ok(!seen.some((u) => u.includes("music.example.test")), "the custom host must never be fetched");
      } finally {
        restore();
      }
    });

    it("searchQobuz attaches the hi-res price from the search item and keeps the country-scoped URL", async () => {
      const seen = [];
      const restore = stubFetch((url) => {
        seen.push(url);
        return jsonResponse({
          albums: {
            items: [
              {
                title: "Price Album",
                artist: { name: "Price Band" },
                url: "/fi-en/album/price-album/123456",
                purchasable: true,
                price: 13.99,
                currency: "EUR",
                display_price: "13,99 €",
                hires: true,
                hires_price: 17.99,
                maximum_bit_depth: 24,
                maximum_sampling_rate: 96,
              },
            ],
          },
        });
      });
      try {
        const results = await searchQobuz("Price Band", "Price Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, 17.99);
        assert.strictEqual(results[0].quality, "24-bit/96 kHz");
        assert.strictEqual(results[0].currency, "EUR");
        assert.ok(results[0].url.includes("/fi-en/"));
        assert.ok(seen.every((u) => u.includes("country=FI")), "every Qobuz call must carry the configured country");
      } finally {
        restore();
      }
    });

    it("searchQobuz reads the list price from the localized purchase modal when the item has none", async () => {
      const seen = [];
      const restore = stubFetch((url) => {
        seen.push(url);
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Page Album",
                  artist: { name: "Price Band" },
                  url: "/album/page-album/123456",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 96,
                },
              ],
            },
          });
        }
        if (url.includes("/v4/ajax/purchase-modal/")) {
          return textResponse(modalHtml([{ label: "Hi-Res 96 kHz", price: "€20,49" }]));
        }
        return textResponse("<html><body>no verified list price</body></html>");
      });
      try {
        const results = await searchQobuz("Price Band", "Page Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, 20.49);
        assert.strictEqual(results[0].currency, "EUR");
        assert.strictEqual(results[0].quality, "Hi-Res 96 kHz");
        assert.ok(results[0].url.includes("/fi-en/album/page-album/123456"), "the stored URL must be localized");
        assert.ok(seen.some((u) => u.includes("country=FI")), "the search call must carry the configured country");
        assert.ok(
          seen.some((u) => u.includes("/fi-en/v4/ajax/purchase-modal/album/123456")),
          "the list price must be read from the country-localized modal URL",
        );
      } finally {
        restore();
      }
    });

    it("searchQobuz labels a CD-only modal price with the CD tier, not the search item's Hi-Res maximum", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Cd Modal Album",
                  artist: { name: "Cd Modal Band" },
                  url: "/fi-en/album/cd-modal-album/124456",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 96,
                },
              ],
            },
          });
        }
        if (url.includes("/v4/ajax/purchase-modal/")) {
          return textResponse(modalHtml([{ label: "CD Quality", price: "€15,49" }]));
        }
        return textResponse("<html><body>no verified list price</body></html>");
      });
      try {
        const results = await searchQobuz("Cd Modal Band", "Cd Modal Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, 15.49);
        assert.strictEqual(results[0].quality, "CD Quality");
      } finally {
        restore();
      }
    });

    it("searchQobuz prefers the Hi-Res edition (link and price) when several purchasable editions match", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Edition Album",
                  artist: { name: "Price Band" },
                  url: "/fi-en/album/edition-album/111",
                  purchasable: true,
                  hires: false,
                  maximum_bit_depth: 16,
                  maximum_sampling_rate: 44.1,
                },
                {
                  title: "Edition Album (2017 Remaster)",
                  artist: { name: "Price Band" },
                  url: "/fi-en/album/edition-album-2017-remaster/222",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 192,
                },
              ],
            },
          });
        }
        if (url.includes("/v4/ajax/purchase-modal/")) {
          return textResponse(modalHtml([{ label: "Hi-Res 192 kHz", price: "€24,99" }]));
        }
        return textResponse("<html><body>no verified list price</body></html>");
      });
      try {
        const results = await searchQobuz("Price Band", "Edition Album (2017 Remaster)", "FI");
        assert.strictEqual(results.length, 1);
        assert.ok(results[0].url.includes("222"), "the Hi-Res edition's link should win");
        assert.strictEqual(results[0].price, 24.99, "the price must be the Hi-Res one");
        assert.strictEqual(results[0].quality, "Hi-Res 192 kHz");
      } finally {
        restore();
      }
    });

    it("searchQobuz does not let a Hi-Res entry by a different artist beat the best match", async () => {
      // Unique artist/title pair: the module-level response cache persists
      // across tests in this file, so reusing another test's query would
      // return its cached search response.
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Tribute Clash Album",
                  artist: { name: "Price Band" },
                  url: "/fi-en/album/tribute-clash/111",
                  purchasable: true,
                  hires: false,
                  maximum_bit_depth: 16,
                  maximum_sampling_rate: 44.1,
                },
                {
                  title: "Tribute Clash Album",
                  artist: { name: "Price Band Tribute" },
                  url: "/fi-en/album/tribute-clash-tribute/222",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 96,
                },
              ],
            },
          });
        }
        return textResponse(
          '<script type="application/ld+json">{"@type":"Product","offers":{"priceCurrency":"EUR","price":20.49}}</script>',
        );
      });
      try {
        const results = await searchQobuz("Price Band", "Tribute Clash Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.ok(results[0].url.includes("111"), "the best-matching artist's release should win over a hires tribute entry");
      } finally {
        restore();
      }
    });

    it("searchQobuz prefers the purchase modal list price over the JSON-LD subscriber price", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Modal Album",
                  artist: { name: "Modal Band" },
                  url: "/fi-en/album/modal-album/999",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 48,
                },
              ],
            },
          });
        }
        if (url.includes("/v4/ajax/purchase-modal/")) {
          return textResponse(
            modalHtml([
              { label: "Hi-Res 48 kHz", price: "€17,79" },
              { label: "CD Quality", price: "€15,49" },
            ]),
          );
        }
        // The album page JSON-LD carries the Sublime subscriber price.
        return textResponse(
          '<script type="application/ld+json">{"@type":"Product","offers":{"priceCurrency":"EUR","price":11.89,"availability":"https://schema.org/OnlineOnly"}}</script>',
        );
      });
      try {
        const results = await searchQobuz("Modal Band", "Modal Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, 17.79, "the modal list price must win over the JSON-LD subscriber price");
        assert.strictEqual(results[0].currency, "EUR");
      } finally {
        restore();
      }
    });

    it("searchQobuz keeps the link without a price when the purchase modal fails", async () => {
      const seen = [];
      const restore = stubFetch((url) => {
        seen.push(url);
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Fallback Album",
                  artist: { name: "Fallback Band" },
                  url: "/fi-en/album/fallback-album/888",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 96,
                },
              ],
            },
          });
        }
        if (url.includes("/v4/ajax/purchase-modal/")) {
          return { ok: false, status: 403, text: async () => "forbidden" };
        }
        return textResponse(
          '<script type="application/ld+json">{"@type":"Product","offers":{"priceCurrency":"EUR","price":11.89,"availability":"https://schema.org/OnlineOnly"}}</script>',
        );
      });
      try {
        const results = await searchQobuz("Fallback Band", "Fallback Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, undefined, "the subscriber JSON-LD amount must not become a list-price fallback");
        assert.ok(
          !seen.some((u) => u.includes("/fi-en/album/fallback-album/888")),
          "the page amount must not be fetched as a fallback",
        );
      } finally {
        restore();
      }
    });

    it("searchQobuz verifies a missing modal currency from the page without taking its amount", async () => {
      const seen = [];
      const restore = stubFetch((url) => {
        seen.push(url);
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Currency Album",
                  artist: { name: "Currency Band" },
                  url: "/fi-en/album/currency-album/654",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 48,
                },
              ],
            },
          });
        }
        if (url.includes("/v4/ajax/purchase-modal/")) {
          return textResponse(modalHtml([{ label: "Hi-Res 48 kHz", price: "$17.79" }]));
        }
        return textResponse(
          '<script type="application/ld+json">{"@type":"Product","offers":{"priceCurrency":"USD","price":11.89,"availability":"https://schema.org/OnlineOnly"}}</script>',
        );
      });
      try {
        const results = await searchQobuz("Currency Band", "Currency Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, 17.79, "the amount must remain the modal list price");
        assert.strictEqual(results[0].currency, "USD");
        assert.strictEqual(results[0].quality, "Hi-Res 48 kHz");
        assert.ok(seen.some((u) => u.includes("/fi-en/album/currency-album/654")), "the page is fetched only to verify currency");
      } finally {
        restore();
      }
    });

    it("searchQobuz omits a modal amount when no unambiguous currency can be verified", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "No Currency Album",
                  artist: { name: "No Currency Band" },
                  url: "/fi-en/album/no-currency-album/655",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 48,
                },
              ],
            },
          });
        }
        if (url.includes("/v4/ajax/purchase-modal/")) {
          return textResponse(modalHtml([{ label: "Hi-Res 48 kHz", price: "$17.79" }]));
        }
        return textResponse(
          '<script type="application/ld+json">{"@type":"Product","offers":[{"priceCurrency":"USD","price":10},{"priceCurrency":"EUR","price":11.89}]}</script>',
        );
      });
      try {
        const results = await searchQobuz("No Currency Band", "No Currency Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, undefined, "a bare amount must not be displayed");
        assert.strictEqual(results[0].currency, undefined);
      } finally {
        restore();
      }
    });

    it("searchQobuz does not let a Hi-Res live recording replace the studio edition (Copilot review, PR #86)", async () => {
      // Unique artist/title pair: the module-level response cache persists
      // across tests in this file, so reusing another test's query would
      // return its cached search response.
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Studio Album",
                  artist: { name: "Identity Band" },
                  url: "/fi-en/album/studio-album/111",
                  purchasable: true,
                  hires: false,
                  maximum_bit_depth: 16,
                  maximum_sampling_rate: 44.1,
                },
                {
                  title: "Studio Album (Live at Wembley)",
                  artist: { name: "Identity Band" },
                  url: "/fi-en/album/studio-album-live/222",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 96,
                },
              ],
            },
          });
        }
        return textResponse("<html><body>no price data</body></html>");
      });
      try {
        // Both titles simplify to the query, so the old titleScore tie let the
        // Hi-Res live recording win; release identity must exclude it.
        const results = await searchQobuz("Identity Band", "Studio Album (Deluxe)", "FI");
        assert.strictEqual(results.length, 1);
        assert.ok(results[0].url.includes("111"), "the studio edition must win over a Hi-Res live recording");
      } finally {
        restore();
      }
    });

    it("searchQobuz does not treat a Hi-Res Live Version as the same release (Copilot review, PR #86)", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Qualifier Album",
                  artist: { name: "Qualifier Band" },
                  url: "/fi-en/album/qualifier-album/111",
                  purchasable: true,
                  hires: false,
                  maximum_bit_depth: 16,
                  maximum_sampling_rate: 44.1,
                },
                {
                  title: "Qualifier Album (Live Version)",
                  artist: { name: "Qualifier Band" },
                  url: "/fi-en/album/qualifier-album-live/222",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 96,
                },
              ],
            },
          });
        }
        return textResponse("<html><body>no price data</body></html>");
      });
      try {
        const results = await searchQobuz("Qualifier Band", "Qualifier Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.ok(results[0].url.includes("111"), "the live recording must remain a different release");
      } finally {
        restore();
      }
    });

    it("searchQobuz does not treat a Hi-Res remix as the same release (Copilot review, PR #86)", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Remix Album",
                  artist: { name: "Remix Band" },
                  url: "/fi-en/album/remix-album/111",
                  purchasable: true,
                  hires: false,
                  maximum_bit_depth: 16,
                  maximum_sampling_rate: 44.1,
                },
                {
                  title: "Remix Album (2020 Remix Edition)",
                  artist: { name: "Remix Band" },
                  url: "/fi-en/album/remix-album-remix/222",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 96,
                },
              ],
            },
          });
        }
        return textResponse("<html><body>no price data</body></html>");
      });
      try {
        const results = await searchQobuz("Remix Band", "Remix Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.ok(results[0].url.includes("111"), "the remix must remain a different release");
      } finally {
        restore();
      }
    });

    it("searchQobuz does not treat a Hi-Res re-recording as the same release (Copilot review, PR #86)", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Fearless",
                  artist: { name: "Taylor Swift" },
                  url: "/fi-en/album/fearless/111",
                  purchasable: true,
                  hires: false,
                  maximum_bit_depth: 16,
                  maximum_sampling_rate: 44.1,
                },
                {
                  title: "Fearless (Taylor's Version)",
                  artist: { name: "Taylor Swift" },
                  url: "/fi-en/album/fearless-taylors-version/222",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 96,
                },
              ],
            },
          });
        }
        return textResponse("<html><body>no price data</body></html>");
      });
      try {
        const results = await searchQobuz("Taylor Swift", "Fearless", "FI");
        assert.strictEqual(results.length, 1);
        assert.ok(results[0].url.includes("111"), "the re-recording must remain a different release");
      } finally {
        restore();
      }
    });

    it("searchQobuz still prefers a Hi-Res remaster of the same release on a plain query (Copilot review, PR #86)", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "Plain Album",
                  artist: { name: "Remaster Band" },
                  url: "/fi-en/album/plain-album/111",
                  purchasable: true,
                  hires: false,
                  maximum_bit_depth: 16,
                  maximum_sampling_rate: 44.1,
                },
                {
                  title: "Plain Album (2017 Remaster)",
                  artist: { name: "Remaster Band" },
                  url: "/fi-en/album/plain-album-remaster/222",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 192,
                },
              ],
            },
          });
        }
        return textResponse("<html><body>no price data</body></html>");
      });
      try {
        const results = await searchQobuz("Remaster Band", "Plain Album", "FI");
        assert.strictEqual(results.length, 1);
        assert.ok(results[0].url.includes("222"), "a Hi-Res remaster of the same release remains eligible");
      } finally {
        restore();
      }
    });

    it("searchQobuz tie-breaks equal-quality Hi-Res editions by match ranking in either API order", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          const reverse = url.includes("Reverse");
          const artist = reverse ? "Tie Reverse Band" : "Tie Band";
          const exact = {
            title: "Tie Album",
            artist: { name: artist },
            url: "/fi-en/album/tie-album/111",
            purchasable: true,
            hires: true,
            maximum_bit_depth: 24,
            maximum_sampling_rate: 96,
          };
          const deluxe = {
            title: "Tie Album (Deluxe Edition)",
            artist: { name: artist },
            url: "/fi-en/album/tie-album-deluxe/222",
            purchasable: true,
            hires: true,
            maximum_bit_depth: 24,
            maximum_sampling_rate: 96,
          };
          return jsonResponse({ albums: { items: reverse ? [exact, deluxe] : [deluxe, exact] } });
        }
        return textResponse("<html><body>no price data</body></html>");
      });
      try {
        const deluxeFirst = await searchQobuz("Tie Band", "Tie Album", "FI");
        const exactFirst = await searchQobuz("Tie Reverse Band", "Tie Album", "FI");
        assert.strictEqual(deluxeFirst.length, 1);
        assert.strictEqual(exactFirst.length, 1);
        assert.ok(deluxeFirst[0].url.includes("/111"), "match ranking must win when Deluxe is first in the API");
        assert.ok(exactFirst[0].url.includes("/111"), "the same exact match must win when it is first in the API");
      } finally {
        restore();
      }
    });

    it("searchQobuz omits the page-fetched price for countries without a storefront locale (Copilot review, PR #86)", async () => {
      const restore = stubFetch((url) => {
        if (url.includes("api.json")) {
          return jsonResponse({
            albums: {
              items: [
                {
                  title: "NZ Album",
                  artist: { name: "NZ Band" },
                  url: "/fi-en/album/nz-album/777",
                  purchasable: true,
                  hires: true,
                  maximum_bit_depth: 24,
                  maximum_sampling_rate: 96,
                },
              ],
            },
          });
        }
        if (url.includes("/v4/ajax/purchase-modal/")) {
          return textResponse(modalHtml([{ label: "Hi-Res 48 kHz", price: "€17,79" }]));
        }
        return textResponse(
          '<script type="application/ld+json">{"@type":"Product","offers":{"priceCurrency":"EUR","price":20.49}}</script>',
        );
      });
      try {
        const results = await searchQobuz("NZ Band", "NZ Album", "NZ");
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].price, undefined, "no wrong-locale storefront price for unsupported countries");
        assert.strictEqual(results[0]._priceLocaleUnsupported, undefined, "helper fields must be stripped from results");
      } finally {
        restore();
      }
    });
  });
});
