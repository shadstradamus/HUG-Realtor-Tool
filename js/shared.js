/* ============================================================
   Shared listings and the realtor's in-character name.

   Every browser keeps its own records, as before. When shared
   listings are switched on (js/shared-config.js), each saved
   property is also sent to Supabase so every agency sees it on
   the Listings tab and the map. Clients, loans and photo files
   never leave the browser; photo links do.

   Nobody logs in. Each browser gets a hidden ID from Supabase the
   first time it saves, and the database only lets that ID change
   or remove its own listings. The Regional Director can remove any.
   ============================================================ */
const Shared = (function () {
  const CFG = window.HUG_SHARED || {};
  const ON = !!(CFG.url && CFG.key);
  const BASE = ON ? String(CFG.url).replace(/\/+$/, "") : "";
  const K = { profile: "hug.profile", auth: "hug.auth", pushed: "hug.pushed", as: "hug.as" };
  const read = k => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };

  let profile = read(K.profile);
  let auth = read(K.auth);
  let pushed = read(K.pushed) || { owner: null, sigs: {} };
  let acting = read(K.as);   // { device, owner } when this device signed in as a realtor made elsewhere
  let hasPin = null;
  let list = [];
  let roster = [];
  let agencies = [];
  let bans = [];
  let directors = [];   // director: every director's browser ID        // director: everyone banned; others: their own ban, if any
  const bannedMe = () => bans.some(b => b.owner === me());
  let loaded = false, problem = "", busy = false, again = false, timer = null;
  let showing = "mine";

  /* ---------- talking to Supabase ---------- */
  const jsonHeaders = () => ({ apikey: CFG.key, "Content-Type": "application/json" });
  const stamp = a => { if (a && !a.expires_at) a.expires_at = Math.floor(Date.now() / 1000) + (+a.expires_in || 3600); return a; };

  async function session() {
    const now = Date.now() / 1000;
    if (auth && auth.access_token && auth.expires_at - 60 > now) return auth;
    if (auth && auth.refresh_token) {
      const r = await fetch(BASE + "/auth/v1/token?grant_type=refresh_token",
        { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ refresh_token: auth.refresh_token }) });
      if (r.ok) { auth = stamp(await r.json()); write(K.auth, auth); return auth; }
    }
    const r = await fetch(BASE + "/auth/v1/signup", { method: "POST", headers: jsonHeaders(), body: "{}" });
    if (!r.ok) {
      let msg = ""; try { msg = (await r.json()).msg || ""; } catch (e) {}
      throw new Error(/anonymous/i.test(msg) || r.status === 422
        ? "Anonymous sign-ins are switched off in Supabase."
        : "Couldn’t reach the shared listings (" + r.status + ").");
    }
    auth = stamp(await r.json()); write(K.auth, auth);
    return auth;
  }
  const device = () => (auth && auth.user && auth.user.id) || null;
  const me = () => (acting && acting.owner && acting.device === device()) ? acting.owner : device();

  async function api(path, opts) {
    const a = await session();
    const o = opts || {};
    const r = await fetch(BASE + "/rest/v1/" + path, Object.assign({}, o, {
      headers: Object.assign(jsonHeaders(), { Authorization: "Bearer " + a.access_token }, o.headers || {})
    }));
    if (!r.ok) {
      let msg = ""; try { msg = (await r.json()).message || ""; } catch (e) {}
      throw new Error(msg || "The shared listings answered " + r.status + ".");
    }
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  }

  /* ---------- realtor ID ----------
     Worked out from the in-character name, so the same name gives the same
     ID on any device: initials plus four digits, e.g. HUG-RR-4821. */
  function realtorId(name) {
    const clean = String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (!clean) return "";
    const words = clean.replace(/[^a-z0-9 ]/g, "").split(" ").filter(Boolean);
    const initials = ((words[0] || "x")[0] + (words.length > 1 ? words[words.length - 1][0] : "")).toUpperCase();
    let h = 0x811c9dc5;
    for (let i = 0; i < clean.length; i++) { h ^= clean.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return "HUG-" + initials + "-" + String(h % 10000).padStart(4, "0");
  }
  const myRid = () => (profile && profile.name) ? realtorId(profile.name) : "";

  /* Put this realtor on the roster so their name shows even before they list anything. */
  async function register() {
    if (!ON || !profile || !profile.name) return;
    await session();
    await api("realtors?on_conflict=owner", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ owner: me(), realtor_id: myRid(), name: profile.name.slice(0, 60),
        agency: (profile.agency || "").slice(0, 60), updated_at: new Date().toISOString() })
    });
  }

  /* ---------- what goes out for one property ---------- */
  function payload(p) {
    const f = p.form || {};
    const mods = f.mods || {};
    const features = (S.rules.mods || []).filter(m => m.id !== "rooms" && !(m.requires && !mods[m.requires]))
      .map(m => describeMod(m, mods[m.id])).filter(Boolean).slice(0, 60);
    const photos = (f.photos || []).filter(x => x && x.kind === "url" && x.url).map(x => x.url).slice(0, 12);
    return {
      owner: me(), local_id: String(p.id),
      agent: (profile && profile.name || "").slice(0, 60), agency: (profile && profile.agency || "").slice(0, 60),
      realtor_id: myRid(),
      address: String(p.address || "").slice(0, 120), zone: +p.zone || null, status: p.status || "Draft",
      appraisal: Math.round(+p.appraisal || 0), asking: Math.round(+p.list || 0),
      sold_for: p.soldFor ? Math.round(+p.soldFor) : null,
      sqft: sqftOf(f) || null, rooms: +mods.rooms || null,
      features, photos, updated_at: new Date(p.updated || Date.now()).toISOString(),
      data: fullCopy(p)
    };
  }
  /* The whole property, so it follows the realtor to their other devices. */
  function fullCopy(p) {
    const c = JSON.parse(JSON.stringify(p));
    // uploaded photos travel too, unless they'd make the listing too big to send
    if (c.form && Array.isArray(c.form.photos) && JSON.stringify(c.form.photos).length > 4000000)
      c.form.photos = c.form.photos.filter(x => x && x.kind === "url");
    return c;
  }
  const sigOf = b => JSON.stringify([b.agent, b.agency, b.realtor_id, b.address, b.zone, b.status, b.appraisal, b.asking,
    b.sold_for, b.sqft, b.rooms, b.features, b.photos, b.data]);

  /* Send what changed since last time, and take down what was removed. */
  async function sync() {
    if (!ON || !profile || !profile.name) return;
    if (bannedMe()) return;
    if (busy) { again = true; return; }
    busy = true;
    try {
      await session();
      if (pushed.owner !== me()) pushed = { owner: me(), sigs: {} };
      // removed by the director, or a lifted ban: send everything again
      if (loaded && !list.some(l => l.owner === me())) pushed.sigs = {};
      if (loaded && !roster.some(r => r.owner === me())) pushed.registered = "";
      if (pushed.registered !== myRid() + "|" + profile.agency) {
        await register(); pushed.registered = myRid() + "|" + profile.agency; write(K.pushed, pushed);
      }
      const here = {};
      const out = [];
      S.properties.forEach(p => {
        here[p.id] = true;
        const b = payload(p), s = sigOf(b);
        if (pushed.sigs[p.id] !== s) out.push([p.id, b, s]);
      });
      for (let i = 0; i < out.length; i += 50) {
        const chunk = out.slice(i, i + 50);
        await api("listings?on_conflict=owner,local_id", {
          method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify(chunk.map(c => c[1]))
        });
        chunk.forEach(c => { pushed.sigs[c[0]] = c[2]; });
        write(K.pushed, pushed);
      }
      const gone = Object.keys(pushed.sigs).filter(id => !here[id]);
      for (const id of gone) {
        await api("listings?owner=eq." + me() + "&local_id=eq." + encodeURIComponent(id), { method: "DELETE" });
        delete pushed.sigs[id];
        write(K.pushed, pushed);
      }
      problem = "";
      if (out.length || gone.length || !loaded) await fetchAll();
    } catch (e) {
      problem = e.message || String(e);
      paintStatus();
    } finally {
      busy = false;
      if (again) { again = false; queue(); }
    }
  }
  function queue() {
    if (!ON) return;
    clearTimeout(timer);
    timer = setTimeout(sync, 1200);
  }

  async function fetchAll() {
    if (!ON) return;
    try {
      const cols = "id,owner,local_id,agent,agency,realtor_id,address,zone,status,appraisal,asking,sold_for,sqft,rooms,features,photos,updated_at";
      list = (await api("listings?select=" + cols + "&order=updated_at.desc&limit=2000")) || [];
      if (me()) {   // full copies only for this realtor's own listings
        const full = (await api("listings?select=local_id,data&owner=eq." + me())) || [];
        const byId = {}; full.forEach(x => { byId[x.local_id] = x.data; });
        list.forEach(l => { if (l.owner === me()) l.data = byId[l.local_id] || null; });
      }
      roster = (await api("realtors?select=*&order=name.asc&limit=1000")) || [];
      agencies = (await api("agencies?select=*&order=name.asc")) || [];
      if (me()) bans = (await api("banned?select=*&order=banned_at.desc")) || [];
      if (MODE === "director" && me()) directors = ((await api("directors?select=user_id")) || []).map(d => d.user_id);
      paintAgencies();
      loaded = true; problem = "";
      pullMine();
    } catch (e) { problem = e.message || String(e); }
    if (showing === "all") renderPortfolio();
    if (S.ui.mode === "listings" && $("#view-map").classList.contains("on")) drawPins();
    paintStatus();
  }

  /* Turn the MLS feature lines back into the appraisal's settings. */
  function modsFromFeatures(features, rooms) {
    const mods = rooms ? { rooms: +rooms } : {};
    const all = (typeof S !== "undefined" && S.rules && S.rules.mods) || [];
    (features || []).forEach(text => {
      const t = String(text || "");
      let matched = false;
      for (const m of all) {
        if (m.id === "rooms") continue;
        if (m.kind === "count" || m.kind === "tiered") {
          const x = /^(\d+) (.+)$/.exec(t);
          if (x && x[2] === lcPhrase(m.label)) { mods[m.id] = +x[1]; matched = true; break; }
        } else if (m.kind === "choice") {
          if (t.indexOf(m.label + ": ") === 0) { mods[m.id] = t.slice(m.label.length + 2); matched = true; break; }
        } else if (m.kind === "free") {
          const x = /^(.*?)(?: \u00d7(\d+))?$/.exec(t);
          if (x && x[1] === m.label) { mods[m.id] = { note: "", count: +(x[2] || 1) }; matched = true; break; }
        } else if (t === m.label) { mods[m.id] = true; matched = true; break; }
      }
      // a custom feature: its text was the note the realtor typed
      if (!matched) {
        const free = all.find(m => m.kind === "free" && !mods[m.id]);
        const x = /^(.*?)(?: \u00d7(\d+))?$/.exec(t);
        if (free && x) mods[free.id] = { note: x[1], count: +(x[2] || 1) };
      }
    });
    return mods;
  }
  /* Rebuild a listing from what the MLS shows, for ones shared before full copies were kept. */
  function fromSummary(l) {
    const when = Date.parse(l.updated_at) || Date.now();
    return {
      id: l.local_id, address: l.address || "", zone: l.zone || null,
      form: { address: l.address || "", zone: l.zone || null, sqft: l.sqft || "",
        mods: modsFromFeatures(l.features, l.rooms), photos: (l.photos || []).map(u => ({ kind: "url", url: u })) },
      appraisal: l.appraisal || 0, list: l.asking || 0, soldFor: l.sold_for || null,
      status: l.status || "Draft", clientId: null, notes: "", created: when, updated: when
    };
  }
  /* Bring in this realtor's listings saved on their other devices. */
  function pullMine() {
    if (!me() || typeof S === "undefined" || !Array.isArray(S.properties)) return;
    if (pushed.owner !== me()) return;
    const mine = list.filter(l => l.owner === me());
    const onServer = {};
    let changed = false;
    mine.forEach(l => {
      onServer[l.local_id] = true;
      if (!l.data || !l.data.id) l.data = fromSummary(l);   // shared before full copies were kept
      const i = S.properties.findIndex(p => String(p.id) === l.local_id);
      const when = Date.parse(l.updated_at) || 0;
      if (i < 0) {
        if (pushed.sigs[l.local_id]) return;           // removed here, not sent yet
        S.properties.push(l.data);
      } else if (when > (+S.properties[i].updated || 0) + 1000) {
        S.properties[i] = l.data;
      } else return;
      pushed.sigs[l.local_id] = sigOf(payload(S.properties[i < 0 ? S.properties.length - 1 : i]));
      changed = true;
    });
    // removed on another device (only when some of theirs are still up, so a director removal still re-sends)
    if (mine.length) {
      const before = S.properties.length;
      S.properties = S.properties.filter(p => !(pushed.sigs[p.id] && !onServer[String(p.id)]));
      if (S.properties.length !== before) {
        Object.keys(pushed.sigs).forEach(id => { if (!onServer[id]) delete pushed.sigs[id]; });
        changed = true;
      }
    }
    if (changed) {
      write(K.pushed, pushed);
      if (typeof save === "function") save();
      if (typeof renderPortfolio === "function") renderPortfolio();
    }
  }

  /* ---------- signing in as a realtor on another device ---------- */
  async function rpc(fn, args) {
    return api("rpc/" + fn, { method: "POST", body: JSON.stringify(args || {}) });
  }
  async function checkPin() {
    if (!ON || !profile || !profile.name) return;
    try { await session(); hasPin = !!(await rpc("realtor_has_pin")); } catch (e) { hasPin = null; }
    paintWho();
  }
  function askPin() {
    openModal(hasPin ? "Change your PIN" : "Set a PIN",
      '<p class="note" style="margin-bottom:10px">With a PIN you can sign in as <strong>' + esc(profile.name) + '</strong> ' +
      'on your phone or any other device and keep the same realtor ID, listings and access.</p>' +
      '<div class="fields"><label><span class="lab">PIN (4 to 8 digits)</span>' +
      '<input id="pin1" type="password" inputmode="numeric" maxlength="8" autocomplete="new-password"></label>' +
      '<label><span class="lab">Type it again</span>' +
      '<input id="pin2" type="password" inputmode="numeric" maxlength="8" autocomplete="new-password"></label></div>',
      [{ label: "Cancel", run: closeModal },
       { label: "Save PIN", kind: "primary", run: async m => {
          const a = $("#pin1", m).value.trim(), b = $("#pin2", m).value.trim();
          if (!/^[0-9]{4,8}$/.test(a)) { toast("Use 4 to 8 digits."); return; }
          if (a !== b) { toast("The two PINs don’t match."); return; }
          try {
            await session();
            if (pushed.registered !== myRid() + "|" + profile.agency) { await register(); }
            await rpc("set_realtor_pin", { pin: a });
            hasPin = true; closeModal(); paintWho();
            toast("PIN saved. On another device, choose Sign in and use " + profile.name + " with this PIN.");
          } catch (e) { toast(e.message); }
        } }]);
  }
  function askSignIn() {
    openModal("Sign in as your realtor",
      '<p class="note" style="margin-bottom:10px">Already a realtor on another device? Use the same realtor name and the PIN you set there.</p>' +
      '<div class="fields"><label><span class="lab">Realtor name</span>' +
      '<input id="si_name" maxlength="60" placeholder="Ricky Realtor" autocomplete="username"></label>' +
      '<label><span class="lab">PIN</span><input id="si_pin" type="password" inputmode="numeric" maxlength="8" autocomplete="current-password"></label></div>' +
      '<p class="note" style="margin:8px 0 0">No PIN yet? On the device you already use, open My listings and choose <strong>Set PIN</strong>.</p>',
      [{ label: "Cancel", run: closeModal },
       { label: "Sign in", kind: "primary", run: async m => {
          const name = $("#si_name", m).value.trim(), pin = $("#si_pin", m).value.trim();
          if (!name || !pin) { toast("Put in your realtor name and PIN."); return; }
          try {
            await session();
            const r = await rpc("sign_in_realtor", { rid: realtorId(name), pin });
            if (!r || r.error) { toast((r && r.error) || "Couldn’t sign in."); return; }
            acting = r.owner === device() ? null : { device: device(), owner: r.owner };
            write(K.as, acting);
            profile = { name: r.name, agency: r.agency || "" };
            write(K.profile, profile);
            pushed = { owner: me(), sigs: {}, registered: realtorId(r.name) + "|" + profile.agency };
            write(K.pushed, pushed);
            hasPin = true;
            closeModal();
            toast("Signed in as " + r.name + " · " + r.realtor_id + ".");
            await fetchAll(); queue();
          } catch (e) { toast(e.message); }
        } }]);
  }

  /* ---------- agencies (the director keeps the list) ---------- */
  function agencySelect(current) {
    const names = agencies.map(a => a.name);
    const cur = current || "";
    const opts = ['<option value="">Independent realtor</option>']
      .concat(names.map(n => '<option' + (n === cur ? " selected" : "") + '>' + esc(n) + '</option>'));
    if (cur && names.indexOf(cur) < 0)
      opts.push('<option selected value="' + esc(cur) + '">' + esc(cur) + ' (no longer listed)</option>');
    return '<select id="pf_agency">' + opts.join("") + '</select>';
  }
  function paintAgencies() {
    const box = $("#agencyAdmin"); if (!box) return;
    box.innerHTML = (agencies.length
      ? '<table class="data"><thead><tr><th>Agency</th><th class="num">Realtors</th><th></th></tr></thead><tbody>' +
        agencies.map(a => '<tr><td data-l="Agency"><strong>' + esc(a.name) + '</strong></td>' +
          '<td class="num" data-l="Realtors">' + roster.filter(r => r.agency === a.name).length + '</td>' +
          '<td style="white-space:nowrap"><button class="btn sm" data-ag-rename="' + esc(a.id) + '">Rename</button> ' +
          '<button class="btn sm danger" data-ag-del="' + esc(a.id) + '">Remove</button></td></tr>').join("") + '</tbody></table>'
      : '<p class="note">No agencies yet.</p>') +
      '<div class="row" style="margin-top:12px"><input id="agNew" maxlength="60" placeholder="New agency name" style="flex:1"> ' +
      '<button class="btn primary sm" id="agAdd">Add agency</button></div>';
    stampTables();
  }
  async function agencyCall(fn, okMsg) {
    try {
      const out = await fn();
      if (Array.isArray(out) && !out.length) { toast("Not saved. This browser isn’t on the director list yet; its ID is under Shared listings."); return; }
      toast(okMsg); await fetchAll();
    } catch (e) {
      toast(/row-level security|permission/i.test(e.message) ? "Not saved. This browser isn’t on the director list yet; its ID is under Shared listings." : e.message);
    }
  }
  function mountAgencies() {
    if (MODE !== "director" || !ON || $("#agencyPanel")) return;
    const cols = $("#view-data .cols"); if (!cols) return;
    const panel = document.createElement("div");
    panel.className = "panel"; panel.id = "agencyPanel";
    panel.innerHTML = '<h2>Agencies</h2><div class="body"><p class="note" style="margin:0 0 10px">Realtors pick their agency from this list.</p><div id="agencyAdmin"></div></div>';
    cols.appendChild(panel);
    paintAgencies();
    panel.addEventListener("click", e => {
      const t = e.target.closest("button"); if (!t) return;
      const ret = { headers: { Prefer: "return=representation" } };
      if (t.id === "agAdd") {
        const name = $("#agNew").value.trim(); if (!name) { toast("Type the agency name first."); return; }
        agencyCall(() => api("agencies", Object.assign({ method: "POST", body: JSON.stringify({ name }) }, ret)), name + " added.");
      } else if (t.dataset.agRename) {
        const a = agencies.find(x => x.id === t.dataset.agRename); if (!a) return;
        openModal("Rename agency", '<label><span class="lab">Agency name</span><input id="agName" maxlength="60" value="' + esc(a.name) + '"></label>',
          [{ label: "Cancel", run: closeModal }, { label: "Rename", kind: "primary", run: m => {
            const name = $("#agName", m).value.trim(); if (!name) return; closeModal();
            agencyCall(() => api("agencies?id=eq." + a.id, Object.assign({ method: "PATCH", body: JSON.stringify({ name }) }, ret)), "Renamed to " + name + ".");
          } }]);
      } else if (t.dataset.agDel) {
        const a = agencies.find(x => x.id === t.dataset.agDel); if (!a) return;
        openModal("Remove agency", '<p>Remove <strong>' + esc(a.name) + '</strong> from the list?</p>' +
          '<p class="note" style="margin-top:8px">Realtors already in it keep the name until they change it.</p>',
          [{ label: "Keep it", run: closeModal }, { label: "Remove", kind: "danger", run: () => { closeModal();
            agencyCall(() => api("agencies?id=eq." + a.id, Object.assign({ method: "DELETE" }, ret)), a.name + " removed."); } }]);
      }
    });
  }

  /* ---------- the realtor's name ---------- */
  function askName(first) {
    const p = profile || {};
    openModal(first ? "Welcome to the San Andreas MLS" : "Your realtor name",
      (first ? '<p class="note" style="margin-bottom:10px">What’s your realtor name? It goes on every listing ' +
        'you save, so other agencies know who to call. It’s kept on this device.</p>' : '') +
      '<div class="fields"><label><span class="lab">Realtor name</span>' +
        '<input id="pf_name" maxlength="60" placeholder="Ricky Realtor" value="' + esc(p.name || "") + '"></label>' +
      '<p class="note" style="margin:0">Your realtor ID comes from this name, so use the same name on every device.</p>' +
      '<label><span class="lab">Agency</span>' + agencySelect(p.agency) + '</label></div>' +
      (ON ? '<p class="note" style="margin:12px 0 0">Already a realtor on another device? <a href="#" id="pfSignIn">Sign in with your PIN</a></p>' : ''),
      [{ label: first ? "Later" : "Cancel", run: closeModal },
       { label: "Save", kind: "primary", run: m => {
          const name = $("#pf_name", m).value.trim();
          if (!name) { toast("Put in your realtor name first."); return; }
          const rid = realtorId(name);
          const taken = roster.find(r => r.realtor_id === rid && r.owner !== me());
          profile = { name, agency: $("#pf_agency", m).value };
          write(K.profile, profile);
          closeModal(); paintWho();
          toast(taken ? "Another device already lists as " + name + " (" + rid + "). If that isn't you, pick a different name."
                      : "You’re listing as " + name + " · " + rid + ".");
          queue();
        } }]);
    const si = $("#pfSignIn"); if (si) si.onclick = e => { e.preventDefault(); closeModal(); askSignIn(); };
  }

  /* ---------- Listings tab: mine or every agency ---------- */
  function paintWho() {
    const host = $("#view-portfolio .pagehead > div");
    if (!host) return;
    let box = $("#sharedWho");
    if (!box) {
      box = document.createElement("div");
      box.id = "sharedWho";
      host.appendChild(box);
    }
    box.innerHTML = (ON ? '<div class="seg" id="pfScope" style="max-width:300px;margin:10px 0 6px">' +
        '<button data-scope="mine" aria-pressed="' + (showing === "mine") + '">My listings</button>' +
        '<button data-scope="all" aria-pressed="' + (showing === "all") + '">All agencies</button></div>' : '') +
      '<p class="note" style="margin:4px 0 0">' + (profile && profile.name
        ? 'Listing as <strong>' + esc(profile.name) + '</strong> · <span class="rid">' + esc(myRid()) + '</span>' +
          (profile.agency ? ' · ' + esc(profile.agency) : '')
        : 'No realtor name yet') +
      ' · <a href="#" id="pfWhoEdit">' + (profile && profile.name ? "Change" : "Add your name") + '</a>' +
      (ON && profile && profile.name ? ' · <a href="#" id="pfPin">' + (hasPin ? "Change PIN" : "Set PIN") + '</a>' : '') +
      (ON && !(profile && profile.name) ? ' · <a href="#" id="pfSignIn2">Sign in</a>' : '') +
      (problem && ON ? ' <span class="drift" title="' + esc(problem) + '">· shared listings offline</span>' : '') + '</p>' +
      (bannedMe() && MODE !== "director" ? '<div class="warn" style="margin-top:8px"><strong>Your MLS access is suspended.</strong> ' +
        'The Department of Housing and Urban Gentrification has banned this realtor from listing. Your listings are no longer shared.</div>' : '');
    $("#pfWhoEdit").onclick = e => { e.preventDefault(); askName(false); };
    const pp = $("#pfPin"); if (pp) pp.onclick = e => { e.preventDefault(); askPin(); };
    const s2 = $("#pfSignIn2"); if (s2) s2.onclick = e => { e.preventDefault(); askSignIn(); };
    $$("#pfScope button").forEach(b => b.onclick = () => {
      showing = b.dataset.scope;
      if (showing === "all") fetchAll();
      paintWho(); renderPortfolio();
    });
  }
  function paintStatus() {
    paintWho();
    const s = $("#sharedStatus");
    if (s) s.innerHTML = statusHTML();
  }

  const ago = iso => {
    const t = Date.parse(iso); if (!t) return "just now";
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 90) return "just now";
    if (s < 3600) return Math.round(s / 60) + " min ago";
    if (s < 86400) return Math.round(s / 3600) + " h ago";
    return Math.round(s / 86400) + " d ago";
  };
  const whoOf = l => '<div class="who"' + (l.agency ? ' title="' + esc(l.agency) + '"' : '') + '><span class="whoname">' + esc(l.agent || "Unnamed") +
    (mine(l) ? ' <span class="chip listed you">You</span>' : '') + '</span>' +
    (l.realtor_id ? '<span class="rid">' + esc(l.realtor_id) + '</span>' : '') + '</div>';
  const mine = l => l.owner === me();

  function renderAllAgencies() {
    const q = ($("#pfSearch").value || "").toLowerCase();
    const st = $("#pfStatus").value;
    const zSel = $("#pfZone");
    const zf = zSel.value;
    const used = S.zones.filter(z => list.some(l => String(l.zone) === String(z.id)));
    zSel.innerHTML = '<option value="">All zones</option>' + used.map(z =>
      '<option value="' + z.id + '"' + (String(z.id) === zf ? " selected" : "") + '>' + esc(z.name) + '</option>').join("");
    const sort = $("#pfSort").value || "new";

    let rows = list.filter(l => {
      const z = zoneById(l.zone);
      const hay = (l.address + " " + (z ? z.name : "") + " " + l.agent + " " + l.agency).toLowerCase();
      return (!q || hay.indexOf(q) >= 0) && (!st || l.status === st) && (!zf || String(l.zone) === zf);
    });
    if (sort === "price") rows.sort((a, b) => (b.asking || 0) - (a.asking || 0));
    else if (sort === "address") rows.sort((a, b) => a.address.localeCompare(b.address));
    else if (sort === "zone") rows.sort((a, b) => ((zoneById(a.zone) || {}).name || "").localeCompare((zoneById(b.zone) || {}).name || ""));

    const agents = Math.max(roster.length, new Set(list.map(l => l.owner)).size);
    const onMarket = list.filter(l => l.status === "Listed" || l.status === "Auction");
    $("#pfStats").innerHTML =
      '<div class="stat"><div class="n">' + list.length + '</div><div class="l">Shared listings</div></div>' +
      '<div class="stat"><div class="n">' + agents + '</div><div class="l">Realtors</div></div>' +
      '<div class="stat"><div class="n">' + money(onMarket.reduce((s, l) => s + (l.asking || 0), 0)) +
        '</div><div class="l">On the market</div></div>';
    $("#pfStale").innerHTML = problem
      ? '<div class="warn" style="margin-bottom:10px"><strong>Shared listings are offline.</strong> ' + esc(problem) + '</div>' : "";

    if (!rows.length) {
      $("#pfTable").innerHTML = '<div class="empty"><strong>' + (list.length ? "Nothing matches that" : loaded ? "No shared listings yet" : "Loading…") +
        '</strong>' + (list.length ? "Try a different address, zone or status." : loaded ? "Saved properties from every agency show up here." : "") + '</div>' +
        directoryHTML();
      bindDirectory();
      return;
    }
    $("#pfTable").innerHTML = '<table class="data"><thead><tr><th>Address</th><th>Zone</th><th class="num">Asking</th>' +
      '<th>Status</th><th>Realtor</th><th>Updated</th><th></th></tr></thead><tbody>' +
      rows.map(l => {
        const z = zoneById(l.zone);
        const shot = (l.photos || [])[0];
        return '<tr><td>' + (shot ? '<img class="thumb" src="' + esc(shot) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' : '') +
          '<strong>' + esc(l.address) + '</strong>' +
          ((l.features || []).length ? '<div class="note">' + esc(l.features.slice(0, 3).map(lcPhrase).join(", ")) +
            (l.features.length > 3 ? "…" : "") + '</div>' : '') + '</td>' +
          '<td>' + esc(z ? z.name : "—") + '</td>' +
          '<td class="num">' + money(l.status === "Sold" && l.sold_for ? l.sold_for : l.asking) + '</td>' +
          '<td>' + statusChip(l.status || "Draft") + '</td>' +
          '<td>' + whoOf(l) + '</td>' +
          '<td class="note">' + ago(l.updated_at) + '</td>' +
          '<td style="white-space:nowrap"><button class="btn sm" data-view-shared="' + esc(l.id) + '">View</button>' +
          (MODE === "director" && !mine(l) ? ' <button class="btn sm danger" data-take-down="' + esc(l.id) + '">Remove</button>' : '') +
          '</td></tr>';
      }).join("") + '</tbody></table>';
    $("#pfTable").insertAdjacentHTML("beforeend", directoryHTML());
    $$("#pfTable [data-view-shared]").forEach(b => b.onclick = () => viewListing(b.dataset.viewShared));
    $$("#pfTable [data-take-down]").forEach(b => b.onclick = () => takeDown(b.dataset.takeDown));
    bindDirectory();
  }
  function directorPin(owner) {
    const r = roster.find(x => x.owner === owner); if (!r) return;
    openModal("Set PIN for " + r.name,
      '<p class="note" style="margin-bottom:10px">' + esc(r.name) + ' signs in on any device with their realtor name and this PIN. ' +
      'Any old PIN stops working and a lockout is cleared. Tell them the PIN in person.</p>' +
      '<div class="fields"><label><span class="lab">New PIN (4 to 8 digits)</span>' +
      '<input id="dpin" inputmode="numeric" maxlength="8" autocomplete="off"></label></div>',
      [{ label: "Cancel", run: closeModal },
       { label: "Save PIN", kind: "primary", run: async m => {
          const pin = $("#dpin", m).value.trim();
          if (!/^[0-9]{4,8}$/.test(pin)) { toast("Use 4 to 8 digits."); return; }
          try {
            const out = await rpc("director_set_pin", { target: owner, pin });
            if (out && /only a director/i.test(out.error || "")) {
              toast("This device opened the console with the key, so the MLS doesn’t know it’s you. Sign in as your realtor on the Agency MLS first, then try again.");
              return;
            }
            if (!out || out.error) { toast((out && out.error) || "Not saved."); return; }
            closeModal(); toast("PIN set for " + r.name + ".");
          } catch (e) { toast(e.message); }
        } }]);
  }
  function bindDirectory() {
    $$("#pfTable [data-rm-realtor]").forEach(b => b.onclick = () => removeRealtor(b.dataset.rmRealtor));
    $$("#pfTable [data-setpin]").forEach(b => b.onclick = () => directorPin(b.dataset.setpin));
    $$("#pfTable [data-ban-realtor]").forEach(b => b.onclick = () => banRealtor(b.dataset.banRealtor));
    $$("#pfTable [data-unban]").forEach(b => b.onclick = () => liftBan(b.dataset.unban));
    $$("#pfTable [data-director]").forEach(b => b.onclick = () => setDirector(b.dataset.director, true));
    $$("#pfTable [data-undirector]").forEach(b => b.onclick = () => setDirector(b.dataset.undirector, false));
    stampTables();
  }

  function viewListing(id) {
    const l = list.find(x => x.id === id); if (!l) return;
    const z = zoneById(l.zone);
    if (mine(l) && propById(l.local_id)) { propertyModal(l.local_id); return; }
    const size = [l.sqft ? Number(l.sqft).toLocaleString() + " sq ft" : "", l.rooms ? l.rooms + (l.rooms === 1 ? " room" : " rooms") : ""]
      .filter(Boolean).join(" · ");
    openModal(l.address,
      '<div class="row" style="gap:8px;margin-bottom:8px">' + statusChip(l.status || "Draft") +
        '<span class="note">' + esc(z ? z.name : "Unknown zone") + (size ? " · " + size : "") + '</span></div>' +
      '<div class="cols3" style="margin:10px 0">' +
        '<div class="stat"><div class="n">' + money(l.asking) + '</div><div class="l">Asking</div></div>' +
        '<div class="stat"><div class="n">' + money(l.appraisal) + '</div><div class="l">Appraised</div></div>' +
        (l.sold_for ? '<div class="stat"><div class="n">' + money(l.sold_for) + '</div><div class="l">Sold for</div></div>' : '') +
      '</div>' +
      ((l.features || []).length ? '<p><strong>Features:</strong> ' + esc(l.features.join(", ")) + '</p>' : '') +
      '<p style="margin-top:8px"><strong>Realtor:</strong> ' + esc(l.agent || "Unnamed") +
        (l.realtor_id ? ' · <span class="rid">' + esc(l.realtor_id) + '</span>' : '') +
        (l.agency ? " · " + esc(l.agency) : "") + '</p>' +
      '<p class="note" style="margin:4px 0 10px">Updated ' + ago(l.updated_at) + '</p>' +
      photoGrid((l.photos || []).map(u => ({ kind: "url", url: u }))),
      [{ label: "Close", run: closeModal }].concat(z ? [{ label: "Show on map", run: () => {
          closeModal(); S.ui.mode = "listings"; save(); showView("map"); selectZone(z.id); } }] : []));
  }

  /* Director: give or take away access to the Director console. */
  function setDirector(owner, make) {
    const r = roster.find(x => x.owner === owner); if (!r) return;
    openModal(make ? "Make director" : "Remove director",
      make ? '<p>Make <strong>' + esc(r.name) + '</strong> (' + esc(r.realtor_id) + ') a Regional Director?</p>' +
             '<p class="note" style="margin-top:8px">They can open the Director console from their own browser without a key, ' +
             'publish rules, and manage agencies, realtors and bans.</p>'
           : '<p>Take <strong>' + esc(r.name) + '</strong> off the director list?</p>' +
             '<p class="note" style="margin-top:8px">They go back to the agency MLS. Anyone holding the backup key can still sign in with it.</p>',
      [{ label: "Cancel", run: closeModal },
       { label: make ? "Make director" : "Remove director", kind: make ? "primary" : "danger", run: async () => {
          closeModal();
          try {
            const out = make
              ? await api("directors", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ user_id: owner }) })
              : await api("directors?user_id=eq." + encodeURIComponent(owner), { method: "DELETE", headers: { Prefer: "return=representation" } });
            if (!out || !out.length) throw new Error("");
            toast(make ? r.name + " is now a director." : r.name + " is no longer a director."); fetchAll();
          } catch (e) {
            toast(/duplicate/i.test(e.message || "") ? r.name + " is already a director."
              : "Not changed. This browser isn\u2019t on the director list.");
          }
        } }]);
  }

  /* ---------- rules in the database ---------- */
  async function amDirector() {
    if (!ON) return false;
    try { await session(); const r = await api("directors?select=user_id&user_id=eq." + me()); return !!(r && r.length); }
    catch (e) { return false; }
  }
  async function latestRules() {
    if (!ON) return null;
    try {
      const r = await fetch(BASE + "/rest/v1/rules_versions?select=pack&order=version.desc&limit=1",
        { headers: { apikey: CFG.key, Authorization: "Bearer " + CFG.key } });
      if (!r.ok) return null;
      const rows = await r.json();
      return rows && rows[0] && rows[0].pack && rows[0].pack.version ? rows[0].pack : null;
    } catch (e) { return null; }
  }
  async function publishRules(pack) {
    await api("rules_versions", { method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ version: pack.version, pack, note: pack.note || "" }) });
  }
  async function rulesHistory() {
    return (await api("rules_versions?select=version,note,published_at&order=version.desc&limit=10")) || [];
  }

  /* Director: the ban list, shown above the directory. */
  function bannedHTML() {
    if (MODE !== "director" || !bans.length) return "";
    return '<h3 class="dirhead">Banned realtors</h3><table class="data"><thead><tr><th>Realtor</th><th>Realtor ID</th>' +
      '<th>Reason</th><th>Banned</th><th></th></tr></thead><tbody>' +
      bans.map(b => '<tr><td data-l="Realtor"><strong>' + esc(b.name || "Unnamed") + '</strong></td>' +
        '<td data-l="Realtor ID">' + (b.realtor_id ? '<span class="rid">' + esc(b.realtor_id) + '</span>' : '') + '</td>' +
        '<td data-l="Reason">' + esc(b.reason || "\u2014") + '</td><td class="note" data-l="Banned">' + ago(b.banned_at) + '</td>' +
        '<td><button class="btn sm" data-unban="' + esc(b.owner) + '">Lift ban</button></td></tr>').join("") + '</tbody></table>';
  }
  function banRealtor(owner) {
    const r = roster.find(x => x.owner === owner); if (!r) return;
    const theirs = list.filter(l => l.owner === owner).length;
    openModal("Ban realtor",
      '<p>Ban <strong>' + esc(r.name) + '</strong> (' + esc(r.realtor_id) + ') from the MLS?</p>' +
      '<p class="note" style="margin:8px 0 10px">Their ' + theirs + ' shared listing' + (theirs === 1 ? '' : 's') + ' come down and they can\u2019t list again, ' +
      'from this browser or under this name. You can lift the ban later.</p>' +
      '<label><span class="lab">Reason (only the director sees it)</span><input id="banWhy" maxlength="200" placeholder="e.g. Unlicensed sales"></label>',
      [{ label: "Cancel", run: closeModal },
       { label: "Ban", kind: "danger", run: async m => {
          const reason = $("#banWhy", m).value.trim(); closeModal();
          try {
            const made = await api("banned", { method: "POST", headers: { Prefer: "return=representation" },
              body: JSON.stringify({ owner, realtor_id: r.realtor_id, name: r.name, reason }) });
            if (!made || !made.length) throw new Error("");
            await api("listings?owner=eq." + encodeURIComponent(owner), { method: "DELETE" });
            await api("realtors?owner=eq." + encodeURIComponent(owner), { method: "DELETE" });
            toast(r.name + " is banned from the MLS."); fetchAll();
          } catch (e) {
            toast(/row-level|permission|^$/i.test(e.message || "") ? "Not banned. This browser isn\u2019t on the director list yet; its ID is on the Records tab." : e.message);
          }
        } }]);
  }
  function liftBan(owner) {
    const b = bans.find(x => x.owner === owner); if (!b) return;
    openModal("Lift ban", '<p>Let <strong>' + esc(b.name || "this realtor") + '</strong> list on the MLS again?</p>' +
      '<p class="note" style="margin-top:8px">Their listings come back the next time they open the MLS.</p>',
      [{ label: "Keep the ban", run: closeModal }, { label: "Lift ban", kind: "primary", run: async () => {
          closeModal();
          try { await api("banned?owner=eq." + encodeURIComponent(owner), { method: "DELETE" }); toast("Ban lifted."); fetchAll(); }
          catch (e) { toast(e.message || "Couldn\u2019t lift the ban."); }
        } }]);
  }

  /* Director: take a realtor off the directory, and their shared listings with them. */
  function removeRealtor(owner) {
    const r = roster.find(x => x.owner === owner); if (!r) return;
    const theirs = list.filter(l => l.owner === owner);
    openModal("Remove realtor",
      '<p>Remove <strong>' + esc(r.name) + '</strong> (' + esc(r.realtor_id) + ') from the realtor directory?</p>' +
      (theirs.length ? '<label class="row" style="gap:8px;margin-top:10px"><input type="checkbox" id="rmListings" checked> ' +
        'Also take down their ' + theirs.length + ' shared listing' + (theirs.length === 1 ? '' : 's') + '</label>' : '') +
      '<p class="note" style="margin-top:8px">Their own browser keeps its copy. If they enter a new name or save again, they show up again.</p>',
      [{ label: "Keep", run: closeModal },
       { label: "Remove", kind: "danger", run: async m => {
          const alsoListings = theirs.length && $("#rmListings", m) && $("#rmListings", m).checked;
          closeModal();
          try {
            const gone = await api("realtors?owner=eq." + encodeURIComponent(owner),
              { method: "DELETE", headers: { Prefer: "return=representation" } });
            if (!gone || !gone.length) {
              toast("Not removed. This browser isn\u2019t on the director list yet. Its ID is on the Records tab.");
              return;
            }
            if (alsoListings) await api("listings?owner=eq." + encodeURIComponent(owner), { method: "DELETE" });
            toast(r.name + " removed" + (alsoListings ? " with their listings." : "."));
            fetchAll();
          } catch (e) { toast(e.message || "Couldn\u2019t remove them."); }
        } }]);
  }

  async function takeDown(id) {
    const l = list.find(x => x.id === id); if (!l) return;
    openModal("Remove a shared listing",
      '<p>Take <strong>' + esc(l.address) + '</strong> by ' + esc(l.agent || "an unnamed realtor") +
      ' off the shared listings?</p><p class="note" style="margin-top:8px">It stays in their own browser. ' +
      'If they save it again it comes back.</p>',
      [{ label: "Keep it", run: closeModal },
       { label: "Remove", kind: "danger", run: async () => {
          closeModal();
          try {
            const gone = await api("listings?id=eq." + encodeURIComponent(id),
              { method: "DELETE", headers: { Prefer: "return=representation" } });
            if (!gone || !gone.length) {
              toast("Not removed. This browser isn’t on the director list yet. Its ID is on the Records tab.");
              return;
            }
            toast("Removed from the shared listings.");
            fetchAll();
          } catch (e) { toast(e.message || "Couldn’t remove it."); }
        } }]);
  }

  /* ---------- the map ---------- */
  function mapItems() {
    if (!ON) return [];
    const id = me();
    return list.filter(l => l.owner !== id).map(l => ({
      zone: l.zone, status: l.status || "Draft", list: l.asking || 0, address: l.address,
      who: l.agent || "", open: () => viewListing(l.id)
    }));
  }

  /* ---------- Records (director) ---------- */
  /* Every realtor on the MLS: name, ID, agency and what they have listed. */
  function directoryHTML() {
    if (!roster.length) return bannedHTML();
    const rows = roster.map(r => {
      const theirs = list.filter(l => l.owner === r.owner);
      const live = theirs.filter(l => l.status === "Listed" || l.status === "Auction").length;
      const isDir = directors.indexOf(r.owner) >= 0;
      return '<tr><td data-l="Realtor"><strong>' + esc(r.name) + '</strong>' + (r.owner === me() ? ' <span class="chip listed">You</span>' : '') +
        (isDir ? ' <span class="chip sold">Director</span>' : '') + '</td>' +
        '<td data-l="Realtor ID"><span class="rid">' + esc(r.realtor_id) + '</span></td>' +
        '<td data-l="Agency">' + esc(r.agency || "\u2014") + '</td>' +
        '<td class="num" data-l="Listings">' + theirs.length + '</td>' +
        '<td class="num" data-l="On the market">' + live + '</td>' +
        (MODE === "director" ? '<td>' + (r.owner === me() ? '' :
          '<span class="row" style="gap:6px;flex-wrap:nowrap">' +
          (isDir ? '<button class="btn sm" data-undirector="' + esc(r.owner) + '">Remove director</button>'
                 : '<button class="btn sm" data-director="' + esc(r.owner) + '">Make director</button>') +
          '<button class="btn sm" data-setpin="' + esc(r.owner) + '">Set PIN</button>' +
          '<button class="btn sm" data-rm-realtor="' + esc(r.owner) + '">Remove</button>' +
          '<button class="btn sm danger" data-ban-realtor="' + esc(r.owner) + '">Ban</button></span>') + '</td>' : '') + '</tr>';
    }).join("");
    return bannedHTML() + '<h3 class="dirhead">Realtor directory</h3>' +
      '<table class="data"><thead><tr><th>Realtor</th><th>Realtor ID</th><th>Agency</th><th class="num">Listings</th>' +
      '<th class="num">On the market</th>' + (MODE === "director" ? '<th></th>' : '') + '</tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function statusHTML() {
    if (!ON) return '<div class="note">Shared listings are off. Put the Supabase project URL and public key in ' +
      '<code>js/shared-config.js</code> to switch them on.</div>';
    return (problem ? '<div class="warn" style="margin-bottom:8px">' + esc(problem) + '</div>'
        : '<div class="ok" style="margin-bottom:8px">Connected. ' + list.length + ' shared listing' + (list.length === 1 ? '' : 's') + '.</div>') +
      '<p class="note" style="margin:0 0 6px">To let this browser remove anyone’s listing, add its ID to the ' +
      'directors table in Supabase (SQL Editor):</p>' +
      '<pre class="codebox">' + (me() ? "insert into public.directors values ('" + esc(me()) + "');" : "Save a property or press Connect to get an ID.") + '</pre>' +
      '<div class="row" style="margin-top:8px"><button class="btn sm" id="btnSharedConnect">' + (me() ? "Refresh" : "Connect") + '</button>' +
      (me() ? '<button class="btn sm" id="btnSharedCopy">Copy</button>' : '') + '</div>';
  }
  function mountRecords() {
    const cols = $("#view-data .cols");
    if (!cols || $("#sharedPanel")) return;
    const panel = document.createElement("div");
    panel.className = "panel"; panel.id = "sharedPanel";
    panel.innerHTML = '<h2>Shared listings</h2><div class="body" id="sharedStatus"></div>';
    cols.appendChild(panel);
    $("#sharedStatus").innerHTML = statusHTML();
    $("#sharedStatus").addEventListener("click", async e => {
      if (e.target.id === "btnSharedConnect") {
        try { await session(); await fetchAll(); } catch (err) { problem = err.message; paintStatus(); }
      }
      if (e.target.id === "btnSharedCopy") {
        try { await navigator.clipboard.writeText("insert into public.directors values ('" + me() + "');"); toast("Copied."); }
        catch (err) { toast("Select the line and copy it."); }
      }
    });
  }

  /* ---------- start ---------- */
  function start() {
    paintWho();
    mountRecords();
    mountAgencies();
    if (!profile || !profile.name) {
      const ask = () => { if (!$("#scrim").classList.contains("on")) askName(true); };
      if (ON) fetchAll().then(ask, ask); else setTimeout(ask, 400);
    }
    if (ON) {
      fetchAll().then(() => { queue(); checkPin(); });
      setInterval(() => { if (document.visibilityState === "visible") fetchAll(); }, 60000);
    }
  }

  return {
    on: ON, queue, start, mapItems, askName, askSignIn, askPin, realtorId,
    amDirector, latestRules, publishRules, rulesHistory, me: () => me(), profile: () => profile,
    showingAll: () => ON && showing === "all",
    renderAll: renderAllAgencies
  };
})();
Shared.start();
