// A short, public summary of every club number PaceUp is meant to be posting from, for /health.
// The daily GitHub watch (.github/workflows/whatsapp-watch.yml) reads it and opens an issue when a number is down,
// so an outage is noticed even when the broken number is the one that would have sent the alert.
// Down = the club wants it on, it is not connected, and it has not been seen for DOWN_AFTER_MS (skips short reconnects).
export const DOWN_AFTER_MS = 15 * 60 * 1000;

export function whatsappHealth(db, now = Date.now()) {
  const rows = db.prepare(`
    SELECT c.name, wc.status, wc.last_error, wc.last_seen_at, wc.updated_at
    FROM whatsapp_connections wc INNER JOIN clubs c ON c.id = wc.club_id
    WHERE wc.desired = 'on' AND wc.status != 'pairing'`).all();
  const down = [];
  let connected = 0;
  for (const r of rows) {
    if (r.status === "connected") { connected++; continue; }
    const since = r.last_seen_at || r.updated_at;
    const downMs = since ? now - new Date(since).getTime() : Infinity;
    if (downMs < DOWN_AFTER_MS) continue;
    const code = /\((\d{3})\)\s*$/.exec(r.last_error || "")?.[1] || null;
    down.push({ club: r.name, status: r.status, code, down_hours: Number.isFinite(downMs) ? Math.round(downMs / 360000) / 10 : null });
  }
  // Numbers unlinked from the phone in the last 7 days also count: the club stops posting until it relinks.
  const unlinked = db.prepare(`
    SELECT c.name FROM whatsapp_connections wc INNER JOIN clubs c ON c.id = wc.club_id
    WHERE wc.status = 'logged_out' AND wc.updated_at >= ?`).all(new Date(now - 7 * 86400000).toISOString());
  for (const u of unlinked) down.push({ club: u.name, status: "unlinked", code: null, down_hours: null });
  return { linked: rows.length, connected, down };
}
