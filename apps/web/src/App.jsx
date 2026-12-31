import SuperAdmin from "./SuperAdmin.jsx";
import { ClubRides, RidePage } from "./Rides.jsx";
import { PhotosPage } from "./Media.jsx";
import { WhatsAppPanel, LinkStrip } from "./WhatsApp.jsx";
import { RosterPanel, MembersCard } from "./Roster.jsx";
import { PhoneAuth, AddPhone, ForgotPassword, phoneText } from "./Auth.jsx";
import { PeoplePanel } from "./People.jsx";
import { ResetPage } from "./PasswordReset.jsx";
import { StartPage, SignupPage } from "./Start.jsx";
import AlertsCard from "./AlertsCard.jsx";
import { HomePitch, TryIt, CLUBS_ON_PACEUP } from "./Pitch.jsx";
import { MostRegular } from "./Regulars.jsx";
import { Page, Endorse } from "./Shell.jsx";
import { JoinRequestPage } from "./JoinRequest.jsx";
import { PartnerPage } from "./Partner.jsx";
import { useCallback, useEffect, useState } from "react";

/** "#connect" is where the set-up links land: the WhatsApp step, on the Club tab. */
const pageFromHash = () => ({ "#people": "people", "#members": "members", "#club": "club", "#connect": "club" }[window.location.hash] || "home");
const DEMO_GOING = 24;

const emptyForm = { name: "", email: "", password: "" };

