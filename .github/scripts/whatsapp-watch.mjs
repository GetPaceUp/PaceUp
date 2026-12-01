// Hourly WhatsApp watch (run by .github/workflows/whatsapp-watch.yml). Reads https://getpaceup.com/health and
// prints a GitHub issue title and body when something is wrong, or nothing when all is well.
// It runs on GitHub, not on our server, so it still raises the alarm when the broken number is the one
// that would have sent a WhatsApp alert.
// Usage: node .github/scripts/whatsapp-watch.mjs <health-url> <out-dir>   writes problem.md (only when there is one)
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const WORKER_STALE_S = 5 * 60;
const CODES = {
  "401": "the phone unlinked PaceUp",
  "403": "WhatsApp blocked this number",
  "405": "WhatsApp refused PaceUp's WhatsApp version",
  "408": "the connection timed out",
  "411": "a multi-device mismatch",
  "428": "the connection closed",
  "440": "the number was linked somewhere else",
  "500": "WhatsApp had a server error",
  "503": "WhatsApp was unavailable",
  "515": "WhatsApp asked for a restart"
};
const hours = (h) => (h == null ? "" : h < 1 ? " for under an hour" : h < 48 ? ` for ${Math.round(h)} hours` : ` for ${Math.round(h / 24)} days`);

/** Returns null when all is well, else { lines } in plain English. health = parsed /health, or null if unreachable. */
export function problems(health) {
  if (!health) return ["The PaceUp site did not answer its health check (getpaceup.com/health)."];
  const out = [];
  if (health.worker_seen_s == null || health.worker_seen_s > WORKER_STALE_S) {
    out.push(`The WhatsApp service on the server has not checked in${health.worker_seen_s == null ? "" : ` for ${Math.round(health.worker_seen_s / 60)} minutes`}, so no club can post.`);
  }
  for (const d of health.whatsapp?.down || []) {
    if (d.status === "unlinked") { out.push(`${d.club}: the phone unlinked PaceUp. The club owner needs to link the number again.`); continue; }
    const why = d.code ? ` WhatsApp's reason: ${d.code}${CODES[d.code] ? ` (${CODES[d.code]})` : ""}.` : "";
    out.push(`${d.club}: not connected${hours(d.down_hours)}.${why}`);
  }
  return out.length ? out : null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [url, dir] = process.argv.slice(2);
  let health = null;
  for (let i = 0; i < 3 && !health; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(15000) }); if (r.ok) health = await r.json(); } catch { /* retry */ }
    if (!health) await new Promise((r) => setTimeout(r, 20000));
  }
  const p = problems(health);
  if (p) {
    const body = ["Checked " + new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC.", "", ...p.map((l) => `- ${l}`), "",
      "This issue closes itself once every number is back. Running version: " + (health?.version || "unknown") + "."].join("\n");
    writeFileSync(join(dir, "problem.md"), body);
    console.log(body);
  } else console.log("All WhatsApp numbers connected.");
}
