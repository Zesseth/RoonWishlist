"use strict";

const assert = require("node:assert");
const { describe, it, beforeEach, afterEach } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tagSync = require("../src/roon_tag_sync");
const reconciliation = require("../src/roon_reconciliation");

/**
 * A minimal stand-in for node-roon-api-browse. `levels` maps an item_key (or the
 * literal "root") to the items that level should return, so a test can describe the
 * Library -> Tags -> <tag> -> Albums path without a Roon core.
 */
function fakeBrowse(levels) {
  let currentLevel = null;

  return {
    browse(opts, cb) {
      currentLevel = opts.item_key || "root";
      const items = levels[currentLevel];
      if (!items) return cb(null, { action: "message", message: "Nothing here", is_error: true });
      cb(null, { action: "list", list: { level: 0, count: items.length } });
    },
    load(opts, cb) {
      const items = levels[currentLevel] || [];
      cb(null, { items, list: { count: items.length } });
    },
  };
}

/** Browse tree containing a "Wishlist" tag holding the given albums. */
function browseWithTag(albums, tagTitle = "Wishlist") {
  return fakeBrowse({
    root: [{ item_key: "lib", title: "Library" }],
    lib: [{ item_key: "tags", title: "Tags" }],
    tags: [{ item_key: "tag", title: tagTitle }],
    tag: [{ item_key: "albums", title: "Albums" }],
    albums: albums.map((a, i) => ({
      item_key: `a${i}`,
      title: a.title,
      subtitle: a.artist,
      hint: "list",
    })),
  });
}

/** Browse tree where the Tags level exists but holds no "Wishlist" tag. */
function browseWithoutTag() {
  return fakeBrowse({
    root: [{ item_key: "lib", title: "Library" }],
    lib: [{ item_key: "tags", title: "Tags" }],
    tags: [{ item_key: "other", title: "Something else" }],
  });
}

function makeWishlist(items) {
  const state = items.map((item) => ({ ...item }));
  const key = (a) => `${(a.artist || "").toLowerCase()}||${(a.title || "").toLowerCase()}`;
  return {
    getAll: () => state.map((item) => ({ ...item })),
    upsert(album) {
      const i = state.findIndex((item) => key(item) === key(album));
      if (i === -1) {
        state.push({ ...album });
        return "added";
      }
      state[i] = { ...state[i], ...album };
      return "updated";
    },
    add(album) {
      if (state.some((item) => key(item) === key(album))) return false;
      state.push({ ...album });
      return true;
    },
    remove(album) {
      const i = state.findIndex((item) => key(item) === key(album));
      if (i === -1) return false;
      state.splice(i, 1);
      return true;
    },
    replaceAll(albums) {
      state.length = 0;
      for (const a of albums) state.push({ ...a });
      return state.length;
    },
    _state: state,
  };
}

const noLinks = async () => [];

