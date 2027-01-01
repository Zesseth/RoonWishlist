const assert = require("node:assert");
const { describe, it } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Evaluate the two pure helpers from the real frontend script without standing
// up a browser or adding a frontend framework to this dependency-free UI.
const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const start = html.indexOf("    function formatPrice(");
const end = html.indexOf("    // Stored links are validated", start);
assert.ok(start >= 0 && end > start, "frontend price helpers must remain extractable");
const context = {};
vm.runInNewContext(
  `${html.slice(start, end)}\nthis.priceUtils = { formatPrice, storePriceText };`,
  context,
);
const { formatPrice, storePriceText } = context.priceUtils;

describe("frontend store price formatting", () => {
  it("omits numeric amounts without a valid currency", () => {
    assert.strictEqual(formatPrice(7.5, null), "");
    assert.strictEqual(storePriceText({ price: 7.5 }), "");
    assert.strictEqual(storePriceText({ price: 7.5, currency: "invalid" }), "");
  });

  it("uses a store-formatted price even when no numeric amount is available", () => {
    assert.strictEqual(storePriceText({ displayPrice: "13,99 €" }), "13,99 €");
    assert.strictEqual(storePriceText({ price: 13.99, displayPrice: "13,99 €" }), "13,99 €");
  });

  it("formats a numeric amount only in a known currency", () => {
    const text = storePriceText({ price: 7.5, currency: "USD" });
    assert.ok(/7[.,]50/.test(text), text);
    assert.ok(!/^7[.,]50$/.test(text), text);
  });

  it("labels minimum prices as starting prices", () => {
    assert.strictEqual(
      storePriceText({ displayPrice: "7,00 €", priceMinimum: true }),
      "from 7,00 €",
    );
    assert.ok(storePriceText({ price: 7, currency: "EUR", priceMinimum: true }).startsWith("from "));
    assert.strictEqual(storePriceText({ displayPrice: "7,00 €", priceMinimum: false }), "7,00 €");
  });
});
