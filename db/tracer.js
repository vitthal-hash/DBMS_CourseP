// =====================================================================
// DBMS tracer
// Every HTTP request ("click") becomes a trace. Inside it we record:
//   * every SQL statement (type, tables, rows, time, EXPLAIN plan)
//   * every MongoDB operation (collection, op, filter, time, plan)
//   * everything the DATABASE ITSELF logged (procedures / triggers write
//     to the dbms_trace table, tagged with this click's id through the
//     session variable @trace_id)
// Nothing here changes behaviour; it only observes.
// =====================================================================
const { AsyncLocalStorage } = require("async_hooks");
const { performance } = require("perf_hooks");

const als = new AsyncLocalStorage();
const clicks = [];
const MAX_CLICKS = 400;
let clickSeq = 0;
let rawPool = null; // un-traced pool used only to read dbms_trace

const SENSITIVE = /password|secret|token/i;

function clean(sql) { return String(sql).replace(/\s+/g, " ").trim().slice(0, 1200); }
function showParam(p) {
  if (p === null || p === undefined) return "NULL";
  if (typeof p === "number" || typeof p === "boolean") return String(p);
  return `'${String(p).slice(0, 40)}'`;
}
function sqlType(sql) {
  const w = (/^\s*\(?\s*(\w+)/.exec(sql) || [])[1]?.toUpperCase() || "SQL";
  if (w === "WITH") return "SELECT";
  if (w === "START" || w === "BEGIN" || w === "COMMIT" || w === "ROLLBACK" || w === "SAVEPOINT") return "TCL";
  return w;
}
function tablesOf(sql, type) {
  const s = clean(sql);
  const names = (re) => [...s.matchAll(re)].map(m => m[1].replace(/`/g, "")).filter(n => !/^(dual|select|\()$/i.test(n));
  const from = names(/\b(?:FROM|JOIN)\s+`?([a-z_][a-z0-9_]*)`?/gi);
  let writes = [], reads = from;
  if (type === "INSERT") { writes = names(/\bINSERT\s+(?:IGNORE\s+)?INTO\s+`?([a-z_][a-z0-9_]*)`?/gi); }
  else if (type === "UPDATE") { writes = names(/\bUPDATE\s+`?([a-z_][a-z0-9_]*)`?/gi).slice(0, 1); reads = from.filter(n => !writes.includes(n)); }
  else if (type === "DELETE") { writes = from.slice(0, 1); reads = from.slice(1); }
  else if (type === "CALL") { const m = /CALL\s+`?([a-z_][a-z0-9_]*)`?/i.exec(s); return { reads: [], writes: [], routine: m ? m[1] : null }; }
  return { reads: [...new Set(reads)], writes: [...new Set(writes)] };
}
function planRows(rows) {
  return (rows || []).slice(0, 8).map(r => ({
    table: r.table, type: r.type, key: r.key, rows: r.rows, extra: r.Extra || r.extra || null
  }));
}

function nowOffset(click) { return Math.round((performance.now() - click.t0) * 10) / 10; }

function startClick({ label, method, path, sid, getUser }) {
  const click = {
    id: `c${Date.now().toString(36)}${(++clickSeq).toString(36)}`,
    seq: clickSeq, sid, getUser,
    label, method, path,
    started_at: new Date().toISOString(), epoch0: Date.now(), t0: performance.now(),
    steps: [], explains: 0, done: false
  };
  return click;
}

function addStep(step) {
  const click = als.getStore();
  if (!click) return null;
  step.t = step.t ?? nowOffset(click);
  click.steps.push(step);
  return step;
}

async function finishClick(click, status) {
  click.ms = Math.round(performance.now() - click.t0);
  click.status = status;
  click.user_id = click.getUser ? click.getUser() : null;
  try {
    if (rawPool && click.steps.some(s => s.kind === "sql" && /^(CALL|INSERT|UPDATE|DELETE)$/.test(s.type))) {
      const [rows] = await rawPool.query(
        `SELECT trace_pk, CAST(UNIX_TIMESTAMP(ts)*1000 AS UNSIGNED) AS ts_ms, source, object_name, stage, concept, status, message, table_name, sql_text
           FROM dbms_trace WHERE trace_id = ? ORDER BY trace_pk`, [click.id]);
      const writeSteps = click.steps.filter(s => s.kind === "sql" && /^(CALL|INSERT|UPDATE|DELETE)$/.test(s.type));
      for (const r of rows) {
        const t = Number(r.ts_ms) - click.epoch0;
        let host = null;
        for (const s of writeSteps) { if (s.t <= t + 8) host = s; }
        host = host || writeSteps[0];
        (host.inner ||= []).push({
          t: Math.round(t), source: r.source, object: r.object_name, stage: r.stage, concept: r.concept,
          status: r.status, message: r.message, table: r.table_name, sql: r.sql_text
        });
        if (r.table_name && !host.tables.writes.includes(r.table_name) && r.source === "trigger") host.tables.triggered = [...new Set([...(host.tables.triggered || []), r.table_name])];
        if (r.table_name && r.source === "procedure" && host.tables.routine) host.tables.writes = [...new Set([...host.tables.writes, r.table_name])];
      }
    }
  } catch (_) { /* tracing must never break a request */ }
  click.done = true;
  delete click.getUser; delete click.t0;
  clicks.push(click);
  if (clicks.length > MAX_CLICKS) clicks.splice(0, clicks.length - MAX_CLICKS);
}

// ---------------- MySQL wrapper -------------------------------------------------
async function runStatement(raw, method, sql, params, state) {
  const click = als.getStore();
  const t0 = performance.now();
  const startOffset = click ? nowOffset(click) : 0;
  const type = sqlType(sql);
  let result, error = null;
  try { result = await raw[method](sql, params); } catch (e) { error = e; }
  const ms = Math.round((performance.now() - t0) * 100) / 100;
  if (click) {
    const header = !error && !Array.isArray(result?.[0]) ? result?.[0] : null;
    const sensitive = SENSITIVE.test(sql);
    const step = {
      kind: "sql", type, sql: clean(sql), ms, t: startOffset, thread: raw.threadId, inTx: !!state.inTx,
      params: params ? (sensitive ? params.map(() => "•••") : params.map(showParam)) : [],
      tables: tablesOf(sql, type),
      rows: !error && Array.isArray(result?.[0]) && type !== "CALL" ? result[0].length : null,
      affected: header?.affectedRows ?? null, insertId: header?.insertId || null,
      error: error ? { code: error.code, errno: error.errno, message: String(error.sqlMessage || error.message).slice(0, 300) } : null
    };
    if (!error && type === "SELECT" && click.explains < 5 && !/performance_schema|information_schema|dbms_trace/i.test(sql)) {
      click.explains++;
      try { const [plan] = await raw.query("EXPLAIN " + sql, params || []); step.plan = planRows(plan); } catch (_) {}
    }
    click.steps.push(step);
  }
  if (error) throw error;
  return result;
}

function wrapConnection(raw) {
  const state = { inTx: false };
  const tcl = (sql) => {
    const click = als.getStore();
    if (click) click.steps.push({ kind: "sql", type: "TCL", sql, ms: 0, t: nowOffset(click), thread: raw.threadId, inTx: state.inTx, params: [], tables: { reads: [], writes: [] }, rows: null, error: null });
  };
  return {
    threadId: raw.threadId,
    execute: (sql, params) => runStatement(raw, "execute", sql, params, state),
    query: (sql, params) => runStatement(raw, "query", sql, params, state),
    beginTransaction: async () => { await raw.beginTransaction(); state.inTx = true; tcl("START TRANSACTION"); },
    commit: async () => { await raw.commit(); tcl("COMMIT"); state.inTx = false; },
    rollback: async () => { await raw.rollback(); tcl("ROLLBACK"); state.inTx = false; },
    release: () => raw.release(),
    raw
  };
}

function wrapPool(pool) {
  rawPool = pool;
  const facade = {
    raw: pool,
    async getConnection() {
      const raw = await pool.getConnection();
      const click = als.getStore();
      try {
        const uid = click?.getUser ? click.getUser() : null;
        await raw.query("SET @trace_id = ?, @actor_id = ?, @app_user_id = ?, @change_reason = NULL, @allow_big_drop = NULL, @trace_off = 0",
          [click ? click.id : null, uid || null, uid || null]);
      } catch (_) {}
      return wrapConnection(raw);
    },
    async execute(sql, params) { const c = await facade.getConnection(); try { return await c.execute(sql, params); } finally { c.release(); } },
    async query(sql, params) { const c = await facade.getConnection(); try { return await c.query(sql, params); } finally { c.release(); } }
  };
  return facade;
}

// ---------------- MongoDB steps --------------------------------------------------
function addMongoStep(step) {
  const click = als.getStore();
  if (!click) return;
  click.steps.push({ kind: "mongo", t: nowOffset(click), ...step });
}

// ---------------- API for the simulator ----------------------------------------
function clicksFor(sid, afterSeq) {
  return clicks.filter(c => c.sid === sid && c.seq > afterSeq);
}
function clearClicks(sid) {
  for (let i = clicks.length - 1; i >= 0; i--) if (clicks[i].sid === sid) clicks.splice(i, 1);
}

module.exports = { als, startClick, finishClick, addStep, addMongoStep, wrapPool, clicksFor, clearClicks, clean };