describe("listTaggedAlbumsDetailed()", () => {
  it("reads the albums carrying the tag", async () => {
    const browse = browseWithTag([{ artist: "Opeth", title: "Blackwater Park" }]);
    const { albums, tagFound } = await tagSync.listTaggedAlbumsDetailed(browse, "Wishlist");

    assert.strictEqual(tagFound, true);
    assert.deepStrictEqual(albums, [{ artist: "Opeth", title: "Blackwater Park" }]);
  });

  it("reports a missing tag as an empty result rather than throwing", async () => {
    // Roon hides a tag once its last album is untagged, so "missing" and "empty" are
    // the same observation and both mean "no album carries this tag".
    const { albums, tagFound } = await tagSync.listTaggedAlbumsDetailed(browseWithoutTag(), "Wishlist");

    assert.strictEqual(tagFound, false);
    assert.deepStrictEqual(albums, []);
  });

  it("reads a tag that still exists but holds nothing as empty", async () => {
    // Untagging every album leaves the tag in place but with no albums under it. This
    // used to throw "the album list could not be opened" - the one case where the
    // wishlist most needs clearing was the case that failed.
    const browse = fakeBrowse({
      root: [{ item_key: "lib", title: "Library" }],
      lib: [{ item_key: "tags", title: "Tags" }],
      tags: [{ item_key: "tag", title: "Wishlist" }],
      tag: [],
    });

    const { albums, tagFound } = await tagSync.listTaggedAlbumsDetailed(browse, "Wishlist");
    assert.strictEqual(tagFound, true);
    assert.deepStrictEqual(albums, []);
  });

  it("treats an empty tag offering only Play/Shuffle actions as empty", async () => {
    // Roon still offers the tag's actions when it holds no albums.
    const browse = fakeBrowse({
      root: [{ item_key: "lib", title: "Library" }],
      lib: [{ item_key: "tags", title: "Tags" }],
      tags: [{ item_key: "tag", title: "Wishlist" }],
      tag: [
        { item_key: "p", title: "Play Tag" },
        { item_key: "s", title: "Shuffle Tag" },
      ],
    });

    const { albums, tagFound } = await tagSync.listTaggedAlbumsDetailed(browse, "Wishlist");
    assert.strictEqual(tagFound, true);
    assert.deepStrictEqual(albums, []);
  });

  it("treats a Roon 'nothing to show' message on the tag as empty", async () => {
    // Roon answers an empty tag with a message rather than an empty list.
    const browse = fakeBrowse({
      root: [{ item_key: "lib", title: "Library" }],
      lib: [{ item_key: "tags", title: "Tags" }],
      tags: [{ item_key: "tag", title: "Wishlist" }],
      // "tag" is absent from levels, so the stub replies with a message action.
    });

    const { albums, tagFound } = await tagSync.listTaggedAlbumsDetailed(browse, "Wishlist");
    assert.strictEqual(tagFound, true);
    assert.deepStrictEqual(albums, []);
  });

  it("still throws when there is no browse service at all", async () => {
    // Not being able to look must never be mistaken for an empty tag.
    await assert.rejects(() => tagSync.listTaggedAlbumsDetailed(null, "Wishlist"), /browse access/i);
  });

  it("keeps the throwing listTaggedAlbums() for callers that want the error", async () => {
    await assert.rejects(() => tagSync.listTaggedAlbums(browseWithoutTag(), "Wishlist"), /Could not find/i);
  });
});

