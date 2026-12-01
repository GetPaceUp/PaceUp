import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { cardPinUrl, mapPreview } from "../src/whatsapp/map-preview.js";

const post = (start, dest = "https://maps.app.goo.gl/dest") => ["🚴 *New ride: Loop*", ...(dest !== null ? ["⭐ Destination: Lake", ...(dest ? [`🗺️ ${dest}`] : [])] : []), "Thu 3 Dec", "📍 Xavier's · 5:45 AM", ...(start ? [`🗺️ ${start}`] : []), "", "👇 *Tap the link to join.*", "https://getpaceup.com/r/abc"].join("\n");

test("the card shows the destination's pin, else the start's; never the join link", () => {
  assert.equal(cardPinUrl(post("https://maps.app.goo.gl/start")), "https://maps.app.goo.gl/dest");
  assert.equal(cardPinUrl(post("https://maps.app.goo.gl/start", "")), "https://maps.app.goo.gl/start", "destination without a pin: the start pin");
  assert.equal(cardPinUrl(post("https://maps.app.goo.gl/start", null)), "https://maps.app.goo.gl/start", "no destination: the start pin");
  assert.equal(cardPinUrl(post("https://www.google.com/maps/place/X", null)), "https://www.google.com/maps/place/X");
  assert.equal(cardPinUrl(post(null, null)), null, "no pins: no card, not the join link");
  assert.equal(cardPinUrl(post("https://example.com/map", null)), null, "not a map link");
  assert.equal(cardPinUrl(post("https://www.google.com/search?q=x", null)), null);
  assert.equal(cardPinUrl("Your code is 123456"), null);
});

const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#7ab" } }).png().toBuffer();
function fakeFetch(pages) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const hit = pages[url];
    if (!hit) return { ok: false, status: 404 };
    if (hit.redirect) return { ...(await impl(hit.redirect)), url: pages[hit.redirect].finalUrl || hit.redirect };
    return { ok: true, status: 200, url, text: async () => hit.html, arrayBuffer: async () => hit.body };
  };
  return { impl, calls };
}

test("follows the short link, reads the map page and attaches a small map image", async () => {
  const { impl } = fakeFetch({
    "https://maps.app.goo.gl/start": { redirect: "https://www.google.com/maps/place/Xavier's" },
    "https://www.google.com/maps/place/Xavier's": { html: `<meta content="Xavier&#39;s · Golf Course Rd" property="og:title"><meta content="https://maps.google.com/maps/api/staticmap?center=1,2&amp;zoom=15" property="og:image">` },
    "https://maps.google.com/maps/api/staticmap?center=1,2&zoom=15": { body: png }
  });
  const p = await mapPreview(post("https://maps.app.goo.gl/start", null), { fetchImpl: impl });
  assert.equal(p["matched-text"], "https://maps.app.goo.gl/start");
  assert.equal(p.title, "Xavier's · Golf Course Rd");
  const meta = await sharp(p.jpegThumbnail).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["jpeg", 192, 192]);
});

test("any failure sends the post without a preview", async () => {
  const noImage = fakeFetch({ "https://maps.app.goo.gl/start": { html: `<meta property="og:title" content="X">` } });
  assert.equal(await mapPreview(post("https://maps.app.goo.gl/start", null), { fetchImpl: noImage.impl }), undefined);
  const down = fakeFetch({});
  assert.equal(await mapPreview(post("https://maps.app.goo.gl/start", null), { fetchImpl: down.impl }), undefined);
  const throws = async () => { throw new Error("network"); };
  assert.equal(await mapPreview(post("https://maps.app.goo.gl/start", null), { fetchImpl: throws }), undefined);
  // No start pin: nothing is fetched at all.
  const none = fakeFetch({});
  assert.equal(await mapPreview(post(null, null), { fetchImpl: none.impl }), undefined);
  assert.equal(none.calls.length, 0);
});
