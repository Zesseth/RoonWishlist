"use strict";

const assert = require("node:assert");
const { describe, it } = require("node:test");
const {
  searchBandcamp,
  searchQobuz,
  searchAll,
  availableOnQobuz,
  buildQuery,
  rankResults,
  toBandcampUrl,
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

  it("returns null for an album URL on a foreign host — the payload is an API response and the URL gets stored/fetched", () => {
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "https://evil.example.com",
        item_url_path: "/album/something",
      }),
      null,
    );
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "https://bandcamp.com.evil.example.com",
        item_url_path: "/album/something",
      }),
      null,
    );
    assert.strictEqual(
      toBandcampUrl({
        item_url_root: "https://machinaesupremacy.bandcamp.com",
        item_url_path: "/album/machinae-supremacy",
      }),
      "https://machinaesupremacy.bandcamp.com/album/machinae-supremacy",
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