export default function App() {
  if (window.location.pathname === "/superadmin") return <SuperAdmin />;
  const photosMatch = window.location.pathname.match(/^\/r\/([A-Za-z0-9_-]{6,16})\/photos\/?$/);
  if (photosMatch) return <PhotosPage code={photosMatch[1]} />;
  const rideMatch = window.location.pathname.match(/^\/r\/([A-Za-z0-9_-]{6,16})$/);
  if (rideMatch) return <RidePage code={rideMatch[1]} />;
  const joinMatch = window.location.pathname.match(/^\/m\/([A-Za-z0-9_-]{8,20})$/);
  if (joinMatch) return <JoinRequestPage code={joinMatch[1]} />;
  const partnerMatch = window.location.pathname.match(/^\/co\/([A-Za-z0-9_-]{8,20})$/);
  if (partnerMatch) return <PartnerPage code={partnerMatch[1]} />;
  const resetMatch = window.location.pathname.match(/^\/reset\/([A-Za-z0-9_-]{20,200})$/);
  if (resetMatch) return <ResetPage token={resetMatch[1]} />;
  const startMatch = window.location.pathname.match(/^\/start\/([A-Za-z0-9_-]{20,100})$/);
  if (startMatch) return <StartPage token={startMatch[1]} />;
  if (/^\/start\/?$/.test(window.location.pathname)) return <SignupPage />;
  const [user, setUser] = useState(null);
  const [clubs, setClubs] = useState([]);
  const [mode, setMode] = useState("login");
  const [form, setForm] = useState(emptyForm);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [selectedClub, setSelectedClub] = useState("");
  // Only the PaceUp Admin gets a way into the PaceUp Admin console from the dashboard.
  const [isSuper, setIsSuper] = useState(false);
  useEffect(() => {
    if (!user?.id) { setIsSuper(false); return; }
    fetch("/api/auth/me", { credentials: "include" }).then((r) => (r.ok ? r.json() : null)).then((d) => setIsSuper(Boolean(d?.user?.super_admin))).catch(() => {});
  }, [user?.id]);
  // Three tabs, one per address, so Back works: activities, #people (with the member list at #members), #club.
  const [page, setPage] = useState(pageFromHash);
  useEffect(() => {
    const onHash = () => { setPage(pageFromHash()); setNotice(""); setError(""); window.scrollTo(0, 0); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  // Signed-out home: the sign-in panel opens over the sample activity.
  const [signIn, setSignIn] = useState(() => Boolean(new URLSearchParams(window.location.search).get("next")) || window.location.pathname.startsWith("/invite/"));
  const [demoIn, setDemoIn] = useState(false);
  const [clubName, setClubName] = useState("");
  const [editingName, setEditingName] = useState(false);
  const [members, setMembers] = useState([]);
  const [invitations, setInvitations] = useState([]);
  const [notice, setNotice] = useState("");
  const [inviteToken, setInviteToken] = useState("");
  const [forgot, setForgot] = useState(false);
  const [useEmail, setUseEmail] = useState(false);

  async function loadSession() {
    try {
      const response = await fetch("/api/auth/me", { credentials: "include" });
      if (response.ok) {
        if (returnToNext()) return;
        const data = await response.json();
        setUser(data.user);
        setClubs(data.clubs);
        // Just set up a club at /start: open that club.
        const wanted = new URLSearchParams(window.location.search).get("club");
        if (data.clubs.length) setSelectedClub(data.clubs.find((c) => c.id === wanted)?.id || data.clubs[0].id);
      }
    } catch {
      setError("Can't reach PaceUp. Check that the development server is running.");
    } finally {
      setLoading(false);
    }
  }
  // After signing in from a ride link, go back to that ride.
  function returnToNext() {
    const next = new URLSearchParams(window.location.search).get("next");
    if (next && /^\/r\/[A-Za-z0-9_-]{6,16}(\?absent)?$/.test(next)) { window.location.href = next; return true; }
    // Signed in from an "Add them" link: back to it.
    if (next && /^\/m\/[A-Za-z0-9_-]{8,20}$/.test(next)) { window.location.href = next; return true; }
    // Signed in from a "post it in your groups" link: back to it.
    if (next && /^\/co\/[A-Za-z0-9_-]{8,20}$/.test(next)) { window.location.href = next; return true; }
    // Signed in from the club set-up page: back to it.
    if (next && /^\/start(\?(club|from)=[A-Za-z0-9._~%-]{1,200}(&(club|from)=[A-Za-z0-9._~%-]{1,200})?)?$/.test(next)) { window.location.href = next; return true; }
    return false;
  }
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("next")) setMode("login");
    const match = window.location.pathname.match(/^\/invite\/([^/]+)$/);
    if (match) setInviteToken(match[1]);
    loadSession();
  }, []);

  async function loadClubData(clubId) {
    if (!clubId) return;
    const selected = clubs.find((item) => item.id === clubId);
    if (!selected || !["owner", "admin"].includes(selected.role)) { setMembers([]); setInvitations([]); return; }
    const [membersResponse, invitesResponse] = await Promise.all([
      fetch(`/api/clubs/${clubId}/members`, { credentials: "include" }),
      fetch(`/api/clubs/${clubId}/invitations`, { credentials: "include" })
    ]);
    if (membersResponse.ok) setMembers((await membersResponse.json()).members);
    if (invitesResponse.ok) setInvitations((await invitesResponse.json()).invitations);
    const club = clubs.find((item) => item.id === clubId);
    if (club) setClubName(club.name);
    setEditingName(false);
  }
  useEffect(() => { if (user && selectedClub) loadClubData(selectedClub); }, [user, selectedClub]);

  // On a phone the sign-in panel opens below the headline: bring it into view.
  const showPanel = useCallback((el) => { if (el && !window.matchMedia("(min-width: 900px)").matches) el.scrollIntoView({ behavior: "smooth", block: "end" }); }, []);

  function update(field, value) { setForm((current) => ({ ...current, [field]: value })); }

  async function handleSubmit(event) {
    event.preventDefault(); setError(""); setSaving(true);
    try {
      const response = await fetch(mode === "register" ? "/api/auth/register" : "/api/auth/login", {
        method: "POST", credentials: "include",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...form, ...(mode === "register" && inviteToken ? { inviteToken } : {}) })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Something went wrong.");
      if (returnToNext()) return;
      setUser(data.user); setClubs(data.clubs); setSelectedClub(data.clubs[0]?.id || ""); setForm(emptyForm);
      if (mode === "register" && inviteToken) {
        // Registering through an invitation joins the club in the same step.
        window.history.replaceState({}, "", "/"); setInviteToken(""); setNotice("Account created and invitation accepted.");
      }
    } catch (err) { setError(err.message); }
    finally { setSaving(false); }
  }

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
    setUser(null); setClubs([]); setMembers([]); setInvitations([]); setMode("login");
  }

  async function saveClub(event) {
    event.preventDefault(); setNotice(""); setError("");
    try {
      const response = await fetch(`/api/clubs/${selectedClub}`, {
        method: "PATCH", credentials: "include",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: clubName })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not update club.");
      setClubs((current) => current.map((club) => club.id === selectedClub ? { ...club, ...data.club } : club));
      setNotice("Club name saved."); setEditingName(false);
    } catch (err) { setError(err.message); }
  }

  async function acceptInvite() {
    setError(""); setNotice("");
    try {
      const response = await fetch("/api/invitations/accept", {
        method: "POST", credentials: "include",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: inviteToken })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not accept invitation.");
      window.history.replaceState({}, "", "/");
      setInviteToken(""); setClubs(data.clubs); setSelectedClub(data.clubs.at(-1)?.id || "");
      setNotice("Invitation accepted. The club is now in your list.");
    } catch (err) { setError(err.message); }
  }

  if (loading) return <Page footer={false}><p className="page-note">Loading…</p></Page>;

  if (!user) return (
    <Page className="home" footer={false} art={{ people: DEMO_GOING, joined: demoIn && !signIn, sunX: 0.7, horizon: 0.5, sunXTall: 0.66, horizonTall: 0.58 }}
      right={!inviteToken && <button type="button" className="secondary-button small-button" aria-expanded={signIn} onClick={() => setSignIn((v) => !v)}>{signIn ? "Close" : "Sign in"}</button>}>
      <div className="home-body">
        <HomePitch />
        <div className="home-end">
          <p className="home-facts">{CLUBS_ON_PACEUP} clubs across India<br /><Endorse /></p>
          {!signIn ? <TryIt going={DEMO_GOING} joined={demoIn} onToggle={() => setDemoIn((v) => !v)} /> : <section className="glass home-panel" ref={showPanel}>
            <h2>{inviteToken ? "You have an invitation" : mode === "register" ? "Create your account" : "Club owners and admins"}</h2>
          {!useEmail ? <>
            <PhoneAuth key={mode} mode={mode} inviteToken={inviteToken} onDone={(data) => {
              if (returnToNext()) return;
              setUser(data.user); setClubs(data.clubs); setSelectedClub(data.clubs[0]?.id || "");
              if (inviteToken) { window.history.replaceState({}, "", "/"); setInviteToken(""); setNotice("Welcome! You've joined the club."); }
            }} />
            <p className="auth-switch"><button type="button" className="text-button" onClick={() => { setUseEmail(true); setError(""); }}>Use email and password instead</button></p>
          </> : mode === "login" && forgot ? <ForgotPassword onBack={() => setForgot(false)} onDone={(data) => {
            if (returnToNext()) return;
            setUser(data.user); setClubs(data.clubs); setSelectedClub(data.clubs[0]?.id || ""); setForgot(false); setNotice("Password updated. You're signed in.");
          }} /> : <>
          <form className="create-form" onSubmit={handleSubmit}>
            {mode === "register" && <><label htmlFor="name">Your name</label><input id="name" value={form.name} onChange={(e) => update("name", e.target.value)} placeholder="Full name" minLength={2} maxLength={80} autoComplete="name" required /></>}
            <label htmlFor="email">Email address</label><input id="email" type="email" value={form.email} onChange={(e) => update("email", e.target.value)} placeholder="you@example.com" autoComplete="email" required />
            <label htmlFor="password">Password</label><input id="password" type="password" value={form.password} onChange={(e) => update("password", e.target.value)} placeholder={mode === "register" ? "At least 10 characters" : "Your password"} minLength={mode === "register" ? 10 : undefined} maxLength={128} autoComplete={mode === "register" ? "new-password" : "current-password"} required />
            {error && <p className="error" role="alert">{error}</p>}
            <button className="primary-button" type="submit" disabled={saving}>{saving ? "Please wait…" : mode === "register" ? "Create account" : "Sign in"}</button>
          </form>
          <p className="auth-switch"><button type="button" className="text-button" onClick={() => setUseEmail(false)}>Use mobile number instead</button></p>
          {mode === "login" && !forgot && <p className="auth-switch"><button type="button" className="text-button" onClick={() => setForgot(true)}>Forgot password?</button></p>}
          </>}
          <p className="auth-switch">{mode === "register" ? "Already have an account?" : "New to PaceUp?"} <button type="button" className="text-button" onClick={() => { setMode(mode === "register" ? "login" : "register"); setError(""); }}>{mode === "register" ? "Sign in" : "Create an account"}</button></p>
            {!inviteToken && <p className="panel-copy auth-switch">Joining an activity? No sign-in needed. Just tap its link in WhatsApp.</p>}
          </section>}
        </div>
      </div>
    </Page>
  );

  const club = clubs.find((item) => item.id === selectedClub);
  const clubAdmin = ["owner", "admin"].includes(club?.role), clubOwner = isSuper || club?.role === "owner";
  const tab = page === "members" ? "people" : page;
  const shown = !clubAdmin && tab === "people" ? "home" : tab;
  const brand = clubs.length > 1
    ? <div className="brand-switch"><a className="brand" href="/" aria-label="PaceUp home"><span className="mark" aria-hidden="true">P</span></a><select className="club-switch" aria-label="Choose a club" value={selectedClub} onChange={(e) => setSelectedClub(e.target.value)}>{clubs.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
    : null;
  const alerts = (isSuper || clubs.some((item) => ["owner", "admin"].includes(item.role))) && <AlertsCard key={user.id} isSuper={isSuper} />;
  const notes = <>
    {inviteToken && <section className="pane"><h2>You've been invited to a PaceUp club</h2><button type="button" onClick={acceptInvite}>Accept invitation</button></section>}
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p className="success-note" role="status">{notice}</p>}
  </>;
  const tabs = <nav className="tabbar" aria-label="Main">
    {[["home", "#", "Activities"], ...(clubAdmin ? [["people", "#people", "People"]] : []), ["club", "#club", "Club"]].map(([key, href, label]) => <a key={key} href={href} aria-current={shown === key ? "page" : undefined}>{label}</a>)}
  </nav>;

  if (club && shown === "home") return <ClubRides club={club} brand={brand} top={notes} tabs={tabs} below={alerts} strip={clubAdmin && <LinkStrip clubId={selectedClub} />} />;

  if (club && shown === "people") return (
    <Page className="dash" left={brand} name={club.name} art={{ people: 30, sky: "dusk", sunX: 0.3, sunXTall: 0.4 }}>
      <div className="split">
        <div className="hero"><h1>{page === "members" ? "Member list" : "Your people"}</h1></div>
        <div className="stack">
          {notes}
          {page === "members" ? <RosterPanel clubId={selectedClub} onBack={() => { window.location.hash = "people"; }} /> : <>
            <MostRegular club={club} />
            <MembersCard clubId={selectedClub} onOpen={() => { window.location.hash = "members"; }} />
            <PeoplePanel clubId={selectedClub} members={members} me={user.id} isOwner={clubOwner} onChange={() => loadClubData(selectedClub)} />
          </>}
        </div>
      </div>
      {tabs}
    </Page>
  );

  return (
    <Page className="dash" left={brand} name={club?.name} art={{ people: 20, sky: "night", sunX: 0.3, sunXTall: 0.36 }}>
      <div className="split">
        <div className="hero"><h1>{club ? club.name : `Welcome, ${user.name.split(" ")[0]}`}</h1></div>
        <div className="stack">
          {notes}
          {/* No club yet: offer to bring one (signup at /start skips name and number when signed in). */}
          {!club && <section className="glass"><p>You're not in a club yet.</p><a className="button-link primary-button" href="/start">Bring your club to PaceUp</a><p className="panel-copy">Joining one? Ask its admin for the invite link.</p></section>}
          {clubAdmin && <WhatsAppPanel clubId={selectedClub} />}
          {!user.phone && <AddPhone onAdded={(u) => setUser(u)} />}
          {clubAdmin && editingName && clubOwner && <form className="pane inline-form" onSubmit={saveClub}><div className="field-grow"><label htmlFor="club-name">Club name</label><input id="club-name" value={clubName} onChange={(e) => setClubName(e.target.value)} maxLength={80} minLength={2} required autoFocus /></div><div className="pair"><button type="submit">Save</button><button type="button" className="secondary-button" onClick={() => { setClubName(club.name); setEditingName(false); setError(""); }}>Cancel</button></div></form>}
          {alerts}
          <section className="pane settings">
            {clubAdmin && clubOwner && !editingName && <button type="button" onClick={() => { setNotice(""); setEditingName(true); }}><span>Club name</span><small>Edit</small></button>}
            {isSuper && <a href="/superadmin"><span>PaceUp Admin</span><small>Open</small></a>}
            <button type="button" onClick={logout}><span>Sign out</span><small>{user.phone ? phoneText(user.phone) : user.email}</small></button>
          </section>
        </div>
      </div>
      {club && tabs}
    </Page>
  );
}
