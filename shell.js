/* Pocket shell: unlock screen, offline store, GitHub sync, app loader.
   Holds no content of its own. Everything personal lives in a private
   repository that this shell reads and writes with a token kept on the
   device only. */
(function () {
  "use strict";

  var VERSION = "1.1.0";
  var API = "https://api.github.com";
  var DB_NAME = "pocket";
  var TRACKED = ["data/", "inbox/", "config/"];
  var APP_PATH = "app/app.js";

  // ---------- IndexedDB ----------
  var dbp = null;
  function idb() {
    if (dbp) return dbp;
    dbp = new Promise(function (res, rej) {
      var r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = function () {
        var d = r.result;
        if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
        if (!d.objectStoreNames.contains("files")) d.createObjectStore("files", { keyPath: "path" });
        if (!d.objectStoreNames.contains("log")) d.createObjectStore("log", { keyPath: "id", autoIncrement: true });
      };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
    return dbp;
  }
  function tx(store, mode, fn) {
    return idb().then(function (d) {
      return new Promise(function (res, rej) {
        var t = d.transaction(store, mode);
        var s = t.objectStore(store);
        var out;
        Promise.resolve(fn(s, function (v) { out = v; })).catch(rej);
        t.oncomplete = function () { res(out); };
        t.onerror = function () { rej(t.error); };
        t.onabort = function () { rej(t.error || new Error("aborted")); };
      });
    });
  }
  function reqP(r) { return new Promise(function (res, rej) { r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); }; }); }
  function kvGet(k) { return tx("kv", "readonly", function (s, set) { return reqP(s.get(k)).then(set); }); }
  function kvSet(k, v) { return tx("kv", "readwrite", function (s) { s.put(v, k); }); }
  function kvDel(k) { return tx("kv", "readwrite", function (s) { s.delete(k); }); }
  function fileGet(p) { return tx("files", "readonly", function (s, set) { return reqP(s.get(p)).then(set); }); }
  function filePut(rec) { return tx("files", "readwrite", function (s) { s.put(rec); }); }
  function fileDel(p) { return tx("files", "readwrite", function (s) { s.delete(p); }); }
  function fileAll() { return tx("files", "readonly", function (s, set) { return reqP(s.getAll()).then(set); }); }
  function logAll() { return tx("log", "readonly", function (s, set) { return reqP(s.getAll()).then(set); }); }
  function logAdd(e) { return tx("log", "readwrite", function (s) { s.add(e); }); }
  function logClear(ids) { return tx("log", "readwrite", function (s) { ids.forEach(function (i) { s.delete(i); }); }); }

  // ---------- small helpers ----------
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
  function isIdArray(a) { return Array.isArray(a) && a.every(function (x) { return x && typeof x === "object" && !Array.isArray(x) && x.id !== undefined; }); }
  function isObj(o) { return o && typeof o === "object" && !Array.isArray(o); }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function localDay(d) { d = d || new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function serialize(v) { return JSON.stringify(v, null, 1) + "\n"; }
  function b64utf8(str) {
    var bytes = new TextEncoder().encode(str), bin = "";
    for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function fromB64utf8(b64) {
    var bin = atob(b64.replace(/\n/g, "")), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  function blobToB64(blob) {
    return new Promise(function (res, rej) {
      var r = new FileReader();
      r.onload = function () { res(String(r.result).split(",")[1] || ""); };
      r.onerror = function () { rej(r.error); };
      r.readAsDataURL(blob);
    });
  }
  // Git blob id of a text, so a pushed file's new id is known without asking.
  function gitSha(text) {
    var body = new TextEncoder().encode(text);
    var head = new TextEncoder().encode("blob " + body.length + "\0");
    var all = new Uint8Array(head.length + body.length);
    all.set(head, 0); all.set(body, head.length);
    return crypto.subtle.digest("SHA-1", all).then(function (h) {
      return Array.prototype.map.call(new Uint8Array(h), function (b) { return (b < 16 ? "0" : "") + b.toString(16); }).join("");
    });
  }

  // Three-way merge: what changed on the phone is kept on top of what
  // changed in the repository. Lists of rows with ids merge row by row.
  function merge3(base, local, remote, conflicts, path) {
    if (same(local, base)) return clone(remote);
    if (same(remote, base) || same(local, remote)) return clone(local);
    if (isIdArray(local) && isIdArray(remote) && (base === undefined || isIdArray(base))) {
      var b = {}, l = {}, out = clone(remote), idx = {};
      (base || []).forEach(function (x) { b[x.id] = x; });
      local.forEach(function (x) { l[x.id] = x; });
      out.forEach(function (x, i) { idx[x.id] = i; });
      local.forEach(function (x) {
        var inBase = b.hasOwnProperty(x.id);
        if (!inBase || !same(x, b[x.id])) {
          if (idx.hasOwnProperty(x.id)) {
            if (inBase && !same(out[idx[x.id]], b[x.id]) && !same(out[idx[x.id]], x)) conflicts.push(path + " row " + x.id);
            out[idx[x.id]] = clone(x);
          } else { out.push(clone(x)); idx[x.id] = out.length - 1; }
        }
      });
      Object.keys(b).forEach(function (id) { if (!l.hasOwnProperty(id) && idx.hasOwnProperty(id)) out[idx[id]] = undefined; });
      return out.filter(function (x) { return x !== undefined; });
    }
    if (isObj(local) && isObj(remote)) {
      var res = {}, bb = isObj(base) ? base : {};
      var keys = {};
      Object.keys(local).concat(Object.keys(remote), Object.keys(bb)).forEach(function (k) { keys[k] = 1; });
      Object.keys(keys).forEach(function (k) {
        var v = merge3(bb[k], local[k], remote[k], conflicts, path + "." + k);
        if (v !== undefined) res[k] = v;
      });
      return res;
    }
    conflicts.push(path);
    return clone(local);
  }

  // Pasted tokens can carry spaces, line breaks or invisible characters.
  function cleanToken(t) { return String(t || "").replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, "").replace(/^["'`]+|["'`]+$/g, ""); }

  // ---------- state ----------
  var cfg = null;          // {owner, repo, branch, token, login, uid, ...}
  var listeners = {};
  var status = { state: "locked", pending: 0, lastSync: null, error: null, conflicts: [] };
  var syncing = null;
  var syncAgain = false;
  var revs = {};           // path -> local edit counter (in memory)
  var etags = {};          // GET path -> {etag, json}: unchanged answers (304) are free
  var lastHead = null;     // repository commit the phone last matched
  var appUpdateSeen = null;
  var conflictInfo = [];   // fields changed on the phone and in GitHub, kept until cleared

  function emit(ev, payload) { (listeners[ev] || []).slice().forEach(function (f) { try { f(payload); } catch (e) { console.error(e); } }); }
  function on(ev, f) { (listeners[ev] = listeners[ev] || []).push(f); return function () { listeners[ev] = (listeners[ev] || []).filter(function (g) { return g !== f; }); }; }
  function setStatus(p) { Object.keys(p).forEach(function (k) { status[k] = p[k]; }); emit("status", getStatus()); }
  function getStatus() { return JSON.parse(JSON.stringify(status)); }

  function countPending() {
    return Promise.all([fileAll(), logAll()]).then(function (r) {
      var n = r[0].filter(function (f) { return f.dirty; }).length;
      var inbox = r[0].filter(function (f) { return !f.deleted && f.path.indexOf("inbox/pending/") === 0 && f.value && f.value.status === "pending"; }).length;
      var oldest = r[1].reduce(function (m, l) { return !m || l.ts < m ? l.ts : m; }, null);
      return { files: n, changes: r[1].length, inbox: inbox, oldest: oldest };
    });
  }
  function refreshPending() {
    return countPending().then(function (c) {
      var st = status.state;
      if (st !== "syncing" && st !== "locked") st = !navigator.onLine ? "offline" : (c.changes || c.files) ? "pending" : (status.error ? "error" : "synced");
      setStatus({ pending: c.changes || c.files, state: st, oldestWaiting: (c.changes || c.files) ? c.oldest : null, inboxWaiting: c.inbox });
      setBadge((c.changes || c.files) + c.inbox);
    });
  }

  // Number on the Home Screen icon: changes waiting plus new trades to review.
  function setBadge(n) {
    try {
      if (cfg && cfg.badge === false) n = 0;
      if (n > 0 && navigator.setAppBadge) navigator.setAppBadge(n).catch(function () {});
      else if (navigator.clearAppBadge) navigator.clearAppBadge().catch(function () {});
    } catch (e) { /* not supported */ }
  }

  // ---------- GitHub ----------
  function gh(method, path, body, extraHeaders, raw) {
    var h = { "Authorization": "Bearer " + cfg.token, "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    if (body !== undefined) h["Content-Type"] = "application/json";
    Object.keys(extraHeaders || {}).forEach(function (k) { h[k] = extraHeaders[k]; });
    return fetch(API + path, { method: method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" }).then(function (r) {
      var exp = r.headers.get("github-authentication-token-expiration");
      if (exp && cfg && cfg.tokenExpires !== exp) { cfg.tokenExpires = exp; persistCfg(); }
      if (raw && r.status === 304) return { notModified: true };
      if (r.status === 204) return null;
      return r.text().then(function (t) {
        var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = t; }
        if (!r.ok) { var err = new Error((j && j.message) || ("GitHub " + r.status)); err.status = r.status; throw err; }
        return raw ? { json: j, etag: r.headers.get("etag") } : j;
      });
    });
  }
  // GET that asks "changed since last time?"; GitHub answers 304 for free.
  function ghCached(path) {
    var c = etags[path];
    return gh("GET", path, undefined, c ? { "If-None-Match": c.etag } : undefined, true).then(function (res) {
      if (res && res.notModified && c) return clone(c.json);
      if (res && res.etag) etags[path] = { etag: res.etag, json: clone(res.json) };
      return res ? res.json : null;
    });
  }
  function repoPath() { return "/repos/" + encodeURIComponent(cfg.owner) + "/" + encodeURIComponent(cfg.repo); }
  function author() {
    var email = cfg.uid && cfg.login ? (cfg.uid + "+" + cfg.login + "@users.noreply.github.com") : "noreply@users.noreply.github.com";
    return { name: cfg.authorName || "pocket", email: email, date: new Date().toISOString() };
  }
  function tracked(p) { return TRACKED.some(function (t) { return p.indexOf(t) === 0; }); }

  function readBlob(sha) {
    return gh("GET", repoPath() + "/git/blobs/" + sha).then(function (b) { return fromB64utf8(b.content || ""); });
  }
  function parseFile(path, text) {
    if (/\.json$/.test(path)) { try { return JSON.parse(text); } catch (e) { return text; } }
    if (/\.jsonl$/.test(path)) return text;
    return text;
  }

  // One sync = pull what changed in the repository, merge, then push every
  // change waiting on the phone as one commit.
  function sync(opts) {
    if (!cfg || !cfg.token) return Promise.resolve(getStatus());
    if (syncing) { syncAgain = true; return syncing; }
    if (!navigator.onLine) { setStatus({ state: "offline" }); return refreshPending().then(getStatus); }
    setStatus({ state: "syncing", error: null });
    syncing = runSync(opts || {}, 0).then(function (r) {
      if (r.details && r.details.length) { conflictInfo = conflictInfo.concat(r.details).slice(-30); kvSet("conflicts", conflictInfo); }
      setStatus({ lastSync: new Date().toISOString(), error: null, conflicts: conflictInfo.map(function (x) { return x.path; }), state: "synced" });
      kvSet("lastSync", status.lastSync);
      if (r.changed.length) emit("remote", r.changed);
      if (r.appUpdate) emit("app-update", r.appUpdate);
    }, function (e) {
      var msg = e.status === 401 ? "Token not accepted. Replace it in Settings." : e.status === 404 ? "Repository not found, or the token can't reach it." : (e.message || "Sync failed");
      setStatus({ state: "error", error: msg });
    }).then(function () {
      syncing = null;
      return refreshPending();
    }).then(function () {
      if (syncAgain) { syncAgain = false; return sync(); }
      return getStatus();
    });
    return syncing;
  }

  function runSync(opts, attempt) {
    var head, baseTree, remote = {}, changed = [], conflicts = [], details = [], appUpdate = null, quiet = false;
    return ghCached(repoPath() + "/git/ref/heads/" + encodeURIComponent(cfg.branch || "main")).then(function (ref) {
      head = ref.object.sha;
      if (head !== lastHead || appUpdateSeen) return null;
      return countPending().then(function (c) { quiet = !c.files && !c.changes; });
    }).then(function () {
      if (quiet) return { quiet: true };
      return gh("GET", repoPath() + "/git/commits/" + head);
    }).then(function (c) {
      if (c && c.quiet) return c;
      baseTree = c.tree.sha;
      return gh("GET", repoPath() + "/git/trees/" + baseTree + "?recursive=1");
    }).then(function (tree) {
      if (quiet) return;
      (tree.tree || []).forEach(function (e) { if (e.type === "blob") remote[e.path] = e.sha; });
      return Promise.all([fileAll(), kvGet("appSha")]);
    }).then(function (r) {
      if (quiet) return;
      var local = {}; r[0].forEach(function (f) { local[f.path] = f; });
      if (remote[APP_PATH] && r[1] !== remote[APP_PATH]) appUpdate = remote[APP_PATH];
      var jobs = [];
      Object.keys(remote).forEach(function (p) {
        if (!tracked(p)) return;
        var f = local[p];
        if (f && f.sha === remote[p]) return;
        if (f && f.binary) return;
        jobs.push(function () {
          return readBlob(remote[p]).then(function (text) {
            var val = parseFile(p, text);
            if (!f || !f.dirty) {
              changed.push(p);
              return filePut({ path: p, value: val, base: val, sha: remote[p], dirty: false, deleted: false });
            }
            if (f.deleted) return filePut(Object.assign({}, f, { sha: remote[p], base: val }));
            var before = conflicts.length;
            var merged = merge3(f.base, f.value, val, conflicts, p);
            conflicts.slice(before).forEach(function (cp) {
              var whole = cp === p;
              details.push({ path: cp, file: p, at: new Date().toISOString(), whole: whole, remote: whole ? clone(val) : undefined, local: whole ? clone(f.value) : undefined });
            });
            changed.push(p);
            return filePut(Object.assign({}, f, { value: merged, base: val, sha: remote[p] }));
          });
        });
      });
      Object.keys(local).forEach(function (p) {
        var f = local[p];
        if (!tracked(p) || remote[p] || !f.sha) return;
        if (!f.dirty) { changed.push(p); jobs.push(function () { return fileDel(p); }); }
        else if (f.deleted) jobs.push(function () { return fileDel(p); });
        else jobs.push(function () { return filePut(Object.assign({}, f, { sha: null, base: undefined })); });
      });
      // a few at a time, to stay gentle on the API (GitHub asks for few parallel calls)
      var i = 0;
      function next() { if (i >= jobs.length) return Promise.resolve(); var batch = jobs.slice(i, i + 3); i += 3; return Promise.all(batch.map(function (j) { return j(); })).then(next); }
      return next();
    }).then(function () {
      if (quiet) return null;
      return push(head, baseTree, remote);
    }).then(function (res) {
      if (!quiet) { lastHead = res && res.sha ? res.sha : head; kvSet("lastHead", lastHead); }
      if (appUpdate) appUpdateSeen = appUpdate;
      return { changed: changed, conflicts: conflicts, details: details, appUpdate: quiet ? appUpdateSeen : appUpdate, pushed: res };
    }).catch(function (e) {
      if (e && e.retry && attempt < 3) return runSync(opts, attempt + 1);
      throw e;
    });
  }

  function push(head, baseTree, remote) {
    var files, logs, startRevs = {}, pushedSha = null;
    return Promise.all([fileAll(), logAll()]).then(function (r) {
      files = r[0].filter(function (f) { return f.dirty; });
      logs = r[1];
      if (!files.length && !logs.length) return null;
      files.forEach(function (f) { startRevs[f.path] = revs[f.path] || 0; });
      var entries = [], texts = {};
      var blobJobs = files.map(function (f) {
        if (f.deleted) { if (remote[f.path]) entries.push({ path: f.path, mode: "100644", type: "blob", sha: null }); return Promise.resolve(); }
        if (f.binary) {
          return blobToB64(f.binary).then(function (b64) {
            return gh("POST", repoPath() + "/git/blobs", { content: b64, encoding: "base64" });
          }).then(function (b) { entries.push({ path: f.path, mode: "100644", type: "blob", sha: b.sha }); texts[f.path] = { sha: b.sha }; });
        }
        var text = typeof f.value === "string" && !/\.json$/.test(f.path) ? f.value : serialize(f.value);
        texts[f.path] = { text: text };
        entries.push({ path: f.path, mode: "100644", type: "blob", content: text });
        return Promise.resolve();
      });
      return Promise.all(blobJobs).then(function () {
        if (!logs.length) return;
        // change notes go to one file per day: log/YYYY-MM-DD.jsonl
        var byDay = {};
        logs.forEach(function (l) { var d = l.day || localDay(new Date(l.ts)); (byDay[d] = byDay[d] || []).push(JSON.stringify({ ts: l.ts, msg: l.msg, paths: l.paths })); });
        return Promise.all(Object.keys(byDay).map(function (d) {
          var p = "log/" + d + ".jsonl";
          var prev = remote[p] ? readBlob(remote[p]) : Promise.resolve("");
          return prev.then(function (old) { entries.push({ path: p, mode: "100644", type: "blob", content: old + byDay[d].join("\n") + "\n" }); });
        }));
      }).then(function () {
        if (!entries.length) return null;
        var n = logs.length;
        var msg = n === 1 ? logs[0].msg : (n ? n + " changes" : files.length + " file" + (files.length > 1 ? "s" : "") + " updated");
        if (n > 1) msg += "\n\n" + logs.slice(0, 30).map(function (l) { return "- " + l.msg; }).join("\n");
        return gh("POST", repoPath() + "/git/trees", { base_tree: baseTree, tree: entries }).then(function (t) {
          var a = author();
          return gh("POST", repoPath() + "/git/commits", { message: msg.slice(0, 4000), tree: t.sha, parents: [head], author: a, committer: a });
        }).then(function (c) {
          pushedSha = c.sha;
          return gh("PATCH", repoPath() + "/git/refs/heads/" + encodeURIComponent(cfg.branch || "main"), { sha: c.sha, force: false }).catch(function (e) {
            if (e.status === 422 || e.status === 409) { e.retry = true; }
            throw e;
          });
        }).then(function () {
          // mark what was sent as synced, unless it was edited again meanwhile
          return Promise.all(files.map(function (f) {
            return fileGet(f.path).then(function (cur) {
              if (!cur) return;
              if ((revs[f.path] || 0) !== startRevs[f.path]) {
                var t = texts[f.path];
                if (t && t.text !== undefined) return gitSha(t.text).then(function (sha) { return filePut(Object.assign({}, cur, { sha: sha, base: clone(f.value) })); });
                return;
              }
              if (cur.deleted) return fileDel(f.path);
              var t2 = texts[f.path];
              if (t2 && t2.sha) return filePut(Object.assign({}, cur, { sha: t2.sha, dirty: false, binary: undefined, binaryPushed: true }));
              return gitSha(t2.text).then(function (sha) { return filePut(Object.assign({}, cur, { sha: sha, base: clone(cur.value), dirty: false })); });
            });
          })).then(function () { return logClear(logs.map(function (l) { return l.id; })); }).then(function () { return { sha: pushedSha }; });
        });
      });
    });
  }

  // ---------- public API for the app ----------
  var saveTimer = null;
  function scheduleSync() {
    if (!cfg || cfg.autoSync === false) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { sync(); }, (cfg.syncDelaySec || 4) * 1000);
  }
  function put(path, value, note) {
    revs[path] = (revs[path] || 0) + 1;
    return fileGet(path).then(function (f) {
      var rec = f ? Object.assign({}, f, { value: clone(value), dirty: true, deleted: false }) : { path: path, value: clone(value), base: undefined, sha: null, dirty: true, deleted: false };
      return filePut(rec);
    }).then(function () {
      return note ? logAdd({ ts: new Date().toISOString(), day: localDay(), msg: String(note).slice(0, 500), paths: [path] }) : null;
    }).then(function () { emit("local", [path]); return refreshPending(); }).then(function () { scheduleSync(); });
  }
  function putBinary(path, blob, note) {
    revs[path] = (revs[path] || 0) + 1;
    return filePut({ path: path, value: null, binary: blob, base: undefined, sha: null, dirty: true, deleted: false, size: blob.size, type: blob.type }).then(function () {
      return logAdd({ ts: new Date().toISOString(), day: localDay(), msg: note || ("Added " + path), paths: [path] });
    }).then(function () { emit("local", [path]); return refreshPending(); }).then(function () { scheduleSync(); });
  }
  function del(path, note) {
    revs[path] = (revs[path] || 0) + 1;
    return fileGet(path).then(function (f) {
      if (!f) return;
      if (!f.sha) return fileDel(path);
      return filePut(Object.assign({}, f, { dirty: true, deleted: true }));
    }).then(function () {
      return note ? logAdd({ ts: new Date().toISOString(), day: localDay(), msg: String(note).slice(0, 500), paths: [path] }) : null;
    }).then(function () { emit("local", [path]); return refreshPending(); }).then(function () { scheduleSync(); });
  }
  function note(msg, paths) {
    return logAdd({ ts: new Date().toISOString(), day: localDay(), msg: String(msg).slice(0, 500), paths: paths || [] }).then(refreshPending).then(scheduleSync);
  }
  function get(path) { return fileGet(path).then(function (f) { return f && !f.deleted ? clone(f.value) : undefined; }); }
  function list(prefix) {
    return fileAll().then(function (all) {
      return all.filter(function (f) { return !f.deleted && f.path.indexOf(prefix) === 0; }).map(function (f) { return { path: f.path, value: f.binary ? null : clone(f.value), dirty: !!f.dirty, binary: !!(f.binary || f.binaryPushed), size: f.size, type: f.type }; });
    });
  }
  function pendingLog() { return logAll().then(function (l) { return l.map(function (x) { return { ts: x.ts, msg: x.msg, synced: false }; }); }); }
  function recentLog(n) {
    // waiting changes first, then the last synced days from the repo copy
    return Promise.all([logAll(), fileAll()]).then(function (r) {
      var out = r[0].map(function (x) { return { ts: x.ts, msg: x.msg, synced: false }; });
      return out.reverse().slice(0, n || 20);
    }).then(function (out) {
      if (out.length >= (n || 20) || !cfg || !navigator.onLine) return out;
      return gh("GET", repoPath() + "/commits?per_page=" + (n || 20)).then(function (cs) {
        return out.concat((cs || []).map(function (c) { return { ts: c.commit.author.date, msg: c.commit.message.split("\n")[0], synced: true }; })).slice(0, n || 20);
      }).catch(function () { return out; });
    });
  }
  function exportAll() {
    return fileAll().then(function (all) {
      var out = { exported: new Date().toISOString(), files: {} };
      all.forEach(function (f) { if (!f.deleted && !f.binary && !f.binaryPushed) out.files[f.path] = f.value; });
      return out;
    });
  }
  function importAll(obj, msg) {
    var files = (obj && obj.files) || {};
    var paths = Object.keys(files).filter(tracked);
    return paths.reduce(function (p, path) { return p.then(function () { return put(path, files[path]); }); }, Promise.resolve()).then(function () {
      return note(msg || ("Restored " + paths.length + " files from a backup"), paths);
    }).then(function () { emit("remote", paths); return paths.length; });
  }
  function clearLocal() {
    return idb().then(function (d) {
      d.close(); dbp = null;
      return new Promise(function (res) { var r = indexedDB.deleteDatabase(DB_NAME); r.onsuccess = r.onerror = r.onblocked = function () { res(); }; });
    });
  }
  function storageInfo() {
    var st = navigator.storage || {};
    return Promise.all([st.persisted ? st.persisted().catch(function () { return null; }) : null, st.estimate ? st.estimate().catch(function () { return null; }) : null]).then(function (r) {
      return { persisted: r[0], usage: r[1] && r[1].usage, quota: r[1] && r[1].quota };
    });
  }
  function askPersist() { try { return navigator.storage && navigator.storage.persist ? navigator.storage.persist() : Promise.resolve(false); } catch (e) { return Promise.resolve(false); } }
  function getConflicts() { return clone(conflictInfo); }
  function clearConflicts(i) {
    conflictInfo = i === undefined ? [] : conflictInfo.filter(function (x, n) { return n !== i; });
    setStatus({ conflicts: conflictInfo.map(function (x) { return x.path; }) });
    return kvSet("conflicts", conflictInfo);
  }
  // A whole-file conflict (a single value like cash) can take GitHub's value.
  function useRemote(i) {
    var c = conflictInfo[i];
    if (!c || !c.whole) return Promise.reject(new Error("Only a single value can be switched here."));
    return put(c.file, c.remote, "Sync conflict: kept GitHub's value for " + c.file).then(function () { emit("remote", [c.file]); return clearConflicts(i); });
  }
  function settings() { return Object.assign({}, cfg || {}, { token: cfg && cfg.token ? "set" : "" }); }
  function setSettings(p) {
    Object.keys(p).forEach(function (k) { if (k !== "token") cfg[k] = p[k]; });
    return persistCfg().then(function () { emit("settings", settings()); return settings(); });
  }
  function replaceToken(token) {
    var old = cfg.token; cfg.token = cleanToken(token);
    return gh("GET", repoPath()).then(function (r) {
      if (!r.permissions || !r.permissions.push) throw new Error("This token can read but not write the repository.");
      return persistCfg();
    }).then(function () { sync(); return true; }, function (e) { cfg.token = old; throw e; });
  }
  function persistCfg() {
    if (cfg.lockMode === "passkey" && cfg.tokenEnc) {
      var plain = Object.assign({}, cfg); delete plain.token; return kvSet("cfg", plain);
    }
    return kvSet("cfg", cfg);
  }

  // ---------- optional Face ID lock (passkey PRF) ----------
  var SALT = new TextEncoder().encode("pocket-lock-v1-salt-0000000000000").slice(0, 32);
  function prfKey(credId, create) {
    var pk = {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: credId ? [{ type: "public-key", id: Uint8Array.from(atob(credId), function (c) { return c.charCodeAt(0); }) }] : undefined,
      userVerification: "required",
      extensions: { prf: { eval: { first: SALT } } },
    };
    return navigator.credentials.get({ publicKey: pk }).then(function (cred) {
      var ext = cred.getClientExtensionResults();
      var first = ext && ext.prf && ext.prf.results && ext.prf.results.first;
      if (!first) throw new Error("Face ID lock isn't supported on this device.");
      return crypto.subtle.importKey("raw", first, "AES-GCM", false, ["encrypt", "decrypt"]);
    });
  }
  function enableLock() {
    if (!window.PublicKeyCredential) return Promise.reject(new Error("Passkeys aren't available here."));
    var uidBytes = crypto.getRandomValues(new Uint8Array(16));
    return navigator.credentials.create({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: "Pocket", id: location.hostname },
      user: { id: uidBytes, name: "pocket", displayName: "Pocket" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { residentKey: "required", userVerification: "required", authenticatorAttachment: "platform" },
      extensions: { prf: {} },
    } }).then(function (cred) {
      var ext = cred.getClientExtensionResults();
      if (!ext || !ext.prf || ext.prf.enabled === false) throw new Error("Face ID lock isn't supported on this device.");
      var id = btoa(String.fromCharCode.apply(null, new Uint8Array(cred.rawId)));
      return prfKey(id).then(function (key) {
        var iv = crypto.getRandomValues(new Uint8Array(12));
        return crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, new TextEncoder().encode(cfg.token)).then(function (ct) {
          cfg.lockMode = "passkey"; cfg.lockCred = id;
          cfg.tokenEnc = { iv: Array.from(iv), ct: Array.from(new Uint8Array(ct)) };
          return persistCfg();
        });
      });
    });
  }
  function disableLock() {
    cfg.lockMode = null; cfg.lockCred = null; cfg.tokenEnc = null;
    return kvSet("cfg", cfg);
  }
  function unlockWithPasskey() {
    return prfKey(cfg.lockCred).then(function (key) {
      return crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(cfg.tokenEnc.iv) }, key, new Uint8Array(cfg.tokenEnc.ct));
    }).then(function (pt) { cfg.token = new TextDecoder().decode(pt); });
  }

  // Lock the whole app again after time away (only when the Face ID lock is on).
  // While the app is in the background a cover hides the numbers from the
  // app switcher.
  var hiddenAt = null, relockEl = null, relockNeeded = false;
  function lockOn() { return cfg && cfg.lockMode === "passkey" && cfg.tokenEnc && cfg.lockCred; }
  function showRelock(needFace) {
    if (!lockOn()) return;
    relockNeeded = relockNeeded || !!needFace;
    if (!relockEl) {
      relockEl = document.createElement("div");
      relockEl.id = "relock";
      document.body.appendChild(relockEl);
    }
    relockEl.innerHTML = '<div class="card"><img src="icons/icon-192.png" alt="" class="logo"><h1>Pocket</h1>' + (relockNeeded ? '<p>Locked.</p><button id="relock-btn" class="btn">Unlock with Face ID</button><p class="err" id="relock-err"></p>' : "") + "</div>";
    relockEl.hidden = false;
    var root = document.getElementById("root"); if (root) root.setAttribute("aria-hidden", "true");
    var b = document.getElementById("relock-btn");
    if (b) b.onclick = function () {
      prfKey(cfg.lockCred).then(function () { relockNeeded = false; hideRelock(); }, function (e) { var x = document.getElementById("relock-err"); if (x) x.textContent = e.message || "Not unlocked."; });
    };
  }
  function hideRelock() {
    if (relockNeeded || !relockEl) return;
    relockEl.hidden = true;
    var root = document.getElementById("root"); if (root) root.removeAttribute("aria-hidden");
  }
  document.addEventListener("visibilitychange", function () {
    if (!lockOn() || !screen || !screen.hidden) return;
    if (document.visibilityState === "hidden") { hiddenAt = Date.now(); showRelock(false); return; }
    var mins = cfg.relockMin === undefined ? 5 : Number(cfg.relockMin);
    if (hiddenAt && mins >= 0 && Date.now() - hiddenAt >= mins * 60000) showRelock(true); else hideRelock();
  });

  // ---------- app loading ----------
  function runApp(code) {
    var s = document.createElement("script");
    var url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    s.src = url;
    s.onerror = function () { showError("The app code couldn't start. Open Settings below to sync again."); };
    document.body.appendChild(s);
    hideScreen();
  }
  function fetchApp() {
    return gh("GET", repoPath() + "/contents/" + APP_PATH + "?ref=" + encodeURIComponent(cfg.branch || "main")).then(function (meta) {
      var get = meta.content ? Promise.resolve(fromB64utf8(meta.content)) : readBlob(meta.sha);
      return get.then(function (code) {
        return kvSet("appCode", code).then(function () { return kvSet("appSha", meta.sha); }).then(function () { return code; });
      });
    });
  }
  function updateApp() { return fetchApp().then(function () { location.reload(); }); }

  // ---------- shell screens (unlock, errors) ----------
  var screen = document.getElementById("shell");
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function hideScreen() { if (screen) screen.hidden = true; }
  function showScreen(html) { screen.hidden = false; screen.innerHTML = html; }
  function showError(msg) {
    showScreen('<div class="card"><img src="icons/icon-192.png" alt="" class="logo"><h1>Pocket</h1><p class="err">' + esc(msg) + '</p><button id="retry" class="btn">Try again</button><button id="forget" class="btn ghost">Use another token</button></div>');
    document.getElementById("retry").onclick = function () { location.reload(); };
    document.getElementById("forget").onclick = function () { kvDel("cfg").then(function () { location.reload(); }); };
  }
  function showUnlock(prefill, err) {
    var standalone = window.navigator.standalone === true || (window.matchMedia && matchMedia("(display-mode: standalone)").matches);
    prefill = prefill || {};
    showScreen(
      '<form class="card" id="unlock" autocomplete="off">' +
      '<img src="icons/icon-192.png" alt="" class="logo"><h1>Pocket</h1>' +
      (standalone ? "" : '<p class="tip">On iPhone: tap Share, then <b>Add to Home Screen</b>, and unlock from the new icon. Safari and the Home Screen app keep separate storage.</p>') +
      '<label>Repository<input name="repo" placeholder="owner/name" value="' + esc(prefill.repo || "") + '" autocapitalize="off" autocorrect="off" spellcheck="false" required></label>' +
      '<label>Branch<input name="branch" value="' + esc(prefill.branch || "main") + '" autocapitalize="off" autocorrect="off" spellcheck="false"></label>' +
      '<label>Access token<input name="token" type="password" placeholder="github_pat_…" autocapitalize="off" autocorrect="off" spellcheck="false" required></label>' +
      '<p class="small">The token stays on this device. It is never sent anywhere except GitHub.</p>' +
      (err ? '<p class="err">' + esc(err) + "</p>" : "") +
      '<button class="btn" type="submit">Unlock</button></form>'
    );
    document.getElementById("unlock").onsubmit = function (ev) {
      ev.preventDefault();
      var f = ev.target, parts = f.repo.value.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "").split("/");
      if (parts.length !== 2 || !parts[0] || !parts[1]) return showUnlock({ repo: f.repo.value, branch: f.branch.value }, "Write the repository as owner/name.");
      var btn = f.querySelector("button"); btn.disabled = true; btn.textContent = "Checking…";
      var tok = cleanToken(f.token.value);
      if (!/^(github_pat_|ghp_)[A-Za-z0-9_]+$/.test(tok)) { btn.disabled = false; btn.textContent = "Unlock"; return showUnlock({ repo: f.repo.value, branch: f.branch.value }, "That doesn't look like a GitHub token. It should start with github_pat_ and be one long line with no spaces (about 93 characters; this one has " + tok.length + ")."); }
      cfg = { owner: parts[0], repo: parts[1], branch: f.branch.value.trim() || "main", token: tok, autoSync: true, syncDelaySec: 4 };
      gh("GET", repoPath()).then(function (r) {
        if (!r.private) throw new Error("That repository is public. Use the private one.");
        if (!r.permissions || !r.permissions.push) throw new Error("This token can read but not write the repository. Give it Contents: Read and write.");
        return gh("GET", "/user").then(function (u) { cfg.login = u.login; cfg.uid = u.id; }, function () { /* noreply falls back */ });
      }).then(function () {
        return kvSet("cfg", cfg);
      }).then(function () {
        try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) { /* optional */ }
        return fetchApp();
      }).then(function (code) {
        setStatus({ state: "pending" });
        start(code);
      }).catch(function (e) {
        var msg = e.status === 401 ? "GitHub didn't accept that token (" + tok.slice(0, 15) + "…, " + tok.length + " characters). Check it was copied whole, has not expired, and was not deleted or regenerated." : e.status === 404 ? "Repository not found, or the token can't reach it." : (e.message || "Couldn't unlock.");
        cfg = null;
        showUnlock({ repo: parts.join("/"), branch: f.branch.value }, msg);
      });
    };
  }
  function showLocked() {
    showScreen('<div class="card"><img src="icons/icon-192.png" alt="" class="logo"><h1>Pocket</h1><p>Locked.</p><button id="faceid" class="btn">Unlock with Face ID</button><button id="forget" class="btn ghost">Use a token instead</button><p class="err" id="lockerr"></p></div>');
    document.getElementById("faceid").onclick = function () {
      unlockWithPasskey().then(boot2, function (e) { document.getElementById("lockerr").textContent = e.message || "Not unlocked."; });
    };
    document.getElementById("forget").onclick = function () { kvDel("cfg").then(function () { location.reload(); }); };
  }

  // ---------- boot ----------
  function start(code) {
    window.SHELL = SHELL;
    runApp(code);
    refreshPending().then(function () { sync(); });
  }
  function boot2() {
    kvGet("appCode").then(function (code) {
      kvGet("lastSync").then(function (t) { status.lastSync = t || null; });
      kvGet("lastHead").then(function (h) { lastHead = lastHead || h || null; });
      kvGet("conflicts").then(function (c) { if (Array.isArray(c) && c.length) { conflictInfo = c; setStatus({ conflicts: c.map(function (x) { return x.path; }) }); } });
      if (code) return start(code);
      if (!navigator.onLine) return showError("Connect to the internet once to finish setting up.");
      return fetchApp().then(start, function (e) { showError(e.message || "Couldn't load the app."); });
    });
  }
  function boot() {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(function () { /* offline cache optional */ });
    kvGet("cfg").then(function (c) {
      if (!c || !c.owner) return showUnlock();
      cfg = c;
      if (cfg.lockMode === "passkey" && cfg.tokenEnc) return showLocked();
      boot2();
    }, function () { showError("This browser blocked local storage. Private Browsing may be on."); });
  }

  window.addEventListener("online", function () { refreshPending().then(function () { sync(); }); });
  window.addEventListener("offline", function () { setStatus({ state: "offline" }); });
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible" && cfg && cfg.token && cfg.autoSync !== false) sync(); });

  var SHELL = {
    version: VERSION,
    get: get, put: put, del: del, list: list, note: note, putBinary: putBinary,
    sync: sync, status: getStatus, on: on,
    recentLog: recentLog, pendingLog: pendingLog,
    exportAll: exportAll, importAll: importAll, clearLocal: clearLocal,
    settings: settings, setSettings: setSettings, replaceToken: replaceToken,
    enableLock: enableLock, disableLock: disableLock, lockNow: function () { showRelock(true); },
    storageInfo: storageInfo, askPersist: askPersist,
    conflicts: getConflicts, clearConflicts: clearConflicts, useRemote: useRemote,
    updateApp: updateApp,
    forget: function () { return kvDel("cfg").then(function () { return kvDel("appCode"); }).then(function () { location.reload(); }); },
    _merge3: merge3,
  };
  window.__POCKET_TEST__ = { merge3: merge3, gitSha: gitSha };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
