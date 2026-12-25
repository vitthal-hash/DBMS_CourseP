// Per-tab login sessions.
//
// Why: browsers share cookies across every tab of the same host (cookies ignore the port too),
// so a cookie-based session allows ONE login per browser. Here every browser tab sends its own
// random id in the "X-Tab-Id" header (see public/js/tab-session.js) and the server keeps a
// separate session object for each id. Result: admin in one tab, customer in another.
//
// req.session keeps the same shape the routes already use (req.session.user, regenerate, destroy),
// so no route or database code has to change. Sessions live in memory (cleared on server restart).
const crypto = require("crypto");

const TTL_MS = 1000 * 60 * 60 * 8;           // same 8 h lifetime as before
const store = new Map();                      // tabId -> { data, expires }
const ID_RE = /^[a-f0-9]{16,64}$/;

function tabIdOf(req) {
  const h = req.get("X-Tab-Id");
  return h && ID_RE.test(h) ? h : null;
}

function tabSession(req, res, next) {
  const id = tabIdOf(req);
  req.tabId = id || "anon-" + crypto.randomBytes(6).toString("hex");
  // No tab id (stale cached page, curl...) => a throw-away anonymous session. It is never shared,
  // so one tab can never accidentally inherit another tab's login.
  let entry;
  if (id) {
    entry = store.get(id);
    if (!entry || entry.expires < Date.now()) { entry = { data: {}, expires: 0 }; store.set(id, entry); }
    entry.expires = Date.now() + TTL_MS;
  } else entry = { data: {}, expires: 0 };

  // Proxy object: reads/writes go to the live entry, so regenerate() / destroy() take effect immediately.
  req.session = new Proxy({}, {
    get(_, key) {
      if (key === "regenerate") return cb => { entry.data = {}; cb && cb(null); };
      if (key === "destroy") return cb => { if (id) store.delete(id); entry = { data: {}, expires: 0 }; cb && cb(null); };
      return entry.data[key];
    },
    set(_, key, value) { entry.data[key] = value; return true; },
    has(_, key) { return key in entry.data; }
  });
  next();
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of store) if (v.expires < now) store.delete(k);
}, 1000 * 60 * 10).unref();

module.exports = tabSession;