describe("listTaggedAlbumsDetailed() - tagged tracks are not albums", () => {
  it("skips a track listed among the tag's albums", async () => {
    // Roon shows a tagged track with a "Track by <artists>" subtitle in the tag's
    // album list. It must not become a wishlist album with the subtitle as artist.
    const browse = fakeBrowse({
      root: [{ item_key: "lib", title: "Library" }],
      lib: [{ item_key: "tags", title: "Tags" }],
      tags: [{ item_key: "tag", title: "Wishlist" }],
      tag: [{ item_key: "albums", title: "Albums" }],
      albums: [
        {
          item_key: "a0",
          title: "Shaman",
          subtitle: "Track by Amorphis, Pekka Kainulainen, Esa Holopainen",
          hint: "list",
        },
        { item_key: "a1", title: "Silent Waters", subtitle: "Amorphis", hint: "list" },
      ],
    });

    const { albums, tagFound } = await tagSync.listTaggedAlbumsDetailed(browse, "Wishlist");

    assert.strictEqual(tagFound, true);
    assert.deepStrictEqual(albums, [{ artist: "Amorphis", title: "Silent Waters" }]);
  });

  it("reads a tag holding only tracks as empty rather than importing them", async () => {
    const browse = fakeBrowse({
      root: [{ item_key: "lib", title: "Library" }],
      lib: [{ item_key: "tags", title: "Tags" }],
      tags: [{ item_key: "tag", title: "Wishlist" }],
      tag: [{ item_key: "albums", title: "Albums" }],
      albums: [
        {
          item_key: "a0",
          title: "Shaman",
          subtitle: "Track by Amorphis, Pekka Kainulainen, Esa Holopainen",
          hint: "list",
        },
      ],
    });

    const { albums, tagFound } = await tagSync.listTaggedAlbumsDetailed(browse, "Wishlist");

    assert.strictEqual(tagFound, true);
    assert.deepStrictEqual(albums, []);
  });

  it("removes an already-imported track entry on the next sync", async () => {
    // A track imported by the old code keeps source "roon-tag"; once tracks are
    // skipped it is no longer in the tag's album list, so the reconciliation
    // "Roon is the master" cleanup must drop it.
    const wishlist = makeWishlist([
      { artist: "Track by Amorphis, Pekka Kainulainen, Esa Holopainen", title: "Shaman", source: "roon-tag" },
    ]);
    const browse = browseWithTag([{ artist: "Amorphis", title: "Silent Waters" }]);

    const result = await reconciliation.reconcileOnStartup({
      browseService: browse,
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.strictEqual(result.status, "completed");
    assert.deepStrictEqual(result.removedAlbums, [
      { artist: "Track by Amorphis, Pekka Kainulainen, Esa Holopainen", title: "Shaman" },
    ]);
    assert.deepStrictEqual(
      wishlist.getAll().map((a) => a.title),
      ["Silent Waters"],
    );
  });
});

describe("syncTaggedAlbums() - Roon is the master", () => {
  it("adds albums that are tagged in Roon", async () => {
    const wishlist = makeWishlist([]);
    const result = await tagSync.syncTaggedAlbums({
      browseService: browseWithTag([{ artist: "Opeth", title: "Blackwater Park" }]),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.strictEqual(result.added, 1);
    assert.strictEqual(wishlist._state.length, 1);
  });

  it("does not shop for an album you already own", async () => {
    // Buy links for an album already in the library are work done to answer a question
    // nobody asked, and it is outbound scraping on every single sync.
    const searched = [];
    const searchAll = async (artist, title) => {
      searched.push(`${artist} — ${title}`);
      return [];
    };
    const wishlist = makeWishlist([]);

    const result = await tagSync.syncTaggedAlbums({
      browseService: browseWithTag([
        { artist: "Opeth", title: "Blackwater Park" },
        { artist: "Tool", title: "Lateralus" },
      ]),
      wishlist,
      searchAll,
      tagName: "Wishlist",
      shouldFindLinks: (album) => album.title !== "Lateralus",
    });

    assert.deepStrictEqual(searched, ["Opeth — Blackwater Park"]);
    assert.strictEqual(result.skippedLinks, 1);
    // Skipping the lookup must not skip the album itself.
    assert.strictEqual(result.added, 2);
  });

  it("keeps stored buy links when the store search comes back empty", async () => {
    // Issue #87: an empty search answer (e.g. Bandcamp replying with a bot-challenge
    // page instead of JSON) must not wipe links already stored for the album. The
    // upsert simply gets no buyLinks key and preserves the existing ones.
    const storedLink = {
      store: "Bandcamp",
      title: "Tales from the Thousand Lakes",
      artist: "Amorphis",
      url: "https://relapsealumni.bandcamp.com/album/tales-from-the-thousand-lakes",
    };
    const wishlist = makeWishlist([
      { artist: "Amorphis", title: "Tales from the Thousand Lakes", source: "roon-tag", buyLinks: [storedLink] },
    ]);

    const result = await tagSync.syncTaggedAlbums({
      browseService: browseWithTag([{ artist: "Amorphis", title: "Tales from the Thousand Lakes" }]),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.strictEqual(result.withoutLinks, 1);
    assert.deepStrictEqual(wishlist.getAll()[0].buyLinks, [storedLink]);
  });

  it("replaces stored buy links when the search finds results", async () => {
    const found = {
      store: "Qobuz",
      title: "Tales from the Thousand Lakes",
      artist: "Amorphis",
      url: "https://www.qobuz.com/fi-en/album/tales-from-the-thousand-lakes/abc",
    };
    const wishlist = makeWishlist([
      {
        artist: "Amorphis",
        title: "Tales from the Thousand Lakes",
        source: "roon-tag",
        buyLinks: [{ store: "Bandcamp", title: "Old", artist: "Amorphis", url: "https://old.example/album/x" }],
      },
    ]);

    const result = await tagSync.syncTaggedAlbums({
      browseService: browseWithTag([{ artist: "Amorphis", title: "Tales from the Thousand Lakes" }]),
      wishlist,
      searchAll: async () => [found],
      tagName: "Wishlist",
    });

    assert.strictEqual(result.withLinks, 1);
    assert.deepStrictEqual(wishlist.getAll()[0].buyLinks, [found]);
  });

  it("removes an album that was untagged in Roon", async () => {
    // The bug this covers: sync was upsert-only, so untagging in Roon left the album
    // on the wishlist forever and the two silently drifted apart.
    const wishlist = makeWishlist([
      { artist: "Opeth", title: "Blackwater Park", source: "roon-tag" },
      { artist: "Tool", title: "Lateralus", source: "roon-tag" },
    ]);

    const result = await tagSync.syncTaggedAlbums({
      browseService: browseWithTag([{ artist: "Opeth", title: "Blackwater Park" }]),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.strictEqual(result.removed, 1);
    assert.deepStrictEqual(result.removedAlbums, [{ artist: "Tool", title: "Lateralus" }]);
    assert.deepStrictEqual(wishlist._state.map((a) => a.title), ["Blackwater Park"]);
  });

  it("never removes an album the user added by hand", async () => {
    // The tag has no authority over entries that were not derived from it.
    const wishlist = makeWishlist([
      { artist: "Manual", title: "Added By Hand", source: "manual" },
      { artist: "Tool", title: "Lateralus", source: "roon-tag" },
    ]);

    await tagSync.syncTaggedAlbums({
      browseService: browseWithTag([]),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.deepStrictEqual(wishlist._state.map((a) => a.title), ["Added By Hand"]);
  });

  it("clears tag-derived albums when every album was untagged", async () => {
    // Exactly the case that used to report "Could not find the Roon tag" and change
    // nothing, leaving stale albums behind.
    const wishlist = makeWishlist([
      { artist: "Opeth", title: "Blackwater Park", source: "roon-tag" },
      { artist: "Manual", title: "Added By Hand", source: "manual" },
    ]);

    const result = await tagSync.syncTaggedAlbums({
      browseService: browseWithoutTag(),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.strictEqual(result.tagFound, false);
    assert.strictEqual(result.removed, 1);
    assert.deepStrictEqual(wishlist._state.map((a) => a.title), ["Added By Hand"]);
  });

  it("refuses to touch anything when browse is unavailable", async () => {
    const wishlist = makeWishlist([{ artist: "Opeth", title: "Blackwater Park", source: "roon-tag" }]);

    await assert.rejects(() =>
      tagSync.syncTaggedAlbums({
        browseService: null,
        wishlist,
        searchAll: noLinks,
        tagName: "Wishlist",
      }),
    );
    assert.strictEqual(wishlist._state.length, 1);
  });

  it("leaves the wishlist alone when the tag already matches", async () => {
    const wishlist = makeWishlist([{ artist: "Opeth", title: "Blackwater Park", source: "roon-tag" }]);
    const result = await tagSync.syncTaggedAlbums({
      browseService: browseWithTag([{ artist: "Opeth", title: "Blackwater Park" }]),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.strictEqual(result.added, 0);
    assert.strictEqual(result.removed, 0);
    assert.strictEqual(wishlist._state.length, 1);
  });
});

describe("reconcileOnStartup() - Roon is the master", () => {
  it("removes tag-derived albums that are no longer tagged", async () => {
    const wishlist = makeWishlist([
      { artist: "Opeth", title: "Blackwater Park", source: "roon-tag" },
      { artist: "Tool", title: "Lateralus", source: "roon-tag" },
    ]);

    const result = await reconciliation.reconcileOnStartup({
      browseService: browseWithTag([{ artist: "Opeth", title: "Blackwater Park" }]),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.strictEqual(result.status, "completed");
    assert.strictEqual(result.removed, 1);
    assert.deepStrictEqual(wishlist._state.map((a) => a.title), ["Blackwater Park"]);
  });

  it("keeps manual albums when the tag is gone", async () => {
    const wishlist = makeWishlist([
      { artist: "Manual", title: "Added By Hand", source: "manual" },
      { artist: "Tool", title: "Lateralus", source: "roon-tag" },
    ]);

    const result = await reconciliation.reconcileOnStartup({
      browseService: browseWithoutTag(),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.strictEqual(result.tagFound, false);
    assert.deepStrictEqual(wishlist._state.map((a) => a.title), ["Added By Hand"]);
  });

  it("changes nothing when there is no browse service", async () => {
    const wishlist = makeWishlist([{ artist: "Tool", title: "Lateralus", source: "roon-tag" }]);
    const result = await reconciliation.reconcileOnStartup({
      browseService: null,
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.strictEqual(result.status, "skipped");
    assert.strictEqual(wishlist._state.length, 1);
  });
});

describe("probeTagWriteSupport()", () => {
  /** Browse tree whose album page offers the given action titles. */
  function browseWithAlbumActions(actionTitles, tagLevelActions = []) {
    const levels = {
      root: [{ item_key: "lib", title: "Library" }],
      lib: [{ item_key: "tags", title: "Tags" }],
      tags: [{ item_key: "tag", title: "Wishlist" }],
      tag: [{ item_key: "albums", title: "Albums" }],
      albums: [
        // Roon lists the tag's own actions alongside the albums it holds.
        ...tagLevelActions.map((title, i) => ({ item_key: `tagact${i}`, title, hint: "action" })),
        { item_key: "a0", title: "Lateralus", subtitle: "Tool", hint: "list" },
      ],
      a0: actionTitles.map((title, i) => ({ item_key: `act${i}`, title, hint: "action" })),
    };
    for (const [i, title] of tagLevelActions.entries()) {
      levels[`tagact${i}`] = [{ item_key: `tagsub${i}`, title: `${title} sub`, hint: "action" }];
    }
    return fakeBrowse(levels);
  }

  it("reports the actions Roon offers on an album", async () => {
    const result = await tagSync.probeTagWriteSupport(
      browseWithAlbumActions(["Play Album", "Add to Queue"]),
      "Wishlist",
    );
    assert.strictEqual(result.tagFound, true);
    assert.strictEqual(result.album, "Lateralus");
    assert.deepStrictEqual(result.offered.map((o) => o.title), ["Play Album", "Add to Queue"]);
  });

  it("says tag editing is unsupported when no tag action is offered", async () => {
    const result = await tagSync.probeTagWriteSupport(
      browseWithAlbumActions(["Play Album"]),
      "Wishlist",
    );
    assert.strictEqual(result.supported, false);
    assert.match(result.reason, /cannot be changed/i);
  });

  it("looks past 'Play Tag' and lands on a real album", async () => {
    // Opening "Play Tag" and finding no tag editing there would prove nothing about
    // whether albums can be untagged, so the probe must skip the tag's own actions.
    const browse = browseWithAlbumActions(["Play Album"], ["Play Tag", "Shuffle"]);
    const result = await tagSync.probeTagWriteSupport(browse, "Wishlist");
    assert.strictEqual(result.album, "Lateralus");
  });

  it("detects a tag action if Roon ever offers one", async () => {
    const result = await tagSync.probeTagWriteSupport(
      browseWithAlbumActions(["Play Album", "Tags"]),
      "Wishlist",
    );
    assert.strictEqual(result.supported, true);
    assert.strictEqual(result.matched.title, "Tags");
  });

  it("reports a missing tag instead of throwing", async () => {
    const result = await tagSync.probeTagWriteSupport(browseWithoutTag(), "Wishlist");
    assert.strictEqual(result.tagFound, false);
    assert.strictEqual(result.supported, false);
  });

  it("refuses to guess when browse is unavailable", async () => {
    await assert.rejects(() => tagSync.probeTagWriteSupport(null, "Wishlist"), /browse access/i);
  });
});

/**
 * Issue #67: the Danger Zone "Clear & rebuild from Roon tag" used to replace the
 * entire wishlist, wiping every low-quality and manual entry even though only the
 * tag-sourced part is in its scope. These tests run against the real wishlist module
 * (temp data dir) so the replacement, deduplication and source-promotion semantics
 * are the production ones.
 */
describe("rebuildTaggedAlbums() - only the tag-sourced part is in scope (#67)", () => {
  let testDir;
  let wishlist;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "roon-wishlist-rebuild-test-"));
    process.env.ROON_WISHLIST_DATA_DIR = testDir;
    delete require.cache[require.resolve("../src/wishlist")];
    wishlist = require("../src/wishlist");
  });

  afterEach(() => {
    delete process.env.ROON_WISHLIST_DATA_DIR;
    delete require.cache[require.resolve("../src/wishlist")];
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("keeps low-quality and manual entries while rebuilding the tagged ones", async () => {
    wishlist.add({ artist: "Opeth", title: "Low Quality Find", source: "low-quality" });
    wishlist.add({ artist: "Manual", title: "Added By Hand", source: "manual" });
    wishlist.add({ artist: "Tool", title: "Untagged Since", source: "roon-tag" });
    wishlist.add({ artist: "Amorphis", title: "Still Tagged", source: "roon-tag" });

    const result = await tagSync.rebuildTaggedAlbums({
      browseService: browseWithTag([
        { artist: "Amorphis", title: "Still Tagged" },
        { artist: "Opeth", title: "Freshly Tagged" },
      ]),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    const titles = wishlist.getAll().map((a) => a.title).sort();
    assert.deepStrictEqual(titles, [
      "Added By Hand",
      "Freshly Tagged",
      "Low Quality Find",
      "Still Tagged",
    ]);
    // Only the stale tag-sourced entry was cleared; the others were preserved.
    assert.strictEqual(result.cleared, 1);
    assert.strictEqual(result.preservedNonTagged, 2);
    assert.strictEqual(result.rebuilt, 2);
    // The low-quality entry must still be a low-quality entry.
    const kept = wishlist.getAll().find((a) => a.title === "Low Quality Find");
    assert.strictEqual(kept.source, "low-quality");
  });

  it("supersedes a low-quality entry with the roon-tag version when the album is tagged", async () => {
    // Roon is the master for tagged albums: an album the low-quality scan found that
    // the user has since tagged must come out of the rebuild as tag-sourced.
    wishlist.add({ artist: "Opeth", title: "Blackwater Park", source: "low-quality" });

    await tagSync.rebuildTaggedAlbums({
      browseService: browseWithTag([{ artist: "Opeth", title: "Blackwater Park" }]),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    const albums = wishlist.getAll();
    assert.strictEqual(albums.length, 1);
    assert.strictEqual(albums[0].source, "roon-tag");
  });

  it("clears every tag-sourced entry when the tag holds nothing, but keeps the others", async () => {
    wishlist.add({ artist: "Tool", title: "Untagged Since", source: "roon-tag" });
    wishlist.add({ artist: "Opeth", title: "Low Quality Find", source: "low-quality" });

    const result = await tagSync.rebuildTaggedAlbums({
      browseService: browseWithoutTag(),
      wishlist,
      searchAll: noLinks,
      tagName: "Wishlist",
    });

    assert.strictEqual(result.tagFound, false);
    assert.strictEqual(result.rebuilt, 0);
    assert.strictEqual(result.cleared, 1);
    assert.deepStrictEqual(wishlist.getAll().map((a) => a.title), ["Low Quality Find"]);
  });

  it("refuses to touch anything when browse is unavailable", async () => {
    wishlist.add({ artist: "Opeth", title: "Low Quality Find", source: "low-quality" });

    await assert.rejects(() =>
      tagSync.rebuildTaggedAlbums({
        browseService: null,
        wishlist,
        searchAll: noLinks,
        tagName: "Wishlist",
      }),
    );
    assert.strictEqual(wishlist.getAll().length, 1);
  });
});
