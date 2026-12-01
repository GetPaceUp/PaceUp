// The map preview on a WhatsApp post. WhatsApp shows a preview only when the SENDER attaches one,
// so we build it here: the destination's Google Maps pin (else the starting point's) becomes a small
// map card at the top of the post. Never the join link. Any failure just sends the post without one.
const MAP_HOSTS = /^(maps\.app\.goo\.gl|goo\.gl|maps\.google\.[a-z.]+|(www\.)?google\.[a-z.]+)$/i;
const TIMEOUT_MS = 4000;

/** The map link the card shows: the destination's pin, else the starting point's; or null. */
export function cardPinUrl(text) {
  const lines = String(text || "").split("\n");
  const dest = lines.findIndex((l) => l.startsWith("⭐ Destination"));
  const destPin = dest >= 0 && /^🗺️\s*https:\/\//u.test(lines[dest + 1] || "");
  const first = destPin ? dest : lines.findIndex((l) => l.startsWith("📍"));
  if (first < 0) return null;
  const m = /^🗺️\s*(https:\/\/\S+)/u.exec(lines[first + 1] || "");
  if (!m) return null;
  // It must also be the first link in the message: that is the one WhatsApp ties the card to.
  if (!String(text).includes(m[1]) || String(text).indexOf("https://") !== String(text).indexOf(m[1])) return null;
  try {
    const u = new URL(m[1]);
    if (!MAP_HOSTS.test(u.hostname)) return null;
    if (/^(www\.)?google\./i.test(u.hostname) && !u.pathname.startsWith("/maps")) return null;
    if (u.hostname === "goo.gl" && !u.pathname.startsWith("/maps")) return null;
  } catch { return null; }
  return m[1];
}

const decode = (s) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
function meta(html, prop) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["'](?:og:|twitter:)?${prop}["'][^>]*>`, "i");
  const tag = re.exec(html)?.[0];
  const content = tag && /content=["']([^"']*)["']/i.exec(tag)?.[1];
  return content ? decode(content) : null;
}

async function get(fetchImpl, url, accept) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    return await fetchImpl(url, { redirect: "follow", signal: ctrl.signal, headers: { "user-agent": "WhatsApp/2.23.20.0", "accept-language": "en-IN,en;q=0.9", accept } });
  } finally { clearTimeout(t); }
}

/**
 * Baileys' linkPreview for the post, or undefined (send without one).
 * fetchImpl and toJpeg are swappable for tests.
 */
export async function mapPreview(text, { fetchImpl = fetch, toJpeg = defaultJpeg, log = () => {} } = {}) {
  const url = cardPinUrl(text);
  if (!url) return undefined;
  try {
    const page = await get(fetchImpl, url, "text/html");
    if (!page.ok) throw new Error(`map page ${page.status}`);
    const html = (await page.text()).slice(0, 300_000);
    const image = meta(html, "image");
    const title = meta(html, "title") || "Google Maps";
    const description = meta(html, "description") || undefined;
    let jpegThumbnail;
    if (image) {
      const img = await get(fetchImpl, new URL(image, page.url || url).href, "image/*");
      if (img.ok) jpegThumbnail = await toJpeg(Buffer.from(await img.arrayBuffer()));
    }
    if (!jpegThumbnail) throw new Error("no map image");
    return { "canonical-url": page.url || url, "matched-text": url, title, description, jpegThumbnail };
  } catch (err) {
    log(`map preview skipped: ${err.message}`);
    return undefined;
  }
}

async function defaultJpeg(buf) {
  const { default: sharp } = await import("sharp");
  return sharp(buf).resize(192, 192, { fit: "cover" }).jpeg({ quality: 60 }).toBuffer();
}
