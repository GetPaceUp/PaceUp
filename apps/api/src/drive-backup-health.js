// What /health says about the off-server Google Drive backup (written by deploy/drive-backup.cjs). The GitHub watch turns
// "not connected" or "no copy for 26 hours" into an issue assigned to Boss. Reads two small files; never throws.
import fs from "node:fs";
import path from "node:path";

export function driveBackupHealth(now = Date.now(), stateDir = process.env.STATE_DIR || path.dirname(process.env.PACEUP_DB || "/var/lib/paceup/paceup.sqlite")) {
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, f), "utf8")); } catch { return null; } };
  const connected = Boolean(read("drive-backup-auth.json")?.refresh_token);
  const s = read("drive-backup-status.json");
  const age_hours = s?.last_ok_at ? Math.round((now - new Date(s.last_ok_at).getTime()) / 360000) / 10 : null;
  return { connected, age_hours, error: connected && s?.last_error ? String(s.last_error).slice(0, 160) : null };
}
