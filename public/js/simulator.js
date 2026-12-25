/* =====================================================================
   DBMS Simulator (front-end).
   Shows, for EVERY click in the shop: the SQL that ran, EXPLAIN plans,
   what procedures/triggers did inside MySQL, MongoDB operations, and
   which tables changed. Data comes from /api/sim/* (db/tracer.js).
   ===================================================================== */
(function () {
  const $s = (sel, root = document) => root.querySelector(sel);
  const $$s = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const get = async (url, opts) => { const r = await fetch(url, { credentials: "same-origin", ...opts }); const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || "Request failed"); return d; };

  /* ---------- label every API call with the click that caused it ---------- */
  let last = { label: "", t: 0 };
  const nameOf = el => (el.getAttribute("aria-label") || el.innerText || el.value || el.id || el.dataset.add || "").trim().replace(/\s+/g, " ").slice(0, 44);
  document.addEventListener("click", e => {
    const el = e.target.closest("button,a,[data-add],[data-buy],[data-remove],[data-quantity],.product-card,.shelf-item");
    if (!el || el.closest("#dbms-panel")) return;
    const kind = el.tagName === "A" ? "Link" : "Click";
    last = { label: `${kind}: ${nameOf(el) || el.className.split(" ")[0] || el.tagName.toLowerCase()}`, t: Date.now() };
  }, true);
  document.addEventListener("submit", e => { if (!e.target.closest("#dbms-panel")) last = { label: `Submit: ${e.target.id || "form"}`, t: Date.now() }; }, true);
  document.addEventListener("change", e => { if (!e.target.closest("#dbms-panel")) last = { label: `Change: ${e.target.name || e.target.id || e.target.tagName.toLowerCase()}`, t: Date.now() }; }, true);
  document.addEventListener("input", e => { if (e.target.id === "search-input") last = { label: `Typing in search: "${e.target.value.slice(0, 24)}"`, t: Date.now() }; }, true);
  window.simLabel = () => (Date.now() - last.t < 2500 && last.label) ? last.label : `Page: ${location.pathname}${location.search}`.slice(0, 70);

  /* ---------- state ---------- */
  let lastSeq = 0, busy = false, tab = "live", prevState = null, curState = null, health = null;
  const open = new Set();
  const clicks = []; // newest first

  /* ---------- rendering of one trace ---------- */
  const typeChip = t => `<span class="sim-type t-${esc(t)}">${esc(t)}</span>`;
  function planHtml(plan) {
    if (!plan || !plan.length) return "";
    return `<table class="sim-plan"><tr><th>table</th><th>access</th><th>key</th><th>rows</th><th>note</th></tr>${plan.map(p => {
      const scan = p.type === "ALL";
      return `<tr><td>${esc(p.table || "")}</td><td class="${scan ? "scan" : "idx"}">${esc(p.type || "")}${scan ? " ⚠ full scan" : ""}</td><td>${esc(p.key || "—")}</td><td>${esc(p.rows ?? "")}</td><td>${esc(p.extra || "")}${p.partitions ? ` <span style="color:#7ee7b7">[partitions: ${esc(p.partitions)}]</span>` : ""}</td></tr>`;
    }).join("")}</table>`;
  }
  function innerHtml(list) {
    if (!list || !list.length) return "";
    return `<div class="sim-inner"><div class="sim-meta" style="margin-bottom:5px">⚙ Inside the database (written by procedures &amp; triggers)</div>${list.map(e => `
      <div class="sim-ev ${esc(e.status)}"><span class="src ${esc(e.source)}">${esc(e.source.toUpperCase())}</span><b>${esc(e.object)}</b> · ${esc(e.stage.replaceAll("_", " "))}
        <span class="cn">${esc(e.concept)}</span><span class="msg">${esc(e.message)}</span>${e.sql ? `<code class="sim-sql">${esc(e.sql)}</code>` : ""}</div>`).join("")}</div>`;
  }
  function stepHtml(s) {
    if (s.kind === "req") return `<div class="sim-req">↳ <b>${esc(s.method)} ${esc(s.path)}</b> → ${s.status} · ${s.ms} ms</div>`;
    if (s.kind === "mongo") {
      return `<div class="sim-step"><div class="sim-step-top">${typeChip("MONGO")}<b>${esc(s.op)}</b> on <b>${esc(s.coll)}</b><span class="sim-meta">${s.ms} ms · ${s.n} doc(s)</span></div>
        <code class="sim-sql">${esc(s.detail)}</code>${s.plan ? `<div class="sim-meta">plan: <span style="color:#7ee7b7">${esc(s.plan)}</span></div>` : ""}${s.error ? `<div class="sim-err">✖ ${esc(s.error)}</div>` : ""}</div>`;
    }
    const tb = s.tables || {};
    const chips = [...(tb.routine ? [`<span class="sim-chip d">routine ${esc(tb.routine)}</span>`] : []),
      ...(tb.reads || []).map(t => `<span class="sim-chip r">read ${esc(t)}</span>`),
      ...(tb.writes || []).map(t => `<span class="sim-chip w">write ${esc(t)}</span>`),
      ...(tb.triggered || []).map(t => `<span class="sim-chip d">trigger → ${esc(t)}</span>`)].join(" ");
    const meta = [`${s.ms} ms`, s.rows != null ? `${s.rows} row(s) returned` : null, s.affected != null ? `${s.affected} row(s) affected` : null, s.insertId ? `new id ${s.insertId}` : null, s.thread ? `conn #${s.thread}` : null, s.inTx ? "inside transaction" : null].filter(Boolean).join(" · ");
    return `<div class="sim-step"><div class="sim-step-top">${typeChip(s.type)}<span class="sim-meta">${meta}</span></div>
      <code class="sim-sql">${esc(s.sql)}</code>${s.params?.length ? `<div class="sim-params">params: ${esc(s.params.join(", "))}</div>` : ""}
      ${chips ? `<div class="sim-sum" style="padding:4px 0 0">${chips}</div>` : ""}${planHtml(s.plan)}${s.error ? `<div class="sim-err">✖ ${esc(s.error.code || "")} ${esc(s.error.message)}</div>` : ""}${innerHtml(s.inner)}</div>`;
  }
  function summarize(c) {
    const sqls = c.steps.filter(s => s.kind === "sql" && s.type !== "TCL"), mongo = c.steps.filter(s => s.kind === "mongo");
    const writes = new Set(), reads = new Set(), trig = new Set();
    let rolled = false, committed = false, errs = 0, inner = 0;
    for (const s of c.steps) {
      if (s.kind === "req") continue;
      if (s.kind === "mongo") { if (s.error) errs++; continue; }
      (s.tables?.writes || []).forEach(t => writes.add(t)); (s.tables?.reads || []).forEach(t => reads.add(t)); (s.tables?.triggered || []).forEach(t => trig.add(t));
      if (s.type === "TCL" && s.sql === "ROLLBACK") rolled = true; if (s.type === "TCL" && s.sql === "COMMIT") committed = true;
      if (s.error) errs++;
      for (const e of s.inner || []) { inner++; if (e.stage.startsWith("rollback")) rolled = true; if (/commit/.test(e.stage)) committed = true; if (e.stage === "rollback_to_savepoint") rolled = "savepoint"; }
    }
    return { sqls: sqls.length, mongo: mongo.length, writes: [...writes], reads: [...reads], trig: [...trig], rolled, committed, errs, inner, mongoWrites: mongo.filter(m => /insert|update|delete/i.test(m.op)).map(m => m.coll) };
  }
  function clickHtml(c, fresh) {
    const sm = summarize(c);
    const isOpen = open.has(c.started) || (!open.has(-c.seq) && (sm.writes.length || sm.errs || sm.rolled || sm.inner));
    const chips = [`<span class="sim-chip">${sm.sqls} SQL</span>`];
    if (sm.mongo) chips.push(`<span class="sim-chip m">${sm.mongo} Mongo op${sm.mongo > 1 ? "s" : ""}</span>`);
    if (sm.inner) chips.push(`<span class="sim-chip d">${sm.inner} in-DB events</span>`);
    sm.writes.forEach(t => chips.push(`<span class="sim-chip w">wrote ${esc(t)}</span>`));
    sm.trig.forEach(t => chips.push(`<span class="sim-chip d">trigger → ${esc(t)}</span>`));
    sm.mongoWrites.forEach(t => chips.push(`<span class="sim-chip m">mongo wrote ${esc(t)}</span>`));
    if (!sm.writes.length && sm.reads.length) chips.push(`<span class="sim-chip r">read-only</span>`);
    if (sm.committed) chips.push(`<span class="sim-chip m">COMMIT</span>`);
    if (sm.rolled) chips.push(`<span class="sim-chip e">${sm.rolled === "savepoint" ? "ROLLBACK TO SAVEPOINT" : "ROLLBACK"}</span>`);
    if (sm.errs) chips.push(`<span class="sim-chip e">${sm.errs} error${sm.errs > 1 ? "s" : ""}</span>`);
    const delta = c.delta ? `<div class="sim-delta">Row-count change: ${Object.entries(c.delta).map(([t, d]) => `<b>${esc(t)} ${d > 0 ? "+" : ""}${d}</b>`).join(" · ")}</div>` : "";
    return `<div class="sim-click ${isOpen ? "open" : ""} ${fresh ? "fresh" : ""}" data-seq="${c.started}">
      <div class="sim-head"><b>${esc(c.label)}</b><span class="sim-http ${c.status < 300 ? "ok" : "bad"}">${c.calls.length > 1 ? c.calls.length + " calls" : esc(c.method)} ${c.status}</span><span class="sim-ms">${c.ms} ms</span></div>
      <div class="sim-sum">${chips.join(" ")}</div>
      <div class="sim-body"><div class="sim-meta" style="margin-bottom:7px">${c.user_id ? "user #" + c.user_id : "anonymous"} · ${c.calls.length} API call${c.calls.length > 1 ? "s" : ""}</div>${c.steps.length ? c.steps.map(stepHtml).join("") : '<div class="sim-meta">No database access for this click.</div>'}${delta}</div></div>`;
  }
  function renderLive(freshSeqs = []) {
    const box = $s("#dbms-live");
    if (!clicks.length) { box.innerHTML = `<div class="sim-empty"><b style="color:#fff;font-size:14px">Ready to observe</b><br>Click anything in the shop — open a product, search, add to cart, check out. Each click appears here with the SQL it ran, the plan the optimizer chose, what procedures and triggers did inside MySQL, and any MongoDB operations.</div>`; return; }
    box.innerHTML = clicks.map(c => clickHtml(c, freshSeqs.includes(c.started))).join("");
    $$s(".sim-head", box).forEach(h => h.addEventListener("click", () => {
      const el = h.parentElement, seq = Number(el.dataset.seq); el.classList.toggle("open");
      if (el.classList.contains("open")) { open.add(seq); open.delete(-seq); } else { open.delete(seq); open.add(-seq); }
    }));
  }

  /* ---------- polling ---------- */
  function diff(a, b) {
    const out = {}; if (!a || !b) return out;
    for (const k of Object.keys(b.tables)) if (k !== "dbms_trace" && a.tables[k] !== undefined && a.tables[k] !== b.tables[k]) out[k] = b.tables[k] - a.tables[k];
    if (a.mongo && b.mongo) for (const k of Object.keys(b.mongo)) if (a.mongo[k] !== b.mongo[k]) out["mongo." + k] = b.mongo[k] - a.mongo[k];
    return out;
  }
  // Several API calls caused by ONE user click (same label, within 4 s) are merged into one card.
  function addClick(c) {
    const call = { method: c.method, path: c.path, status: c.status, ms: c.ms, user_id: c.user_id };
    c.steps.unshift({ kind: "req", ...call }); c.calls = [call]; c.started = Date.parse(c.started_at);
    const top = clicks[0];
    if (top && top.label === c.label && c.started - (top.started + top.ms) < 4000) {
      top.steps.push(...c.steps); top.calls.push(call); top.ms += c.ms; top.status = Math.max(top.status, c.status); top.seq = c.seq;
      if (c.delta) top.delta = Object.assign(top.delta || {}, c.delta);
      top.user_id = top.user_id || c.user_id; top.merged = true;
    } else clicks.unshift(c);
  }
  async function pollClicks() {
    if (busy) return; busy = true;
    try {
      const d = await get(`/api/sim/clicks?after=${lastSeq}`);
      if (d.clicks.length) {
        const st = await get("/api/sim/state").catch(() => null);
        if (st) { const dl = diff(curState, st); prevState = curState; curState = st; if (Object.keys(dl).length && d.clicks.length) d.clicks[d.clicks.length - 1].delta = dl; }
        for (const c of d.clicks) addClick(c);
        lastSeq = d.latest; if (clicks.length > 80) clicks.length = 80;
        renderLive([clicks[0].started]);
        if (tab === "tables") renderTables();
      }
    } catch (_) {} finally { busy = false; }
  }
  async function refreshHealth() {
    try { health = await get("/api/health"); $s("#dbms-connection-state").textContent = `MySQL ${health.mysql ? "✔" : "✖"} · MongoDB ${health.mongo ? "✔" : "✖"}`; } catch (_) { $s("#dbms-connection-state").textContent = "server unreachable"; }
  }

  /* ---------- tables tab ---------- */
  async function renderTables() {
    const box = $s("#dbms-tables");
    try {
      const st = await get("/api/sim/state"); const changed = diff(curState, st); if (!curState) curState = st; else if (Object.keys(changed).length) { prevState = curState; curState = st; }
      const ch = (k, v) => changed[k] ? `class="chg"` : "";
      box.innerHTML = `<div class="sim-h">MYSQL · ROW COUNTS (live)</div><table class="sim-tbl">${Object.entries(st.tables).map(([k, v]) => `<tr><td>${esc(k)}${k === "dbms_trace" ? " <small>(MyISAM · survives ROLLBACK)</small>" : ""}</td><td ${ch(k)}>${v}${changed[k] ? ` <small>(${changed[k] > 0 ? "+" : ""}${changed[k]})</small>` : ""}</td></tr>`).join("")}</table>
        <div class="sim-h">INNODB ENGINE COUNTERS (server-wide)</div><table class="sim-tbl">${Object.entries(st.engine).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v.toLocaleString()}</td></tr>`).join("")}</table>
        <div class="sim-h">MONGODB</div>${st.mongo ? `<table class="sim-tbl">${Object.entries(st.mongo).map(([k, v]) => `<tr><td>${esc(k)}</td><td ${changed["mongo." + k] ? 'class="chg"' : ""}>${v.toLocaleString()}</td></tr>`).join("")}</table>` : `<div class="sim-empty" style="padding:10px">MongoDB is offline — the shop still works.</div>`}`;
    } catch (e) { box.innerHTML = `<div class="sim-empty">${esc(e.message)}</div>`; }
  }

  /* ---------- wiring ---------- */
  function switchTab(t) {
    tab = t;
    $$s("[data-dbms-tab]").forEach(b => b.classList.toggle("active", b.dataset.dbmsTab === t));
    ["live", "tables"].forEach(n => $s("#dbms-" + n).classList.toggle("hidden", n !== t));
    if (t === "tables") renderTables();
  }
  window.simOnUser = () => {};
  window.dbmsSetConnectionState = () => {}; window.dbmsShowLoginHint = () => {};
  window.initDbmsSimulator = function () {
    document.body.classList.add("dbms-open");
    const panel = $s("#dbms-panel"), toggle = $s("#dbms-toggle");
    const collapse = () => { panel.classList.add("collapsed"); document.body.classList.remove("dbms-open"); toggle.setAttribute("aria-expanded", "false"); };
    const expand = () => { panel.classList.remove("collapsed"); document.body.classList.add("dbms-open"); toggle.setAttribute("aria-expanded", "true"); };
    toggle.addEventListener("click", () => panel.classList.contains("collapsed") ? expand() : collapse());
    $s("#dbms-collapse").addEventListener("click", collapse);
    $$s("[data-dbms-tab]").forEach(b => b.addEventListener("click", () => switchTab(b.dataset.dbmsTab)));
    $s("#dbms-clear").addEventListener("click", async () => { await get("/api/sim/clicks", { method: "DELETE" }).catch(() => {}); clicks.length = 0; open.clear(); renderLive(); });
    renderLive(); refreshHealth();
    get("/api/sim/state").then(s => { curState = s; }).catch(() => {});
    setInterval(pollClicks, 700); setInterval(refreshHealth, 15000);
    setInterval(() => { if (tab === "tables") renderTables(); }, 3000);
  };
})();
