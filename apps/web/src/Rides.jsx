import { ActivityPitch } from "./Pitch.jsx";
import { Pack, skyAt } from "./Pack.jsx";
import { Page } from "./Shell.jsx";
import { RecapPage } from "./Recap.jsx";
import { useEffect, useRef, useState } from "react";
import { NoShowMarker, NoShowBadge } from "./NoShows.jsx";
import { MediaBlock } from "./Media.jsx";
import { GettingStarted, LiveNow, formTip } from "./Guide.jsx";

export const api = async (url, options = {}) => {
  const response = await fetch(url, {
    credentials: "include", ...options,
    headers: options.body ? { "Content-Type": "application/json" } : undefined
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(data.error || "Something went wrong. Please try again."); error.status = response.status; error.data = data; throw error; }
  return data;
};

export const CATEGORIES = {
  cycling: { emoji: "🚴", label: "Cycling", noun: "ride" },
  running: { emoji: "🏃", label: "Running", noun: "run" },
  hiking: { emoji: "🥾", label: "Hiking", noun: "hike" },
  swimming: { emoji: "🏊", label: "Swimming", noun: "swim" },
  triathlon: { emoji: "🏅", label: "Triathlon", noun: "triathlon" },
  other: { emoji: "📍", label: "Other", noun: "activity" }
};
const cat = (a) => CATEGORIES[a.category] || CATEGORIES.other;
// Cycling only: which bikes suit it, and how the group rides.
export const BIKE_TYPES = { mtb_hybrid: "MTB/Hybrid", mtb: "MTB only", road: "Road bike", any: "Any bike" };
export const RIDE_STYLES = { no_drop: "No-drop", racing: "Racing", drafting: "Drafting", trails: "Trails" };
const CYCLING_NOTE = "*Note: Helmets, spare tube, front and back lights compulsory. Hydration, nutrition and some cash suggested.*";
// One choice for running (surface), hiking (level) and swimming (water); none for other types.
export const VARIANTS = {
  running: { label: "Surface", hint: "surface", options: { road: "Road", trail: "Trail", track: "Track" } },
  hiking: { label: "Level", hint: "level", options: { easy: "Easy", moderate: "Moderate", hard: "Hard" } },
  swimming: { label: "Water", hint: "water", options: { pool: "Pool", open_water: "Open water" } }
};
// The last line of every post: a short safety note for the activity type (none for "other").
const SAFETY_NOTES = {
  cycling: CYCLING_NOTE,
  running: "*Note: Carry water. Wear something bright or reflective in the dark.*",
  hiking: "*Note: Shoes with good grip, 2 litres of water and snacks compulsory. Stay with the group.*",
  swimming: "*Note: Swim cap and goggles compulsory.*",
  open_water: "*Note: Bright swim cap and tow float compulsory. Never swim alone.*",
  triathlon: "*Note: Helmet compulsory on the bike. Bright swim cap and tow float in open water. Hydration and nutrition suggested.*"
};
const safetyNote = (a) => (a.category === "swimming" && a.variant === "open_water" ? SAFETY_NOTES.open_water : SAFETY_NOTES[a.category] || null);
/** "Road bike · No-drop", or null. */
export const bikeText = (a) => a.category !== "cycling" ? null : [BIKE_TYPES[a.bike_type], RIDE_STYLES[a.ride_style]].filter(Boolean).join(" · ") || null;
/** "Trail" (running), "Moderate" (hiking), "Open water" (swimming), or null. */
export const variantText = (a) => VARIANTS[a.category]?.options[a.variant] || null;
const VARIANT_EMOJI = { running: "👟", hiking: "⛰️", swimming: "🌊" };
// Pace and distance examples in each type's own units.
const PACE_EXAMPLE = { cycling: "e.g. 25 km/h", running: "e.g. 6:00/km", hiking: "e.g. 3 km/h", swimming: "e.g. 2:00/100 m" };
const DISTANCE_EXAMPLE = { cycling: "e.g. 40", running: "e.g. 10", hiking: "e.g. 12", swimming: "e.g. 1.5", triathlon: "e.g. 25" };
const PACE_HINT = {
  cycling: "Average speed, e.g. 25-28. Helps people pick the right one.",
  running: "Minutes per km, e.g. 6:00-6:30. Helps people pick the right one.",
  swimming: "Minutes per 100 m, e.g. 2:00. Helps people pick the right one."
};
// Always 12-hour with AM/PM: "5:30" alone is ambiguous for a dawn ride.
const timeOnly = (iso) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
const PACE_UNIT = { cycling: "km/h", running: "min/km", hiking: "km/h", swimming: "min/100 m", triathlon: "", other: "" };
/** "25-30" -> "25–30 km/h" for a ride; a pace that already has a unit is shown as typed. */
export const paceText = (pace, category) => {
  if (!pace) return null;
  const p = String(pace).trim().replace(/\s*-\s*/g, "–");
  return /^[\d.:–\s]+$/.test(p) && PACE_UNIT[category] ? `${p} ${PACE_UNIT[category]}` : p;
};
const when = (iso) => `${new Date(iso).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}, ${timeOnly(iso)}`;
/** "Today", "Tomorrow" or "In 3 days"; nothing once it has started or is weeks away. */
const countdown = (iso) => {
  const start = new Date(iso), now = new Date();
  if (start <= now) return null;
  const days = Math.round((new Date(start.getFullYear(), start.getMonth(), start.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 864e5);
  return days === 0 ? "Today" : days === 1 ? "Tomorrow" : days <= 14 ? `In ${days} days` : null;
};
const dayNum = (iso) => new Date(iso).toLocaleDateString(undefined, { day: "2-digit" });
const monthShort = (iso) => new Date(iso).toLocaleDateString(undefined, { month: "short" });

const rideUrl = (code) => `${window.location.origin}/r/${code}`;
const pad = (n) => String(n).padStart(2, "0");
const localDate = (iso) => { const d = new Date(iso); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const localTime = (iso) => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

export function shareText(ride) {
  const details = [ride.distance_km ? `${ride.distance_km} km` : null, paceText(ride.pace, ride.category), ride.capacity ? `${ride.capacity} spots` : null].filter(Boolean).join(" · ");
  const lines = [`${cat(ride).emoji} *${ride.title}*`, when(ride.starts_at), `📍 ${ride.meeting_point}`];
  if (details) lines.push(details);
  if (bikeText(ride)) lines.push(`🚲 ${bikeText(ride)}`);
  if (variantText(ride)) lines.push(`${VARIANT_EMOJI[ride.category]} ${variantText(ride)}`);
  lines.push("", "👇 *Tap the link to join or drop out.*", rideUrl(ride.code), "", "The going list is live at the link.");
  if (safetyNote(ride)) lines.push("", safetyNote(ride));
  return lines.join("\n");
}
const whatsappLink = (ride) => `https://wa.me/?text=${encodeURIComponent(shareText(ride))}`;

// PaceUp posts in the club's group itself, so "Share to WhatsApp" only shows when it doesn't (no group).
function ShareButtons({ ride }) {
  const [copied, setCopied] = useState("");
  const manual = !ride.wa_group_jid;
  const copy = (kind, text) => navigator.clipboard?.writeText(text).then(() => { setCopied(kind); setTimeout(() => setCopied(""), 2000); });
  return (
    <div className={manual ? "share-row" : "share-row share-row-single"}>
      {manual && <a className="button-link wa-button" href={whatsappLink(ride)} target="_blank" rel="noreferrer">Share to WhatsApp</a>}
      <button type="button" className="secondary-button" onClick={() => copy("link", rideUrl(ride.code))}>{copied === "link" ? "Link copied" : "Copy link"}</button>
      {/* For admins of groups PaceUp isn't in: the post without a frozen list. The link is always live. */}
      {!manual && <button type="button" className="secondary-button" onClick={() => copy("post", shareText(ride))}>{copied === "post" ? "Post copied" : "Copy post for other admins"}</button>}
      {!manual && ride.partners && <PartnerShare ride={ride} />}
    </div>
  );
}

// Another club on PaceUp posts it in its own groups, from its own number: one link for its admin.
function PartnerShare({ ride }) {
  const [link, setLink] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  async function make() {
    setBusy(true); setError("");
    try { setLink((await api(`/api/clubs/${ride.club.id}/rides/${ride.id}/partner-links`, { method: "POST" })).link); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  return (
    <div className="partner-share">
      {!link
        ? <button type="button" className="secondary-button" disabled={busy} onClick={make}>{busy ? "One moment…" : "Share with another club"}</button>
        : <div className="partner-link">
            <p>Send this to the other club's admin.</p>
            <a className="button-link wa-button" href={`https://wa.me/?text=${encodeURIComponent(link.text)}`} target="_blank" rel="noreferrer">Send on WhatsApp</a>
            <button type="button" className="text-button" onClick={() => navigator.clipboard?.writeText(link.text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); })}>{copied ? "Copied" : "Copy message"}</button>
          </div>}
      {error && <p className="error" role="alert">{error}</p>}
      {ride.partners.length > 0 && <p className="partner-list">Also posted by {ride.partners.map((p) => `${p.name} (${p.groups} ${p.groups === 1 ? "group" : "groups"})`).join(", ")}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- create / edit form

// One field that opens to the club's groups, a tick box beside each name. The closed field lists the picked groups.
// Each picked group can show its own "Organiser:" name. Groups already posted in stay ticked (more can be added).
export function GroupPicker({ groups, value, onChange, locked, clubName }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const find = (jid) => value.find((g) => g.jid === jid);
  const toggle = (g) => {
    if (locked.includes(g.jid)) return;
    onChange(find(g.jid) ? value.filter((v) => v.jid !== g.jid) : [...value, { jid: g.jid, label: g.label || null }]);
  };
  const setLabel = (jid, label) => onChange(value.map((v) => (v.jid === jid ? { ...v, label: label.trim() ? label : null } : v)));
  const nameOf = (jid) => groups.find((g) => g.jid === jid)?.name || "Group";
  return (
    <div className="grp-picker">
      <span className="field-label" id="a-group-label">Post in</span>
      <button type="button" className={`grp-field${value.length ? "" : " empty"}`} aria-haspopup="true" aria-expanded={open} aria-labelledby="a-group-label" onClick={() => setOpen((o) => !o)}>
        <span>{value.length ? value.map((v) => nameOf(v.jid)).join(", ") : "Pick groups"}</span><i aria-hidden="true">{open ? "▴" : "▾"}</i>
      </button>
      {open && (
        <div className="grp-panel">
          {groups.map((g) => {
            const lock = locked.includes(g.jid);
            return (
              <label key={g.jid} className={`grp-opt${lock ? " lock" : ""}`}>
                <input type="checkbox" checked={Boolean(find(g.jid))} disabled={lock} onChange={() => toggle(g)} />
                <span>{g.name}{lock && <small> · Posted</small>}</span>
              </label>
            );
          })}
          <button type="button" className="secondary-button grp-done" onClick={() => setOpen(false)}>Done</button>
        </div>
      )}
      {value.map((v) => (
        editing === v.jid
          ? <input key={v.jid} className="grp-edit" autoFocus value={v.label ?? clubName} maxLength={60} aria-label={`Organiser name in ${nameOf(v.jid)}`}
              onChange={(e) => setLabel(v.jid, e.target.value)} onBlur={() => setEditing(null)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); setEditing(null); } }} />
          : <p key={v.jid} className="grp-sub">{nameOf(v.jid)}: organiser <b>{v.label || clubName || "the club"}</b> <button type="button" className="text-button" onClick={() => setEditing(v.jid)}>Change</button></p>
      ))}
    </div>
  );
}

const emptyForm = { title: "", category: "", date: "", time: "", meeting_point: "", map_url: "", mid_point: "", mid_time: "", mid_map: "", meet_point: "", meet_time: "", meet_map: "", dest_map: "", distance_km: "", pace: "", bike_type: "mtb_hybrid", ride_style: "", variant: "", capacity: "", notes: "", wa_groups: [], poster_id: "" };
const minutesBetween = (a, b) => { const [ah, am] = a.split(":").map(Number), [bh, bm] = b.split(":").map(Number); return (bh * 60 + bm) - (ah * 60 + am); };
const addMinutes = (time, min) => { const t = time.split(":").map(Number); const total = t[0] * 60 + t[1] + min; return `${pad(Math.floor(total / 60) % 24)}:${pad(total % 60)}`; };
const formFrom = (r) => ({
  title: r.title, category: r.category || "other", date: localDate(r.starts_at), time: localTime(r.starts_at), meeting_point: r.meeting_point,
  map_url: r.map_url || "", mid_point: r.meeting_point_2 || "", mid_time: r.meeting_at_2 ? localTime(r.meeting_at_2) : "", mid_map: r.map_url_2 || "", meet_point: r.meet?.point || "", meet_time: r.meet ? localTime(r.meet.at) : "", meet_map: r.meet?.map_url || "", dest_map: r.destination_map_url || "", distance_km: r.distance_km ?? "", pace: r.pace || "", bike_type: r.bike_type || "mtb_hybrid", ride_style: r.ride_style || "", variant: r.variant || "", capacity: r.capacity ?? "", notes: r.notes || "", wa_groups: (r.wa_groups || []).map((g) => ({ jid: g.jid, label: g.label || null })), poster_id: r.poster_id || ""
});

// ⓘ hints: one line per field and button. Tap ⓘ to open or close one.
const HINTS = {
  template: "Fills the form from a saved activity. Change anything you need.",
  type: "What kind of activity it is. Sets the emoji in the WhatsApp post.",
  title: "Name it the way your group says it.",
  when: "The day, and when people should be at the meeting point.",
  meet: "The place name everyone knows.",
  map: "Paste a Google Maps link so nobody gets lost.",
  midway: "For people who join on the way: a second place and time.",
  meetus: "For family and friends who come straight there. They add their own count.",
  distance: "Total distance in km.",
  pace: "How fast you'll go. Helps people pick the right one.",
  bike: "Which bikes suit this route.",
  surface: "Road, trail or track, so people wear the right shoes.",
  level: "How tough it is, so people can pick the right one.",
  water: "Pool or open water. Sets the safety note in the WhatsApp post.",
  style: "No-drop: nobody is left behind. Racing: full gas. Drafting: ride close in a line. Trails: off-road.",
  notes: "Anything else: what to bring, café stop, regroup points.",
  save: "Saves everything except the date and time, so next time you only pick a date.",
  publish: "Publish posts it in your WhatsApp group and opens joining. Save draft keeps it hidden."
};
const Info = ({ id, hint, setHint }) => (
  <button type="button" className={hint === id ? "info-btn on" : "info-btn"} aria-label="What's this?" aria-expanded={hint === id}
    onClick={(e) => { e.preventDefault(); setHint((h) => (h === id ? null : id)); }}><span>i</span></button>
);
const HintText = ({ id, hint }) => (hint === id ? <p className="hint-text" role="note">{HINTS[id]}</p> : null);

/**
 * autoHints: the person hasn't saved an activity since hints arrived. Each field's hint opens by
 * itself when they reach it; after their first save, hints open only when they tap ⓘ.
 * firstTime: the person's first activity. The full form, with friendlier labels and one tip under
 * the next thing to fill in (until they tap Got it).
 */
export function ActivityForm({ clubId, clubName = "", ride = null, defaultCategory = "other", onSaved, onCancel, firstTime = false, autoHints = false, onHintsSeen, onPreview }) {
  const blank = { ...emptyForm, category: defaultCategory };
  const [form, setForm] = useState(ride ? formFrom(ride) : blank);
  // The headline and sky above the form follow what is typed.
  useEffect(() => { onPreview?.(form); }, [form.title, form.time, form.category]); // eslint-disable-line react-hooks/exhaustive-deps
  // The optional midway meeting point, for people who join on the way.
  const [showMid, setShowMid] = useState(Boolean(ride?.meeting_point_2));
  // The optional "meet us there" place, for family and friends who come straight to the destination.
  const [showMeet, setShowMeet] = useState(Boolean(ride?.meet));
  // The optional poster: shrunk on the phone to a small JPEG, then sent straight to storage.
  const [poster, setPoster] = useState({ url: ride?.poster_url || "", busy: false, error: "" });
  const posterInput = useRef(null);
  async function pickPoster(file) {
    if (!file) return;
    setPoster((p) => ({ ...p, busy: true, error: "" }));
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bmp.width * scale)); canvas.height = Math.max(1, Math.round(bmp.height * scale));
      canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
      bmp.close?.();
      const blob = await new Promise((ok) => canvas.toBlob(ok, "image/jpeg", 0.85));
      if (!blob) throw new Error("no image");
      const start = await api(`/api/clubs/${clubId}/posters`, { method: "POST", body: JSON.stringify({ size: blob.size }) });
      const put = await fetch(`${start.base}/o/${start.key}?t=${encodeURIComponent(start.ticket)}`, { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: blob });
      if (!put.ok) throw new Error("upload failed");
      await api(`/api/clubs/${clubId}/posters/${start.id}/done`, { method: "POST" });
      setForm((f) => ({ ...f, poster_id: start.id }));
      setPoster({ url: URL.createObjectURL(blob), busy: false, error: "" });
    } catch (err) {
      setPoster((p) => ({ ...p, busy: false, error: err.status ? err.message : "That image didn't work. Try a JPEG or PNG." }));
    }
  }
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [hint, setHint] = useState(null);
  // First time: the hint for whatever they touch opens by itself (fields marked data-hint).
  const autoOpen = (e) => { const id = autoHints && e.target.closest?.("[data-hint]")?.dataset.hint; if (id) setHint(id); };
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  // Templates: a club's regular activities, saved by name without a date or time.
  const [templates, setTemplates] = useState([]);
  const [templateId, setTemplateId] = useState("");
  const [saveTemplate, setSaveTemplate] = useState(false);
  const [templateName, setTemplateName] = useState("");
  const [templateNote, setTemplateNote] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const loadTemplates = () => api(`/api/clubs/${clubId}/templates`).then((d) => setTemplates(d.templates)).catch(() => {});
  useEffect(() => { loadTemplates(); }, [clubId]);
  // WhatsApp groups this activity can be posted in (empty when WhatsApp isn't connected).
  const [wa, setWa] = useState(null);
  useEffect(() => {
    fetch(`/api/clubs/${clubId}/whatsapp`, { credentials: "include" }).then((r) => (r.ok ? r.json() : null)).then((d) => setWa(d?.whatsapp || null)).catch(() => {});
  }, [clubId]);
  const groupChoices = wa?.status === "connected" && wa.group && wa.groups.length > 1 ? wa.groups : null;
  const chosen = templates.find((t) => t.id === templateId);
  function applyTemplate(id) {
    setTemplateId(id); setTemplateNote("");
    const t = templates.find((x) => x.id === id);
    if (!t) return;
    setShowMid(Boolean(t.meeting_point_2));
    setForm((f) => ({ ...f, title: t.title ?? "", category: t.category || f.category, meeting_point: t.meeting_point ?? "", map_url: t.map_url ?? "",
      mid_point: t.meeting_point_2 ?? "", mid_map: t.map_url_2 ?? "", dest_map: t.destination_map_url ?? "", mid_time: t.meeting_point_2 && t.midway_offset_min != null && f.time ? addMinutes(f.time, t.midway_offset_min) : "",
      distance_km: t.distance_km ?? "", pace: t.pace ?? "", bike_type: t.bike_type || "mtb_hybrid", ride_style: t.ride_style ?? "", variant: t.variant ?? "", notes: t.notes ?? "", capacity: t.capacity ?? "", wa_groups: t.wa_group_jid ? [{ jid: t.wa_group_jid, label: wa?.groups?.find((g) => g.jid === t.wa_group_jid)?.label || null }] : [] }));
    setTemplateName(t.name);
  }
  async function renameTemplate() {
    const name = window.prompt("New name for this template", chosen.name);
    if (!name) return;
    try { await api(`/api/clubs/${clubId}/templates/${chosen.id}`, { method: "PATCH", body: JSON.stringify({ name }) }); await loadTemplates(); setTemplateNote(`Renamed to ${name.trim()}.`); }
    catch (err) { setError(err.message); }
  }
  async function deleteTemplate() {
    try { await api(`/api/clubs/${clubId}/templates/${chosen.id}`, { method: "DELETE" }); setTemplateNote(`Deleted ${chosen.name}.`); setTemplateId(""); await loadTemplates(); }
    catch (err) { setError(err.message); }
  }
  const mid = showMid && form.mid_point.trim();
  const meetUs = showMeet && form.meet_point.trim();
  const cycling = form.category === "cycling";
  const variant = VARIANTS[form.category];
  const bike = { bike_type: cycling ? form.bike_type || null : null, ride_style: cycling ? form.ride_style || null : null, variant: variant ? form.variant || null : null };
  async function storeTemplate() {
    const body = { name: templateName, title: form.title, category: form.category, meeting_point: form.meeting_point, map_url: form.map_url || null, pace: form.pace || null, ...bike,
      notes: form.notes || null, distance_km: form.distance_km !== "" ? Number(form.distance_km) : null,
      wa_group_jid: form.wa_groups[0]?.jid || null,
      ...(form.dest_map ? { destination_map_url: form.dest_map } : {}),
      ...(mid ? { meeting_point_2: form.mid_point.trim(), map_url_2: form.mid_map || null, midway_offset_min: form.time && form.mid_time ? Math.max(0, minutesBetween(form.time, form.mid_time)) : null } : {}) };
    await api(`/api/clubs/${clubId}/templates`, { method: "POST", body: JSON.stringify(body) });
  }

  async function submit(status) {
    setError("");
    if (!form.title || !form.date || !form.time || !form.meeting_point) { setError("Add a title, date, start time and meeting point."); return; }
    const startsAt = new Date(`${form.date}T${form.time}`);
    if (Number.isNaN(startsAt.getTime())) { setError("Check the date and start time."); return; }
    if (status === "published" && startsAt.getTime() < Date.now() && (!ride || new Date(ride.starts_at).getTime() !== startsAt.getTime())) { setError("That date has already passed. Pick today or a later date."); return; }
    if (mid && !form.mid_time) { setError("Add a time for the midway point."); return; }
    if (mid && minutesBetween(form.time, form.mid_time) < 0) { setError("The midway time should be after the start time."); return; }
    if (meetUs && !form.meet_time) { setError("Add a time for the place to meet."); return; }
    if (meetUs && minutesBetween(form.time, form.meet_time) < 0) { setError("The meet-up time should be after the start time."); return; }
    if (status === "published" && groupChoices && !form.wa_groups.length) { setError("Tick at least one group."); return; }
    if (saveTemplate && templateName.trim().length < 2) { setError("Give the template a name, e.g. Pandala."); return; }
    setSaving(true);
    try {
      if (saveTemplate) await storeTemplate();
      const body = {
        title: form.title, category: form.category, starts_at: startsAt.toISOString(), meeting_point: form.meeting_point,
        map_url: form.map_url || null, pace: form.pace || null, ...bike, notes: form.notes || null,
        meeting_point_2: mid ? form.mid_point.trim() : null, meeting_at_2: mid ? new Date(`${form.date}T${form.mid_time}`).toISOString() : null, map_url_2: mid ? form.mid_map || null : null,
        meet_point: meetUs ? form.meet_point.trim() : null, meet_at: meetUs ? new Date(`${form.date}T${form.meet_time}`).toISOString() : null, meet_map_url: meetUs ? form.meet_map || null : null,
        destination_map_url: form.dest_map || null,
        poster_id: form.poster_id || null,
        distance_km: form.distance_km !== "" ? Number(form.distance_km) : null,
        ...(groupChoices || form.wa_groups.length ? { wa_groups: form.wa_groups } : {}),
        ...(status ? { status } : {})
      };
      const data = ride
        ? await api(`/api/clubs/${clubId}/rides/${ride.id}`, { method: "PATCH", body: JSON.stringify(body) })
        : await api(`/api/clubs/${clubId}/rides`, { method: "POST", body: JSON.stringify(body) });
      if (!ride) { setForm(blank); setTemplateId(""); setSaveTemplate(false); }
      if (autoHints) onHintsSeen?.();
      onSaved(data.ride);
    } catch (err) { setError(err.message); }
    finally { setSaving(false); }
  }

  return (
    <form className="stack-form ride-form" onFocusCapture={autoOpen} onClickCapture={autoOpen} onSubmit={(e) => { e.preventDefault(); submit(ride ? null : "published"); }}>
      {!ride && templates.length > 0 && <>
        <label htmlFor="a-tpl">Start from a template</label>
        <div className="template-bar">
          <select id="a-tpl" data-hint="template" value={templateId} onChange={(e) => applyTemplate(e.target.value)}>
            <option value="">None: start blank</option>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          {chosen && (confirmDelete
            ? <span className="confirm-inline">Delete {chosen.name}? <button type="button" className="small-button danger" onClick={() => { setConfirmDelete(false); deleteTemplate(); }}>Delete</button><button type="button" className="text-button" onClick={() => setConfirmDelete(false)}>Keep</button></span>
            : <><button type="button" className="text-button" onClick={renameTemplate}>Rename</button><button type="button" className="text-button remove" onClick={() => setConfirmDelete(true)}>Delete</button></>)}
        </div>
        <HintText id="template" hint={hint} />
        {chosen && <p className="panel-copy">Filled in from {chosen.name}. Set the date and time, and change anything else you need.</p>}
        {templateNote && <p className="success-note" role="status">{templateNote}</p>}
      </>}
      <label htmlFor="a-cat">Type</label>
      <div className="cat-row" id="a-cat" role="radiogroup" data-hint="type">
        {Object.entries(CATEGORIES).map(([key, c]) => (
          <button key={key} type="button" role="radio" aria-checked={form.category === key} className={form.category === key ? "cat-chip on" : "cat-chip"} onClick={() => setForm((f) => ({ ...f, category: key, variant: f.category === key ? f.variant : "" }))}>{c.emoji} {c.label}</button>
        ))}
      </div>
      <HintText id="type" hint={hint} />
      <label htmlFor="a-title">{firstTime ? "What's it called?" : "Title"}</label><input id="a-title" data-hint="title" value={form.title} onChange={set("title")} placeholder={`e.g. Sunday ${(CATEGORIES[form.category] || CATEGORIES.other).noun}`} maxLength={120} required />
      <HintText id="title" hint={hint} />
      <label htmlFor="a-dest-map">Destination map link (optional)</label><input id="a-dest-map" type="url" value={form.dest_map} onChange={set("dest_map")} placeholder="Paste the destination's Maps link" maxLength={500} pattern="https://.*" />
      <div className="two-col">
        <div><label htmlFor="a-date">Date</label><input id="a-date" data-hint="when" type="date" value={form.date} onChange={set("date")} required /></div>
        <div><label htmlFor="a-time">Start</label><input id="a-time" data-hint="when" type="time" value={form.time} onChange={set("time")} required /></div>
      </div>
      <HintText id="when" hint={hint} />
      <label htmlFor="a-meet">{firstTime ? "Where do you meet?" : "Meeting point"}</label><input id="a-meet" data-hint="meet" value={form.meeting_point} onChange={set("meeting_point")} placeholder="Where everyone gathers" maxLength={200} required />
      <HintText id="meet" hint={hint} />
      <label htmlFor="a-map">Map link (optional)</label><input id="a-map" data-hint="map" type="url" value={form.map_url} onChange={set("map_url")} placeholder="Paste a Google Maps link" maxLength={500} pattern="https://.*" />
      <HintText id="map" hint={hint} />
      {showMid
        ? <div className="midway-box">
            <label htmlFor="a-mid">Midway point &amp; time <span className="optional">(optional)</span> <Info id="midway" hint={hint} setHint={setHint} /></label>
            <HintText id="midway" hint={hint} />
            <div className="mid-row" data-hint="midway">
              <input id="a-mid" value={form.mid_point} onChange={set("mid_point")} placeholder="e.g. Tulip Chowk" maxLength={200} />
              <input aria-label="Midway time" type="time" value={form.mid_time} onChange={set("mid_time")} />
            </div>
            <input aria-label="Midway map link" type="url" value={form.mid_map} onChange={set("mid_map")} placeholder="Google Maps link (optional)" maxLength={500} pattern="https://.*" />
            <p className="panel-copy">For people who join on the way. <button type="button" className="text-button" onClick={() => { setShowMid(false); setForm((f) => ({ ...f, mid_point: "", mid_time: "", mid_map: "" })); }}>Remove</button></p>
          </div>
        : <><div className="add-midway-row"><button type="button" className="text-button add-midway" data-hint="midway" onClick={() => setShowMid(true)}>+ Add a midway meeting point</button><Info id="midway" hint={hint} setHint={setHint} /></div><HintText id="midway" hint={hint} /></>}
      {showMeet
        ? <div className="midway-box">
            <label htmlFor="a-meet-us">Meet us there <span className="optional">(optional)</span> <Info id="meetus" hint={hint} setHint={setHint} /></label>
            <HintText id="meetus" hint={hint} />
            <div className="mid-row" data-hint="meetus">
              <input id="a-meet-us" value={form.meet_point} onChange={set("meet_point")} placeholder="e.g. Bikers Barn" maxLength={200} />
              <input aria-label="Meet-up time" type="time" value={form.meet_time} onChange={set("meet_time")} />
            </div>
            <input aria-label="Meet-up map link" type="url" value={form.meet_map} onChange={set("meet_map")} placeholder="Google Maps link (optional)" maxLength={500} pattern="https://.*" />
            <p className="panel-copy">For family and friends. <button type="button" className="text-button" onClick={() => { setShowMeet(false); setForm((f) => ({ ...f, meet_point: "", meet_time: "", meet_map: "" })); }}>Remove</button></p>
          </div>
        : <div className="add-midway-row"><button type="button" className="text-button add-midway" data-hint="meetus" onClick={() => setShowMeet(true)}>+ Add a place for family and friends</button><Info id="meetus" hint={hint} setHint={setHint} /></div>}
      {!showMeet && <HintText id="meetus" hint={hint} />}
      <div className="two-col">
        <div><label htmlFor="a-km">Distance (km)</label><input id="a-km" data-hint="distance" type="number" min="0" max="1000" step="0.1" inputMode="decimal" placeholder={DISTANCE_EXAMPLE[form.category] || "e.g. 5"} value={form.distance_km} onChange={set("distance_km")} /></div>
        <div><label htmlFor="a-pace">Pace</label><input id="a-pace" data-hint="pace" value={form.pace} onChange={set("pace")} placeholder={PACE_EXAMPLE[form.category] || "e.g. Easy"} maxLength={60} /></div>
      </div>
      <HintText id="distance" hint={hint} />{hint === "pace" && <p className="hint-text" role="note">{PACE_HINT[form.category] || HINTS.pace}</p>}
      {variant && <>
        <label htmlFor="a-variant">{variant.label}</label>
          <select id="a-variant" data-hint={variant.hint} value={form.variant || (form.category === "swimming" ? "pool" : "")} onChange={set("variant")}>
            {form.category !== "swimming" && <option value="">Pick one</option>}
            {Object.entries(variant.options).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        <HintText id={variant.hint} hint={hint} />
      </>}
      {cycling && <>
        <label htmlFor="a-bike">Bike</label>
          <select id="a-bike" data-hint="bike" value={form.bike_type} onChange={set("bike_type")}>
            {Object.entries(BIKE_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        <HintText id="bike" hint={hint} />
        <label htmlFor="a-style">Ride style <Info id="style" hint={hint} setHint={setHint} /></label>
          <select id="a-style" data-hint="style" value={form.ride_style} onChange={set("ride_style")}>
            <option value="">Pick one</option>
            {Object.entries(RIDE_STYLES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        <HintText id="style" hint={hint} />
      </>}
      {groupChoices && <GroupPicker groups={groupChoices} value={form.wa_groups} locked={ride?.status === "published" ? (ride.wa_groups || []).map((g) => g.jid) : []} clubName={clubName}
        onChange={(wa_groups) => setForm((f) => ({ ...f, wa_groups }))} />}
      <label htmlFor="a-notes">Notes</label><textarea id="a-notes" data-hint="notes" value={form.notes} onChange={set("notes")} rows={3} maxLength={2000} placeholder="What to bring, regroup points, café stop…" />
      <HintText id="notes" hint={hint} />
      <input ref={posterInput} type="file" accept="image/*" hidden onChange={(e) => { pickPoster(e.target.files?.[0]); e.target.value = ""; }} />
      {poster.url && form.poster_id
        ? <div className="poster-row"><img className="poster-thumb" src={poster.url} alt="" /><div><b>Poster</b><small>Goes with every WhatsApp post</small><button type="button" className="text-button remove" onClick={() => { setForm((f) => ({ ...f, poster_id: "" })); setPoster({ url: "", busy: false, error: "" }); }}>Remove</button></div></div>
        : <div className="add-midway-row"><button type="button" className="text-button add-midway" disabled={poster.busy} onClick={() => posterInput.current?.click()}>{poster.busy ? "Adding poster…" : "+ Add a poster (optional)"}</button></div>}
      {poster.error && <p className="error" role="alert">{poster.error}</p>}
      <div className="template-save">
        <span className="check-row"><label className="check" data-hint="save"><input type="checkbox" checked={saveTemplate} onChange={(e) => setSaveTemplate(e.target.checked)} /> Save as a template</label></span>
        {saveTemplate && <input type="text" aria-label="Template name" value={templateName} onChange={(e) => setTemplateName(e.target.value)} placeholder="Name, e.g. Pandala" maxLength={40} />}
      </div>
      {saveTemplate && <p className="panel-copy">Using an existing name updates that template.</p>}
      <HintText id="save" hint={hint} />
      {autoHints && hint !== "publish" && formTip(form, "done") && <p className="hint-text" role="note">{HINTS.publish}</p>}
      <HintText id="publish" hint={hint} />
      <div className="form-bar">
        {error && <p className="error" role="alert">{error}</p>}
        {ride
          ? <><button type="button" className="text-button" onClick={onCancel}>Cancel</button><button type="submit" disabled={saving}>{saving ? "Saving…" : "Save changes"}</button></>
          : <><button type="button" className="text-button" disabled={saving} onClick={() => submit("draft")}>Save draft</button><button type="submit" disabled={saving}>{saving ? "Publishing…" : form.wa_groups.length > 1 ? `Publish to ${form.wa_groups.length} groups` : "Publish"}</button></>}
      </div>
    </form>
  );
}

/** Create or edit, full screen and bright (it is often filled in outdoors), under a live preview of the headline. */
function FormPage({ heading, onClose, people = 14, ...form }) {
  const [preview, setPreview] = useState({ title: form.ride?.title || "", time: form.ride ? localTime(form.ride.starts_at) : "", category: form.ride?.category || form.defaultCategory });
  useEffect(() => { window.scrollTo(0, 0); }, []);
  return (
    <main className="create-page bright">
      <div className="create-hero">
        <Pack people={people} sky={skyAt(preview.time)} sunX={0.7} sunXTall={0.7} horizon={0.66} horizonTall={0.66} />
        <div className="create-hero-in">
          <div className="top"><strong>{heading}</strong><button type="button" className="secondary-button small-button" onClick={onClose}>Close</button></div>
          <h1>{preview.title.trim() || `Sunday ${(CATEGORIES[preview.category] || CATEGORIES.other).noun}`}</h1>
        </div>
      </div>
      <ActivityForm {...form} onCancel={onClose} onPreview={setPreview} />
    </main>
  );
}

// ---------------------------------------------------------------- club dashboard

/** The Activities tab. brand, top, strip, below and tabs are the dashboard's own parts around it. */
export function ClubRides({ club, brand, top, strip, below, tabs }) {
  const [whatsapp, setWhatsapp] = useState(null);
  const [rides, setRides] = useState([]);
  const [next, setNext] = useState(null); // the headline: the next activity people can join
  const [tab, setTab] = useState("upcoming");
  const [showForm, setShowForm] = useState(false);
  const [justPublished, setJustPublished] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const admin = ["owner", "admin"].includes(club.role);
  // First-time guide for owners/admins: shown until someone joins their first activity.
  const [guide, setGuide] = useState(null);
  const loadGuide = () => (admin ? api(`/api/clubs/${club.id}/guide`).then((d) => setGuide(d.guide)).catch(() => setGuide({ show: false })) : null);
  // "It's live" waits for this (undefined = still checking), so it never claims a post the settings would skip.
  const [liveWa, setLiveWa] = useState(undefined);
  const loadWhatsapp = () => { setLiveWa(undefined); api(`/api/clubs/${club.id}/whatsapp`).then((d) => { setWhatsapp(d.whatsapp); setLiveWa(d.whatsapp); }).catch(() => setLiveWa(null)); };
  const firstTime = Boolean(guide?.show && !guide.published);
  const tipOn = (tip) => Boolean(guide?.show && !guide.tips_seen?.includes(tip));
  function dismissTip(tip) {
    setGuide((g) => (g ? { ...g, tips_seen: [...(g.tips_seen || []), tip], ...(tip === "hints" ? { hints_seen: true } : {}) } : g));
    api("/api/guide/tips", { method: "POST", body: JSON.stringify({ tip }) }).catch(() => {});
  }
  function openForm() {
    setShowForm(true); setJustPublished(null);
    if (firstTime) api(`/api/clubs/${club.id}/guide/step`, { method: "POST", body: JSON.stringify({ step: "form_opened" }) }).catch(() => {});
  }

  async function load(which = tab) {
    setLoading(true);
    try {
      const list = (await api(`/api/clubs/${club.id}/rides?when=${which}`)).rides;
      setRides(list); setError("");
      if (which === "upcoming") setNext(list.find((r) => r.status === "published" && new Date(r.starts_at) > new Date()) || null);
    } catch (err) { setError(err.message); }
    finally { setLoading(false); }
  }
  useEffect(() => {
    setJustPublished(null); setShowForm(false); setTab("upcoming"); setNext(null); load("upcoming"); setWhatsapp(null); setGuide(null); loadGuide();
    if (admin) api(`/api/clubs/${club.id}/whatsapp`).then((d) => setWhatsapp(d.whatsapp)).catch(() => {});
  }, [club.id]);

  async function publish(ride) {
    try {
      const data = await api(`/api/clubs/${club.id}/rides/${ride.id}`, { method: "PATCH", body: JSON.stringify({ status: "published" }) });
      loadWhatsapp(); setJustPublished(data.ride); load(); loadGuide();
    } catch (err) { setError(err.message); }
  }
  const going = rides.filter((r) => r.status === "published").reduce((n, r) => n + r.going_count, 0);

  if (showForm) return <FormPage heading="New activity" clubId={club.id} clubName={club.name} defaultCategory={rides.find((r) => r.category)?.category || "other"} firstTime={firstTime} autoHints={Boolean(guide && !guide.hints_seen)} onHintsSeen={() => dismissTip("hints")}
    onClose={() => setShowForm(false)} onSaved={(ride) => { setShowForm(false); window.scrollTo(0, 0); if (ride.status === "published") { loadWhatsapp(); setJustPublished(ride); } setTab("upcoming"); load("upcoming"); loadGuide(); }} />;

  if (justPublished) return <LiveNow ride={justPublished} clubName={club.name} whatsapp={liveWa} share={<ShareButtons ride={justPublished} />} onDone={() => { setJustPublished(null); load(); window.scrollTo(0, 0); }} />;

  const needsGroup = admin && whatsapp && whatsapp.status === "connected" && !whatsapp.group;
  const offline = admin && whatsapp && whatsapp.status !== "connected" && !(whatsapp.can_manage_number && whatsapp.desired !== "on");
  return (
    <Page className="dash" left={brand} name={club.name} art={{ people: next ? next.going_count : 12, sky: next ? skyAt(next.starts_at) : "dawn", sunXTall: 0.36, horizonTall: 0.42 }}
      right={admin && guide && !firstTime && <button type="button" className="create-button" onClick={openForm}>Create activity</button>}>
      <div className="split">
        <div className="hero">
          {next
            ? <a className="next-up" href={`/r/${next.code}`}>
                <h1>{next.title}</h1>
                <span className="when"><strong>{[countdown(next.starts_at), when(next.starts_at)].filter(Boolean).join(", ")}</strong><span>{next.going_count} going</span></span>
              </a>
            : <div className="next-up"><h1>{loading && !rides.length ? "" : firstTime ? "Let's get moving." : "What's next?"}</h1></div>}
        </div>
        <div className="stack">
          {top}
          {guide?.show && <GettingStarted guide={guide} onCreate={openForm} tipOn={tipOn("dash")} onDismissTip={() => dismissTip("dash")} />}
          {strip}
          {(needsGroup || offline) && <p className="wa-strip"><span>{needsGroup ? "Pick the WhatsApp group to post in" : "WhatsApp isn't connected. Joining still works."}</span><a href="#connect">Open</a></p>}
          <section className="glass rides-section">
            <div className="tabs" role="tablist">
              {["upcoming", "past"].map((t) => <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? "tab on" : "tab"} onClick={() => { setTab(t); load(t); }}>{t === "upcoming" ? "Upcoming" : "Past"}</button>)}
              {tab === "upcoming" && rides.length > 0 && <span className="tab-note">{going} going</span>}
            </div>
            {error && <p className="error" role="alert">{error}</p>}
            {!loading && rides.length === 0 && <p className="empty-state">{tab === "past" ? "No past activities yet." : admin ? "Nothing planned yet. Create an activity and share the link with your club." : "Nothing planned yet."}</p>}
            <div className="ride-list" key={tab}>
              {rides.map((ride) => (
                <div className="ride-item" key={ride.id}>
                  <a className="ride-link" href={`/r/${ride.code}`}>
                    <div className="ride-date"><b>{dayNum(ride.starts_at)}</b>{monthShort(ride.starts_at)}</div>
                    <div className="ride-main"><strong>{ride.title}</strong><small>{timeOnly(ride.starts_at)}, {ride.meeting_point}</small></div>
                  </a>
                  {ride.status === "draft" ? (admin && tab === "upcoming" ? <button type="button" className="secondary-button small-button" onClick={() => publish(ride)}>Publish</button> : <span className="pill">Draft</span>)
                    : ride.status === "cancelled" ? <span className="pill">Cancelled</span>
                    : ride.can_mark ? <a className="pill pill-mark" href={`/r/${ride.code}?absent`}>No-shows?</a>
                    : ride.no_show_count ? <span className="pill">{ride.going_count - ride.no_show_count} came, {ride.no_show_count} no-show</span>
                    : tab === "past" ? <span className="pill">{ride.going_count} joined</span>
                    : ride.capacity && ride.going_count >= ride.capacity ? <span className="pill">Full</span>
                    : <span className={ride.my_rsvp ? "pill pill-go" : "pill"}>{ride.going_count} going</span>}
                </div>
              ))}
            </div>
          </section>
          {below}
        </div>
      </div>
      {tabs}
    </Page>
  );
}

// ---------------------------------------------------------------- public activity page

const firstName = (name) => String(name || "").split(" ")[0];

/**
 * Members only: type your WhatsApp number once and the club knows you. Someone who isn't
 * in the club gets a friendly no and can ask to join; the Lead hears about it on WhatsApp.
 */
function JoinBox({ code, clubName, extra, onJoined, onClose }) {
  const [stage, setStage] = useState("number"); // number | name | refused | asked
  const [phone, setPhone] = useState("+91 ");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const join = async (more = {}) => {
    const data = await api(`/api/r/${code}/rsvp`, { method: "PUT", body: JSON.stringify({ status: "going", phone, ...extra, ...more }) });
    onJoined(data.ride);
  };
  async function submit(event) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      if (stage === "refused") {
        const r = await api(`/api/r/${code}/ask`, { method: "POST", body: JSON.stringify({ phone, name }) });
        if (r.member) await join(); else setStage("asked");
      } else await join(stage === "name" ? { name } : {});
    } catch (err) {
      const step = err.data?.step;
      if (step === "not_member") { setStage("refused"); setName(""); }
      else if (step === "need_name" && stage === "number") setStage("name");
      else setError(err.message);
    } finally { setBusy(false); }
  }

  if (stage === "asked") return (
    <div className="join-box">
      <div className="join-note join-ok"><strong>Done! 🙌</strong><span>{clubName} will reach out on WhatsApp.</span></div>
    </div>
  );
  return (
    <form className="join-box" onSubmit={submit}>
      {stage === "refused" && <div className="join-note join-no"><strong>This one's for club members 🙂</strong><span>Want in? Tell the club who you are.</span></div>}
      {stage === "name" && <div className="join-note join-ok"><strong>Nice! And you are?</strong></div>}
      {stage === "number"
        ? <>
            <label htmlFor="join-phone" className="field-label">Your WhatsApp number</label>
            <input id="join-phone" type="tel" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+91 98765 43210" autoComplete="tel" maxLength={20} required autoFocus />
          </>
        : <>
            <label htmlFor="join-name" className="field-label">Your name</label>
            <input id="join-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" autoCapitalize="words" maxLength={60} minLength={2} required autoFocus />
          </>}
      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" className="primary-button" disabled={busy}>{busy ? "One sec…" : stage === "refused" ? "Ask to join" : "I'm in"}</button>
      {stage !== "refused" && <button type="button" className="text-button" onClick={onClose}>Back</button>}
    </form>
  );
}

/** "Xavier's, 5:45 AM" */
const pointLabel = (ride, n) => (n === 2 ? `${ride.meeting_point_2}, ${timeOnly(ride.meeting_at_2)}` : `${ride.meeting_point}, ${timeOnly(ride.starts_at)}`);

/** Where will you join? Shown only when the activity has a midway point. */
function JoinPoint({ ride, value, onChange, disabled }) {
  return (
    <fieldset className="join-point">
      <legend className="field-label">Where will you join?</legend>
      {[1, 2].map((n) => (
        <label key={n} className={value === n ? "opt on" : "opt"}>
          <input type="radio" name="join-point" checked={value === n} disabled={disabled} onChange={() => onChange(n)} />
          <span className="opt-place">{n === 2 ? ride.meeting_point_2 : ride.meeting_point}</span>
          <small>{timeOnly(n === 2 ? ride.meeting_at_2 : ride.starts_at)}</small>
        </label>
      ))}
    </fieldset>
  );
}

/** The bits of an RSVP that depend on the "meet us there" place: where you join (0 = straight there), and who comes with you. */
function rsvpExtra(ride, { joinPoint, atMeet, guests }) {
  const extra = {};
  if (ride.meeting_point_2 && joinPoint) extra.join_point = joinPoint;
  if (ride.meet) { extra.riding = joinPoint !== 0; extra.at_meet = atMeet || joinPoint === 0; extra.guests = atMeet || joinPoint === 0 ? guests : 0; }
  return extra;
}

/** Where will you be? Tick the start (or midway) and/or the meet-up place. Family and friends are counted once the meet-up place is ticked. */
function WherePick({ ride, value, disabled, onChange }) {
  const { joinPoint, atMeet, guests } = value;
  const starts = ride.riding_open && !(ride.is_full && !ride.my_rsvp) ? [1, ...(ride.meeting_point_2 ? [2] : [])] : [];
  const meetOn = atMeet || joinPoint === 0;
  const setStart = (n) => onChange({ ...value, joinPoint: joinPoint === n ? 0 : n, atMeet: joinPoint === n ? true : atMeet });
  const setMeet = () => onChange(meetOn ? { ...value, atMeet: false, guests: 0, joinPoint: joinPoint || 1 } : { ...value, atMeet: true });
  const canUntick = (n) => joinPoint !== n || meetOn;
  return (
    <fieldset className="join-point where">
      <legend className="field-label">Where will you be?</legend>
      {starts.map((n) => (
        <label key={n} className={joinPoint === n ? "opt on" : "opt"}>
          <input type="checkbox" checked={joinPoint === n} disabled={disabled || !canUntick(n)} onChange={() => setStart(n)} />
          <span className="opt-place">{joinPoint === n ? "✓ " : ""}{n === 2 ? ride.meeting_point_2 : ride.meeting_point}</span>
          <small>{timeOnly(n === 2 ? ride.meeting_at_2 : ride.starts_at)}</small>
        </label>
      ))}
      {ride.meet.open && <label className={meetOn ? "opt on" : "opt"}>
        <input type="checkbox" checked={meetOn} disabled={disabled || (joinPoint === 0 && !starts.length)} onChange={setMeet} />
        <span className="opt-place">{meetOn ? "✓ " : ""}{ride.meet.point}</span>
        <small>{timeOnly(ride.meet.at)} · Family &amp; friends</small>
      </label>}
      {meetOn && <div className="guests">
        <span className="field-label" id="guests-label">Family or friends coming to {ride.meet.point}?</span>
        <div className="stepper" role="group" aria-labelledby="guests-label">
          <button type="button" className="secondary-button" aria-label="One fewer" disabled={disabled || guests <= 0} onClick={() => onChange({ ...value, guests: guests - 1 })}>−</button>
          <strong aria-live="polite">+{guests}</strong>
          <button type="button" className="secondary-button" aria-label="One more" disabled={disabled || guests >= 20} onClick={() => onChange({ ...value, guests: guests + 1 })}>+</button>
        </div>
        <small>Just the number. No names needed.</small>
      </div>}
    </fieldset>
  );
}

function Participants({ ride, busy, onRemove }) {
  const meet = ride.meet && (
    <div className="point-group">
      <h4>{ride.meet.point}, {timeOnly(ride.meet.at)} · {ride.meet.expected} expected</h4>
      {ride.meet.direct.length > 0 && <><p className="panel-copy">Coming straight there</p>
        <PeopleList ride={ride} people={ride.meet.direct.map((p, i) => [p, i + 1])} busy={busy} onRemove={onRemove} /></>}
    </div>
  );
  const riders = !ride.participants.length ? <p className="panel-copy">No one yet. Be the first!</p> : <RiderGroups ride={ride} busy={busy} onRemove={onRemove} />;
  return <>{riders}{meet}</>;
}

function RiderGroups({ ride, busy, onRemove }) {
  if (!ride.meeting_point_2) return <PeopleList ride={ride} people={ride.participants.map((p, i) => [p, i + 1])} busy={busy} onRemove={onRemove} />;
  // Grouped by where people join, numbered straight through (as in the WhatsApp post).
  const groups = [1, 2].map((n) => ride.participants.filter((p) => (p.join_point === 2 ? 2 : 1) === n));
  let count = 0;
  return groups.map((people, g) => (
    <div key={g} className="point-group">
      <h4>{pointLabel(ride, g + 1)} ({people.length})</h4>
      {people.length ? <PeopleList ride={ride} people={people.map((p) => [p, ++count])} busy={busy} onRemove={onRemove} start={count - people.length + 1} /> : <p className="panel-copy">No one yet.</p>}
    </div>
  ));
}

function PeopleList({ ride, people, busy, onRemove, start = 1 }) {
  const [confirm, setConfirm] = useState(null);
  return (
    <ol className="people" start={start}>
      {people.map(([p, n], i) => (
        <li key={p.id || `${i}-${p.name}`} className={p.is_you ? "you" : ""}>
          <span className="num">{n}</span>
          <span className="who">{p.name}{p.guests > 0 && ` +${p.guests}`}{p.is_you && <em> (you)</em>}{ride.viewer.admin && p.kind === "guest" && <small className="tag">guest</small>}{ride.viewer.admin && (p.no_show ? <small className="tag tag-out">no-show</small> : <NoShowBadge count={p.no_shows} />)}</span>
          {ride.viewer.admin && onRemove && ride.joining_open && (confirm === p.id
            ? <span className="confirm-inline"><button type="button" className="small-button" disabled={busy} onClick={() => { setConfirm(null); onRemove(p); }}>Remove</button><button type="button" className="text-button" onClick={() => setConfirm(null)}>Keep</button></span>
            : <button type="button" className="text-button remove" aria-label={`Remove ${p.name}`} onClick={() => setConfirm(p.id)}>✕</button>)}
        </li>
      ))}
    </ol>
  );
}

const HISTORY = {
  created_published: "Created and published", created_draft: "Saved as draft", published: "Published", unpublished: "Unpublished",
  cancelled: "Cancelled", edited: "Edited", participant_removed: "Removed a participant",
  marked_no_show: "Marked a no-show", unmarked_no_show: "Undid a no-show", partner_added: "Shared with"
};
function History({ items }) {
  if (!items?.length) return null;
  return (
    <details className="history"><summary>Change history</summary>
      <ul>{items.map((h, i) => <li key={i}><b>{HISTORY[h.action] || h.action}</b>{h.metadata?.name ? `: ${h.metadata.name}` : ""}{h.metadata?.fields ? ` (${h.metadata.fields.join(", ").replace(/_/g, " ")})` : ""}{h.metadata?.reason ? `: ${h.metadata.reason}` : ""}<small>{h.actor_type === "whatsapp" ? `${h.actor_name || "Admin"} via WhatsApp` : h.actor_name || ""} · {when(h.created_at)}</small></li>)}</ul>
    </details>
  );
}

const ShareIcon = () => <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 15V3M7.5 7.5 12 3l4.5 4.5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" /></svg>;
const Tick = () => <svg aria-hidden="true" width="26" height="26" viewBox="0 0 26 26" fill="none"><circle cx="13" cy="13" r="13" fill="#0b6b52" /><path d="m7.5 13.4 3.7 3.7 7.3-7.6" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" /></svg>;
const Fact = ({ k, map, children }) => <div><dt>{k}</dt><dd>{children}</dd>{map && <a href={map} target="_blank" rel="noreferrer" aria-label={`${k} on the map`}>Map</a>}</div>;

/** "You, Kavya and 11 more", for the panel under the headline. */
function goingNames(ride) {
  const names = ride.participants.filter((p) => !p.is_you).map((p) => firstName(p.name));
  if (ride.my_rsvp) names.unshift("You");
  if (!names.length) return ride.joining_open && ride.status === "published" ? "Be the first" : "";
  const first = names.slice(0, 2), more = names.length - first.length;
  return more ? `${first.join(", ")} and ${more} more` : first.join(" and ");
}

const calendarStamp = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, "");
/** Apple devices open the calendar file; everywhere else Google Calendar opens with it filled in. */
function CalendarLink({ ride, point }) {
  const meet = point === 3 && ride.meet;
  const mid = !meet && point === 2 && ride.meeting_point_2;
  const apple = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent);
  const start = new Date(meet ? ride.meet.at : mid ? ride.meeting_at_2 : ride.starts_at).getTime();
  const href = apple
    ? `/api/r/${ride.code}/calendar.ics${meet ? "?point=3" : mid ? "?point=2" : ""}`
    : `https://calendar.google.com/calendar/render?${new URLSearchParams({ action: "TEMPLATE", text: ride.title, dates: `${calendarStamp(start)}/${calendarStamp(start + 2 * 3600000)}`, location: meet ? ride.meet.point : mid ? ride.meeting_point_2 : ride.meeting_point, details: `${ride.club.name}\n${rideUrl(ride.code)}` })}`;
  return <a className="button-link secondary-button" href={href} {...(apple ? {} : { target: "_blank", rel: "noopener noreferrer" })}>Add to calendar</a>;
}

/** True when the site has been updated since this page was opened. */
async function newerBuild() {
  const html = await (await fetch("/", { cache: "no-store" })).text();
  const latest = html.match(/assets\/index-[^"']+\.js/)?.[0];
  const mine = [...document.scripts].map((el) => el.src).find((src) => /\/assets\/index-/.test(src));
  return Boolean(latest && mine && !mine.endsWith(latest));
}

/** The join choices to show: what this person already picked, or a sensible start (the start place, or only the meet-up once the start has closed). */
function whereFrom(ride, current) {
  const m = ride.my_rsvp;
  if (m) return { joinPoint: m.riding === false ? 0 : m.join_point || 1, atMeet: Boolean(m.at_meet), guests: m.guests || 0 };
  if (ride.meet && (!ride.riding_open || ride.is_full)) return { joinPoint: 0, atMeet: true, guests: current.guests || 0 };
  return { joinPoint: current.joinPoint || 1, atMeet: current.atMeet && Boolean(ride.meet), guests: current.guests || 0 };
}

export function RidePage({ code }) {
  const [ride, setRide] = useState(null);
  const [state, setState] = useState("loading");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [flash, setFlash] = useState("");
  const [where, setWhere] = useState({ joinPoint: 1, atMeet: false, guests: 0 });
  const joinPoint = where.joinPoint;
  const [recap, setRecap] = useState(false);
  const [copied, setCopied] = useState(false);

  async function load() {
    try { const r = (await api(`/api/r/${code}`)).ride; setRide(r); setWhere((w) => whereFrom(r, w)); setState("ready"); }
    catch (err) { setState(err.status === 404 ? "missing" : "error"); setError(err.message); }
  }
  useEffect(() => { load(); }, [code]);
  // Keep the list fresh while the page is open.
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState !== "visible" || picking || editing) return;
      load();
      // A page left open through an update picks up the new version by itself.
      newerBuild().then((newer) => { if (newer) window.location.reload(); }).catch(() => {});
    }, 20000);
    return () => clearInterval(t);
  }, [code, picking, editing]);

  async function rsvp(body) {
    setBusy(true); setError(""); setFlash("");
    try {
      if (body.status === "going") body = { ...rsvpExtra(ride, where), ...body };
      const { point_only, ...send } = body;
      const data = await api(`/api/r/${code}/rsvp`, { method: "PUT", body: JSON.stringify(send) });
      setRide(data.ride); setPicking(false);
      setFlash(body.status === "cancelled" ? "Done. You've been taken off the list."
        : body.point_only ? (data.ride.meet ? "Got it. ✓" : `Got it. You'll join at ${body.join_point === 2 ? data.ride.meeting_point_2 : data.ride.meeting_point}. ✓`)
        : `Hi ${firstName(data.ride.my_rsvp?.name)} 👋 You're in!`);
    } catch (err) {
      // This phone isn't remembered (any more): ask for the number.
      if (err.data?.step === "need_phone") { setPicking(true); return; }
      setError(err.message); if (err.status === 409) load();
    }
    finally { setBusy(false); }
  }
  const joined = (r) => { setRide(r); setPicking(false); setError(""); setFlash(`Hi ${firstName(r.my_rsvp?.name)} 👋 You're in!`); };
  async function shareLink() {
    const link = { title: ride.title, url: rideUrl(ride.code) };
    if (navigator.share) { navigator.share(link).catch(() => {}); return; }
    try { await navigator.clipboard.writeText(link.url); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* no clipboard */ }
  }
  async function adminPatch(body, done) {
    setBusy(true); setError("");
    try { setRide((await api(`/api/clubs/${ride.club.id}/rides/${ride.id}`, { method: "PATCH", body: JSON.stringify(body) })).ride); done?.(); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  async function removeParticipant(p) {
    setBusy(true); setError("");
    try { setRide((await api(`/api/clubs/${ride.club.id}/rides/${ride.id}/participants/${p.id}`, { method: "DELETE" })).ride); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  if (state === "loading") return <Page footer={false}><p className="page-note">Loading…</p></Page>;
  if (state !== "ready") return <Page art={{ people: 0, sky: "night" }}><div className="split"><div className="hero"><h1>Activity not found</h1></div><section className="glass"><p>{state === "missing" ? "This link may be wrong, or the activity hasn't been published yet." : error}</p><button type="button" className="secondary-button" onClick={() => { setState("loading"); load(); }}>Try again</button></section></div></Page>;

  const c = cat(ride);
  const open = ride.status === "published" && ride.joining_open;
  const pct = ride.capacity ? Math.min(100, Math.round((ride.going_count / ride.capacity) * 100)) : null;
  const memberOneTap = ride.viewer.member && !ride.my_rsvp;
  const mine = Boolean(ride.my_rsvp), others = ride.going_count - (mine ? 1 : 0);

  if (editing) return <FormPage heading={`Edit ${c.noun}`} people={ride.going_count} clubId={ride.club.id} clubName={ride.club.name} ride={ride} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); window.scrollTo(0, 0); load(); }} />;
  if (recap && ride.recap) return <RecapPage ride={ride} onClose={() => { setRecap(false); window.scrollTo(0, 0); }} />;

  return (
    <Page className="ride" name={ride.club.name} art={{ people: others, joined: mine, sky: skyAt(ride.starts_at) }}
      right={ride.status === "published" && <button type="button" className={copied ? "secondary-button small-button" : "secondary-button icon-button"} aria-label="Share" onClick={shareLink}>{copied ? "Link copied" : <ShareIcon />}</button>}>
      <div className="split">
        <div className="ride-first">
          <div className="hero">
            <h1>{ride.title}</h1>
            <p className="when"><strong>{[countdown(ride.starts_at), when(ride.starts_at)].filter(Boolean).join(", ")}</strong>
              {(ride.distance_km || ride.pace) && <span>{[ride.distance_km && `${ride.distance_km} km`, paceText(ride.pace, ride.category)].filter(Boolean).join(" at ")}</span>}</p>
          </div>
          <section className="glass">
            {ride.status === "cancelled" && <p className="error">This {c.noun} has been cancelled.{ride.cancel_reason ? ` Reason: ${ride.cancel_reason}` : ""}</p>}
            {ride.status === "draft" && <p className="draft-note">Draft. Only club admins can see this until it's published.</p>}
            <div className="going-head"><strong>{ride.going_count}{ride.capacity ? ` of ${ride.capacity}` : ""} {ride.past ? "joined" : "going"}</strong><small>{goingNames(ride)}</small></div>
            {pct !== null && <div className="meter"><i style={{ width: `${pct}%` }} /></div>}
            {error && <p className="error" role="alert">{error}</p>}
            {open && <div className="ride-actions">
              {ride.meet
                ? (!(ride.is_full && !mine) || ride.meet.open) && <WherePick ride={ride} value={where} disabled={busy}
                    onChange={(next) => { setWhere(next); if (mine && !picking) rsvp({ status: "going", ...rsvpExtra(ride, next), point_only: true }); }} />
                : ride.meeting_point_2 && !(ride.is_full && !mine) && <JoinPoint ride={ride} value={joinPoint} disabled={busy}
                    onChange={(n) => { setWhere((w) => ({ ...w, joinPoint: n })); if (mine && !picking) rsvp({ status: "going", join_point: n, point_only: true }); }} />}
              {mine ? <>
                <p className="you-in" role="status"><Tick />{flash || `You're in, ${firstName(ride.my_rsvp.name)}!`}</p>
                {ride.meet?.open && !picking && !(where.atMeet || where.joinPoint === 0) &&
                  <button type="button" className="secondary-button" disabled={busy} onClick={() => { const next = { ...where, atMeet: true }; setWhere(next); rsvp({ status: "going", ...rsvpExtra(ride, next), point_only: true }); }}>+ Add family or friends to {ride.meet.point}</button>}
                {picking
                  ? <JoinBox code={code} clubName={ride.club.name} extra={rsvpExtra(ride, where)} onJoined={joined} onClose={() => setPicking(false)} />
                  : <>
                      <div className="pair">
                        <CalendarLink ride={ride} point={ride.my_rsvp.riding === false ? 3 : ride.my_rsvp.join_point} />
                        <button type="button" className="secondary-button" disabled={busy} onClick={() => rsvp({ status: "cancelled" })}>Can't make it</button>
                      </div>
                      {!ride.viewer.member && <p className="panel-copy known-as">Joined as {ride.my_rsvp.name}. <button type="button" className="text-button" disabled={busy} onClick={() => { setPicking(true); setFlash(""); }}>Not you?</button></p>}
                    </>}
              </> : <>
                {flash && <p className="success-note" role="status">{flash}</p>}
                {ride.is_full && !ride.meet?.open ? <button type="button" className="big-button" disabled>Full</button>
                  : picking ? <JoinBox code={code} clubName={ride.club.name} extra={rsvpExtra(ride, where)} onJoined={joined} onClose={() => setPicking(false)} />
                  : <>
                      <button type="button" className="big-button glow" disabled={busy} onClick={() => { api(`/api/r/${code}/step`, { method: "POST", body: JSON.stringify({ step: "m_tapped" }) }).catch(() => {}); return memberOneTap || ride.viewer.known_as ? rsvp({ status: "going" }) : setPicking(true); }}>{busy ? "Saving…" : "I'M IN"}</button>
                      {ride.viewer.known_as && <p className="panel-copy known-as">Joining as {ride.viewer.known_as}. <button type="button" className="text-button" onClick={() => setPicking(true)}>Not you?</button></p>}
                    </>}
              </>}
            </div>}
            {ride.status === "published" && !ride.joining_open && <p className="panel-copy">{ride.past ? "This one is over." : "This one has started. Joining is closed."}</p>}
            {ride.status === "published" && ride.recap?.came > 0 && !ride.joining_open && <button type="button" className="primary-button" onClick={() => setRecap(true)}>Make the recap card</button>}
          </section>
        </div>

        <div className="stack ride-more">
          {ride.poster_url && <a href={ride.poster_url} target="_blank" rel="noreferrer"><img className="ride-poster" src={ride.poster_url} alt={`Poster for ${ride.title}`} /></a>}
          <dl className="pane ride-meta">
            <Fact k="Meet" map={ride.map_url}>{pointLabel(ride, 1)}</Fact>
            {ride.meeting_point_2 && <Fact k="Midway" map={ride.map_url_2}>{pointLabel(ride, 2)}</Fact>}
            {ride.meet && <Fact k="Family & friends" map={ride.meet.map_url}>{ride.meet.point}, {timeOnly(ride.meet.at)}</Fact>}
            {ride.destination_map_url && <Fact k="Going to" map={ride.destination_map_url}>Destination</Fact>}
            {bikeText(ride) && <Fact k="Bike">{bikeText(ride)}</Fact>}
            {variantText(ride) && <Fact k={VARIANTS[ride.category].label}>{variantText(ride)}</Fact>}
            <Fact k="Organiser">{ride.club.name}</Fact>
            {ride.organiser && <Fact k="Lead">{ride.organiser.name}</Fact>}
            {ride.notes && <Fact k="Notes"><span className="ride-notes">{ride.notes}</span></Fact>}
          </dl>
          <section className="pane">
            {ride.viewer.admin && ride.absent?.open
              ? <NoShowMarker ride={ride} onChange={setRide} />
              : <Participants ride={ride} busy={busy} onRemove={removeParticipant} />}
          </section>
          {ride.media && <section className="pane"><MediaBlock code={code} title={ride.title} initial={ride.media} peek /></section>}
          {/* Sell PaceUp to athletes once they're in (or joining is over); never to the club's own admins. */}
          {!ride.viewer.admin && ride.status !== "draft" && (mine || !ride.joining_open) && <ActivityPitch />}
          {!ride.viewer.admin && ride.started && new URLSearchParams(window.location.search).has("absent") &&
            <p className="pane panel-copy"><span><a href={`/?next=${encodeURIComponent(`/r/${code}?absent`)}`}>Sign in as a club admin</a> to mark who didn't turn up.</span></p>}

          {ride.viewer.admin && ride.status !== "cancelled" && <section className="pane admin-tools">
            <h2>Admin tools</h2>
            {ride.status === "published" && open && <ShareButtons ride={ride} />}
            <div className="tool-row">
              {!ride.started && <button type="button" className="secondary-button small-button" onClick={() => setEditing(true)}>Edit details</button>}
              {ride.status === "draft" && <button type="button" className="small-button" disabled={busy} onClick={() => adminPatch({ status: "published" })}>Publish</button>}
              {ride.status === "published" && ride.going_count === 0 && !ride.started && <button type="button" className="secondary-button small-button" disabled={busy} onClick={() => adminPatch({ status: "draft" })}>Unpublish</button>}
            </div>
            {ride.status === "published" && !ride.started && (confirmCancel
              ? <div className="confirm-row cancel-confirm"><span>Cancel this {c.noun} for everyone?{ride.going_count ? ` ${ride.going_count} going will see it's cancelled.` : ""}</span>
                  <input className="cancel-reason" type="text" maxLength={120} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} placeholder="Reason (optional), e.g. Rain forecast" aria-label="Reason" />
                  <button type="button" className="danger" disabled={busy} onClick={() => adminPatch({ status: "cancelled", cancel_reason: cancelReason.trim() || null }, () => setConfirmCancel(false))}>Yes, cancel</button><button type="button" className="secondary-button" onClick={() => { setConfirmCancel(false); setCancelReason(""); }}>Keep it</button></div>
              : <button type="button" className="text-button danger" onClick={() => setConfirmCancel(true)}>Cancel this {c.noun}</button>)}
            <History items={ride.history} />
          </section>}
          {ride.viewer.admin && ride.status === "cancelled" && <section className="pane"><History items={ride.history} /></section>}
        </div>
      </div>
    </Page>
  );
}
