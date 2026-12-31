// The link one club sends another: "post our activity in your WhatsApp groups".
// A club on PaceUp ticks its own groups; its own number posts there, its name as organiser,
// and everyone joins the same list. A club not on PaceUp yet is asked to join (free).
import { useEffect, useState } from "react";
import { api, GroupPicker } from "./Rides.jsx";

const when = (iso) => `${new Date(iso).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}, ${new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true })}`;

export function PartnerPage({ code }) {
  const [share, setShare] = useState(null);
  const [error, setError] = useState("");
  const [clubId, setClubId] = useState("");
  const [picked, setPicked] = useState([]);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(0);

  useEffect(() => {
    api(`/api/co/${code}`).then((d) => {
      setShare(d.share);
      const first = d.share.clubs?.find((c) => c.can_post) || d.share.clubs?.[0];
      if (first) { setClubId(first.id); setPicked(first.posted); }
    }).catch((err) => setError(err.message));
  }, [code]);

  const club = share?.clubs?.find((c) => c.id === clubId);
  function pickClub(id) { setClubId(id); setPicked(share.clubs.find((c) => c.id === id)?.posted || []); setError(""); }

  async function post(event) {
    event.preventDefault();
    if (!picked.length) { setError("Tick at least one group."); return; }
    setBusy(true); setError("");
    try {
      const d = await api(`/api/co/${code}`, { method: "POST", body: JSON.stringify({ club_id: clubId, groups: picked }) });
      setShare(d.share); setPicked(d.share.clubs.find((c) => c.id === clubId)?.posted || picked); setDone(d.added || -1);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  const a = share?.activity;
  const next = `/?next=${encodeURIComponent(`/co/${code}`)}`;
  let body;
  if (!share && !error) body = <p className="empty-state">Loading…</p>;
  else if (!share) body = <><h2>Hmm</h2><p className="panel-copy">{error}</p></>;
  else {
    const head = <>
      <p className="eyebrow">FROM {share.host.toUpperCase()}</p>
      <h2>{a.title}</h2>
      <p className="panel-copy partner-when">{when(a.starts_at)} · 📍 {a.meeting_point}</p>
    </>;
    const join = <>
      <a className="button-link secondary-button" href="/start">Not on PaceUp? Join free</a>
      <p className="partner-small">Free for clubs, for life.</p>
    </>;
    if (share.state !== "open") body = <>{head}<p className="panel-copy">{share.state === "cancelled" ? "This one was cancelled." : "This one has started, so it can't be shared now."}</p></>;
    else if (!share.signed_in) body = <>{head}
      <p className="partner-ask">Post it in your club's WhatsApp groups. Everyone joins one list.</p>
      <a className="button-link primary-button" href={next}>Sign in to post</a>
      {join}
    </>;
    else if (done) body = <>{head}
      <div className="join-note join-ok"><strong>Done 🙌</strong><span>{club?.name}'s number posts it shortly and keeps the list updated.</span></div>
      <a className="button-link secondary-button" href={`/r/${a.code}`}>See the activity</a>
    </>;
    else if (!share.clubs.length) body = <>{head}
      <p className="panel-copy">{share.used_by ? `${share.used_by} already used this link. Ask ${share.host} for a new one.`
        : share.is_host ? "This is your club's activity. Send this link to another club's admin." : "Only a club's admins can post it in the club's groups."}</p>
      {!share.used_by && !share.is_host && join}
    </>;
    else body = <>{head}
      <form className="create-form partner-form" onSubmit={post}>
        {share.clubs.length > 1 && <><label htmlFor="co-club">Your club</label>
          <select id="co-club" value={clubId} onChange={(e) => pickClub(e.target.value)}>{share.clubs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></>}
        {club && !club.can_post
          ? <><p className="panel-copy">{club.name}'s WhatsApp isn't linked to PaceUp yet. Link it, then open this link again.</p><a className="button-link secondary-button" href="/">Go to my club</a></>
          : club && <>
            <GroupPicker groups={club.groups} value={picked} onChange={setPicked} locked={club.posted.map((g) => g.jid)} clubName={club.name} />
            <p className="partner-small">Posted from {club.name}'s own number.</p>
            {error && <p className="error" role="alert">{error}</p>}
            {(() => { const fresh = picked.filter((g) => !club.posted.some((p) => p.jid === g.jid)).length; return (
              <button type="submit" disabled={busy}>{busy ? "Posting…" : club.posted.length && !fresh ? "Save" : `Post in ${fresh} ${fresh === 1 ? "group" : "groups"}`}</button>); })()}
          </>}
      </form>
    </>;
  }

  return (
    <main className="page-shell ride-shell">
      <nav className="topbar"><a className="wordmark" href="/" aria-label="PaceUp home"><span className="mark">P</span> paceup</a><span className="topbar-note">{share?.host.toUpperCase() || ""}</span></nav>
      <section className="workspace ride-card partner-page">{body}</section>
      <footer><span>PACEUP <em className="endorse">by <a href="https://nobrand.in" target="_blank" rel="noopener noreferrer">Nobrand Global</a>®</em></span><span>Built for every kind of active community.</span></footer>
    </main>
  );
}
