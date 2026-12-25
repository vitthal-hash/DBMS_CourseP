/* Gives every browser tab its own login.
   Cookies are shared by all tabs of localhost, so instead each tab creates a random id,
   keeps it in sessionStorage (private to the tab) and sends it as X-Tab-Id on every request.
   The server keeps a separate session per id. Loaded first, before any other script.
   Open a new tab -> new id -> you can sign in as a different user there. */
(function () {
  const KEY = "retaildb_tab_id";
  const rand = () => [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, "0")).join("");
  let id;
  try { id = sessionStorage.getItem(KEY); if (!id) { id = rand(); sessionStorage.setItem(KEY, id); } } catch (_) { id = rand(); }
  window.TAB_ID = id;

  // "Duplicate tab" copies sessionStorage, so two live tabs could end up with the same id.
  // Ask the other tabs; if one already owns this id, this tab takes a fresh id (logged out).
  let ready = Promise.resolve();
  if ("BroadcastChannel" in window) {
    const bc = new BroadcastChannel("retaildb-tabs"), me = rand();
    let settled = false;
    ready = new Promise(resolve => {
      bc.onmessage = e => {
        const d = e.data || {};
        if (d.t === "ping" && d.id === id && d.from !== me) bc.postMessage({ t: "pong", id, to: d.from });
        if (d.t === "pong" && d.to === me && d.id === id && !settled) {
          settled = true; id = rand(); window.TAB_ID = id;
          try { sessionStorage.setItem(KEY, id); } catch (_) {}
          resolve();
        }
      };
      bc.postMessage({ t: "ping", id, from: me });
      setTimeout(() => { settled = true; resolve(); }, 150);
    });
  }

  const nativeFetch = window.fetch.bind(window);
  window.fetch = function (input, init = {}) {
    const target = typeof input === "string" ? input : (input && input.url) || "";
    if (!(target.startsWith("/") || target.startsWith(location.origin))) return nativeFetch(input, init);
    return ready.then(() => {
      const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
      headers.set("X-Tab-Id", id);
      return nativeFetch(input, { ...init, headers });
    });
  };
})();