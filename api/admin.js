/*
  Publishing for the admin page
  -----------------------------
  POST /api/admin?action=photo    { data: "<base64 jpeg>" }  -> { sha }
  POST /api/admin?action=publish  { piece, photos: [sha] }   -> { id, commit }
  POST /api/admin?action=dates    { id, booked, laundering, before } -> { id, commit }

  "photo" saves one photo to GitHub (photos go one at a time to stay under
  Vercel's request size limit). "publish" then makes a single commit that
  adds the photos to images/ and the piece to products.js. Vercel sees the
  commit and redeploys the site.

  Settings (Vercel → Settings → Environment Variables):
    ADMIN_PASSWORD   see lib/auth.js
    GITHUB_TOKEN     fine-grained token with Contents: read and write on the repo
    GITHUB_REPO      optional, defaults to "almiravelas/inya-rental-site"
    GITHUB_BRANCH    optional, defaults to "main"
*/
import { checkAuth } from "../lib/auth.js";

var MAX_PHOTO_BYTES = 3 * 1024 * 1024;
var MAX_PHOTOS = 10;

function json(status, data) {
  return new Response(JSON.stringify(data), {
    status: status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------- GitHub ----------
function github(env) {
  return async function (path, opts) {
    opts = opts || {};
    var res = await fetch("https://api.github.com/repos/" + env.repo + path, {
      method: opts.method || "GET",
      headers: {
        Authorization: "Bearer " + env.token,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "hi-inya-admin",
        "Content-Type": "application/json",
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    if (res.ok) return res.json();
    if (opts.allow && opts.allow.indexOf(res.status) >= 0) return { _status: res.status };
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new Problem(502, "GitHub refused the request. Check that GITHUB_TOKEN is set, hasn't expired, and has Contents: read and write on " + env.repo + ".");
    }
    var detail = "";
    try { detail = (await res.json()).message || ""; } catch (e) {}
    throw new Problem(502, "GitHub error " + res.status + (detail ? ": " + detail : ""));
  };
}

// ---------- validation ----------
var DATE = /^\d{4}-\d{2}-\d{2}$/;

function text(v, label, max, required) {
  if (v == null) v = "";
  if (typeof v !== "string") throw new Problem(400, label + " must be text.");
  v = v.trim();
  if (required && !v) throw new Problem(400, "Add a " + label.toLowerCase() + ".");
  if (v.length > max) throw new Problem(400, label + " is too long.");
  return v;
}

function dates(list, label) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > 100) throw new Problem(400, label + " look wrong.");
  return list.map(function (d) {
    if (typeof d === "string" && DATE.test(d)) return d;
    if (Array.isArray(d) && d.length === 2 && DATE.test(d[0]) && DATE.test(d[1]) && d[0] <= d[1]) return [d[0], d[1]];
    throw new Problem(400, label + " look wrong.");
  });
}

function cleanPiece(p) {
  if (!p || typeof p !== "object") throw new Problem(400, "Missing piece details.");
  var id = text(p.id, "Link id", 60, true);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) throw new Problem(400, "The link id can only use lowercase letters, numbers and dashes.");
  if (p.category !== "dress" && p.category !== "top") throw new Problem(400, "Pick Dress or Top.");
  return {
    id: id,
    category: p.category,
    name: text(p.name, "Name", 140, true),
    shortName: text(p.shortName, "Short name", 80, false),
    brand: text(p.brand, "Brand", 120, false),
    size: text(p.size, "Size", 120, false) || "TBA",
    price: text(p.price, "Price", 120, false) || "TBA",
    booked: dates(p.booked, "Booked dates"),
    laundering: dates(p.laundering, "Laundering dates"),
  };
}

// ---------- products.js ----------
function str(s) { return JSON.stringify(s); }
function dateList(list) {
  return "[" + list.map(function (d) {
    return Array.isArray(d) ? "[" + str(d[0]) + ", " + str(d[1]) + "]" : str(d);
  }).join(", ") + "]";
}
export function entryText(p) {
  var lines = [
    "  {",
    "    id: " + str(p.id) + ",",
    "    category: " + str(p.category) + ",",
    "    name: " + str(p.name) + ",",
  ];
  if (p.shortName) lines.push("    shortName: " + str(p.shortName) + ",");
  lines.push(
    "    brand: " + str(p.brand) + ",",
    "    size: " + str(p.size) + ",",
    "    price: " + str(p.price) + ",",
    "    images: [" + p.images.map(str).join(", ") + "],",
    "    booked: " + dateList(p.booked) + ",",
    "    laundering: " + dateList(p.laundering) + ",",
    "  },"
  );
  return lines.join("\n") + "\n";
}

// Add an entry to the end of the product list, leaving the rest of the
// file (comments, other pieces, config) exactly as it was.
export function addToProducts(source, piece) {
  var start = source.indexOf("window.INYA_PRODUCTS");
  var end = start < 0 ? -1 : source.indexOf("\n];", start);
  if (end < 0) throw new Problem(500, "Couldn't find the product list in products.js.");
  var before = source.slice(0, end + 1);
  if (!/[\[,]\s*$/.test(before)) before = before.replace(/\s*$/, ",\n");
  return before + entryText(piece) + source.slice(end + 1);
}

export function existingIds(source) {
  var ids = {}, re = /\bid:\s*["']([^"']+)["']/g, m;
  while ((m = re.exec(source))) ids[m[1]] = true;
  return ids;
}

// One piece's entry in products.js: { start, end, text } covering "{ ... }".
export function findEntry(source, id) {
  var list = source.indexOf("window.INYA_PRODUCTS");
  if (list < 0) return null;
  var listEnd = source.indexOf("\n];", list);
  var re = /\bid:\s*(["'])([^"']+)\1/g, m;
  re.lastIndex = list;
  while ((m = re.exec(source)) && m.index < listEnd) {
    if (m[2] !== id) continue;
    var start = source.lastIndexOf("{", m.index);
    var end = matchBracket(source, start);
    if (start < list || end < 0) return null;
    return { start: start, end: end + 1, text: source.slice(start, end + 1) };
  }
  return null;
}

// Index of the bracket that closes the one at `open`, skipping strings.
function matchBracket(s, open) {
  var depth = 0, quote = null;
  for (var i = open; i < s.length; i++) {
    var c = s[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "/" && s[i + 1] === "/") { var nl = s.indexOf("\n", i); if (nl < 0) return -1; i = nl; }
    else if (c === "/" && s[i + 1] === "*") { var ce = s.indexOf("*/", i + 2); if (ce < 0) return -1; i = ce + 1; }
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// Where a field's [ ... ] value sits inside an entry, or null.
function fieldSpan(entryText, key) {
  var m = new RegExp("\\n([ \\t]*)" + key + ":\\s*\\[").exec(entryText);
  if (!m) return null;
  var open = m.index + m[0].length - 1;
  var close = matchBracket(entryText, open);
  return close < 0 ? null : { open: open, close: close + 1 };
}

// The entry's dates as data, or null if they're written in a way we can't read.
export function readEntryDates(entryText) {
  var out = {};
  var ok = ["booked", "laundering"].every(function (key) {
    var span = fieldSpan(entryText, key);
    if (!span) { out[key] = []; return true; }
    var raw = entryText.slice(span.open, span.close)
      .replace(/\/\/[^\n]*/g, "").replace(/'/g, '"').replace(/,(\s*\])/g, "$1");
    try { out[key] = JSON.parse(raw); return true; } catch (e) { return false; }
  });
  return ok ? out : null;
}

function sameDates(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

// Replace (or add) the booked and laundering lines of one entry, leaving
// everything else in the file exactly as it was.
export function setEntryDates(source, entry, booked, laundering) {
  var t = entry.text;
  [["booked", booked], ["laundering", laundering]].forEach(function (pair) {
    var span = fieldSpan(t, pair[0]);
    if (span) {
      t = t.slice(0, span.open) + dateList(pair[1]) + t.slice(span.close);
    } else {
      var close = t.lastIndexOf("}");
      var before = t.slice(0, close).replace(/\s*$/, "");
      if (!/[,{]$/.test(before)) before += ",";
      t = before + "\n    " + pair[0] + ": " + dateList(pair[1]) + ",\n  " + t.slice(close);
    }
  });
  return source.slice(0, entry.start) + t + source.slice(entry.end);
}

function decodeUtf8Base64(b64) {
  var bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, function (c) { return c.charCodeAt(0); }));
}

// ---------- actions ----------
async function savePhoto(gh, body) {
  var data = body && body.data;
  if (typeof data !== "string" || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw new Problem(400, "That photo didn't upload properly. Try again.");
  if (data.length * 0.75 > MAX_PHOTO_BYTES) throw new Problem(413, "That photo is too large.");
  var head = atob(data.slice(0, 8));
  if (head.charCodeAt(0) !== 0xff || head.charCodeAt(1) !== 0xd8) throw new Problem(400, "Photos must be sent as JPEG.");
  var blob = await gh("/git/blobs", { method: "POST", body: { content: data, encoding: "base64" } });
  return { sha: blob.sha };
}

// Make one commit on the branch from the latest products.js. change(source)
// returns { tree: [...entries], message }. Retries once if someone else
// pushed in between.
async function commitChange(gh, env, change) {
  for (var attempt = 0; attempt < 2; attempt++) {
    var ref = await gh("/git/ref/heads/" + env.branch);
    var head = ref.object.sha;
    var commit = await gh("/git/commits/" + head);
    var file = await gh("/contents/products.js?ref=" + head);
    var c = change(decodeUtf8Base64(file.content));

    var tree = await gh("/git/trees", { method: "POST", body: { base_tree: commit.tree.sha, tree: c.tree } });
    var made = await gh("/git/commits", {
      method: "POST",
      body: { message: c.message, tree: tree.sha, parents: [head] },
    });
    var moved = await gh("/git/refs/heads/" + env.branch, {
      method: "PATCH",
      body: { sha: made.sha, force: false },
      allow: [409, 422],
    });
    if (!moved._status) return made.sha;
  }
  throw new Problem(409, "The site changed while saving. Try again.");
}

async function publish(gh, env, body) {
  var piece = cleanPiece(body && body.piece);
  var photos = body && body.photos;
  if (!Array.isArray(photos) || !photos.length) throw new Problem(400, "Add at least one photo.");
  if (photos.length > MAX_PHOTOS) throw new Problem(400, "Use " + MAX_PHOTOS + " photos or fewer.");
  photos.forEach(function (sha) {
    if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new Problem(400, "A photo didn't upload properly. Try again.");
  });
  piece.images = photos.map(function (_, i) { return "images/" + piece.id + "-" + (i + 1) + ".jpg"; });

  var sha = await commitChange(gh, env, function (source) {
    if (existingIds(source)[piece.id]) throw new Problem(409, 'The link id "' + piece.id + '" is already used. Pick another.');
    return {
      message: "Add " + piece.name + " (from admin)",
      tree: [{ path: "products.js", mode: "100644", type: "blob", content: addToProducts(source, piece) }].concat(
        photos.map(function (sha, i) { return { path: piece.images[i], mode: "100644", type: "blob", sha: sha }; })
      ),
    };
  });
  return { id: piece.id, commit: sha };
}

async function saveDates(gh, env, body) {
  body = body || {};
  var id = text(body.id, "Link id", 60, true);
  var booked = dates(body.booked, "Booked dates");
  var laundering = dates(body.laundering, "Laundering dates");
  var before = body.before || {};
  var expect = { booked: dates(before.booked, "Booked dates"), laundering: dates(before.laundering, "Laundering dates") };

  var sha = await commitChange(gh, env, function (source) {
    var entry = findEntry(source, id);
    if (!entry) throw new Problem(404, "Couldn't find that piece in products.js. It may have been removed. Reload the page.");
    var current = readEntryDates(entry.text);
    if (current && !(sameDates(current.booked, expect.booked) && sameDates(current.laundering, expect.laundering))) {
      throw new Problem(409, "These dates were changed somewhere else since you opened this page. Reload the page and make your change again.");
    }
    var nameMatch = /\bname:\s*("(?:[^"\\]|\\.)*")/.exec(entry.text);
    var name = id;
    try { if (nameMatch) name = JSON.parse(nameMatch[1]); } catch (e) {}
    return {
      message: "Update dates for " + name + " (from admin)",
      tree: [{ path: "products.js", mode: "100644", type: "blob", content: setEntryDates(source, entry, booked, laundering) }],
    };
  });
  return { id: id, booked: booked, laundering: laundering, commit: sha };
}

export default {
  async fetch(request) {
    var denied = await checkAuth(request);
    if (denied) return denied;
    if (request.method !== "POST") return json(405, { error: "Use POST." });

    var env = {
      token: process.env.GITHUB_TOKEN,
      repo: process.env.GITHUB_REPO || "almiravelas/inya-rental-site",
      branch: process.env.GITHUB_BRANCH || "main",
    };
    if (!env.token) return json(503, { error: "Publishing isn't set up yet: add GITHUB_TOKEN in Vercel, then redeploy." });

    var body;
    try { body = await request.json(); } catch (e) { return json(400, { error: "Bad request." }); }

    var gh = github(env);
    var action = new URL(request.url).searchParams.get("action");
    try {
      if (action === "photo") return json(200, await savePhoto(gh, body));
      if (action === "publish") return json(200, await publish(gh, env, body));
      if (action === "dates") return json(200, await saveDates(gh, env, body));
      return json(404, { error: "Unknown action." });
    } catch (err) {
      if (err instanceof Problem) return json(err.status, { error: err.message });
      console.error(err);
      return json(500, { error: "Something went wrong. Try again." });
    }
  },
};
