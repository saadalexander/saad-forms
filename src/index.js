// Saad Forms: a self-hosted form builder (Typeform / FormSuite replacement) on Cloudflare Workers.
// Cloudflare Worker + KV. Public forms at /f/<slug>, admin at /admin, Resend email on every submission.

import FORM_HTML from "./form.html";
import ADMIN_HTML from "./admin.html";
import { convertFormSuite, slugify } from "./convert.js";
import { flattenTf, scoreForm, mapResponse, convertTypeform } from "./typeform.js";

const MAX_TS = 9999999999999;
// Set TIMEZONE and BRAND_NAME in wrangler.toml [vars].
let TZ = "Australia/Melbourne";
let BRAND = "Forms";

export const PREMIUM_THEME = { style: "premium", bg: "#FFFFFF", text: "#27272C", answer: "#151B1F", button: "#D2402F", buttonText: "#FFFFFF", font: "DM Sans", headingFont: "Poppins" };
const json = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", ...h } });
const html = (b, s = 200, h = {}) => new Response(b, { status: s, headers: { "content-type": "text/html; charset=utf-8", ...h } });
const rid = (n = 10) => {
  const a = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const b = crypto.getRandomValues(new Uint8Array(n));
  return [...b].map((x) => a[x % a.length]).join("");
};
const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const stripTags = (s) => String(s ?? "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ").trim();

export function sanitize(h) {
  return String(h ?? "")
    .replace(/<\s*(script|style|iframe|object|embed|form)[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<\s*(script|style|iframe|object|embed|form|meta|link)[^>]*>/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, "");
}

// ---------- auth ----------
async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const s = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(s))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}
async function sha(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const secret = (env) => env.SESSION_SECRET || env.ADMIN_PASSWORD || "dev-secret";
async function makeSession(env) {
  const exp = Date.now() + 30 * 864e5;
  return exp + "." + (await hmac(secret(env), "s" + exp));
}
async function authed(req, env) {
  const tok = req.headers.get("x-admin-token");
  if (tok && env.ADMIN_TOKEN && tok.length > 20 && tok === env.ADMIN_TOKEN) return true;
  const c = req.headers.get("cookie") || "";
  const m = c.match(/(?:^|;\s*)sosf=([^;]+)/);
  if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split(".");
  if (!exp || Number(exp) < Date.now()) return false;
  return sig === (await hmac(secret(env), "s" + exp));
}
async function checkPassword(env, pw) {
  const stored = await env.DB.get("cfg:pwhash");
  if (stored) return stored === (await sha("sosf:" + pw));
  return !!env.ADMIN_PASSWORD && pw === env.ADMIN_PASSWORD;
}

// ---------- settings ----------
async function getSettings(env) {
  const s = (await env.DB.get("cfg:settings", "json")) || {};
  return { notifyTo: s.notifyTo || env.NOTIFY_TO || "", mailFrom: s.mailFrom || env.MAIL_FROM || "Forms <onboarding@resend.dev>", logo: s.logo || "", ogImage: s.ogImage || "" };
}

// ---------- forms ----------
async function getForm(env, id) {
  return id ? env.DB.get("form:" + id, "json") : null;
}
async function uniqueSlug(env, base, id) {
  let s = slugify(base) || "form";
  let n = 1;
  for (;;) {
    const owner = await env.DB.get("slug:" + s);
    if (!owner || owner === id) return s;
    n++;
    s = slugify(base) + "-" + n;
  }
}
function cleanForm(f) {
  f.items = (f.items || []).map((it) => {
    const o = { ...it, id: it.id || crypto.randomUUID() };
    if (o.title != null) o.title = sanitize(o.title);
    if (o.description != null) o.description = sanitize(o.description);
    return o;
  });
  return f;
}
async function saveForm(env, f, { snapshot = true } = {}) {
  const prev = await getForm(env, f.id);
  f = cleanForm(f);
  f.slug = await uniqueSlug(env, f.slug || f.name, f.id);
  f.version = (prev?.version || 0) + 1;
  f.updatedAt = Date.now();
  f.createdAt = prev?.createdAt || f.createdAt || Date.now();
  if (prev && prev.slug !== f.slug) await env.DB.delete("slug:" + prev.slug);
  await env.DB.put("slug:" + f.slug, f.id);
  await env.DB.put("form:" + f.id, JSON.stringify(f));
  await indexForm(env, f);
  if (snapshot && prev) await env.DB.put("ver:" + f.id + ":" + String(MAX_TS - Date.now()), JSON.stringify(prev), { metadata: { t: prev.updatedAt, v: prev.version } });
  return f;
}
async function listAll(env, prefix) {
  const out = [];
  let cursor;
  do {
    const r = await env.DB.list({ prefix, cursor });
    out.push(...r.keys);
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  return out;
}

// ---------- public form ----------
const SYSTEM_FONTS = ["arial", "helvetica", "system-ui", "georgia", "times new roman", "verdana"];
function renderForm(f, origin, extra = {}, settings = {}) {
  const t = f.theme || {};
  const mode = t.logoMode || (t.logo ? "custom" : "default");
  const logoUrl = mode === "none" ? "" : mode === "custom" ? t.logo || "" : settings.logo || "";
  const font = t.font || "DM Sans";
  const premium = t.style === "premium";
  const hfont = premium ? t.headingFont || "Poppins" : font;
  const fam = (n, w) => "family=" + encodeURIComponent(n).replace(/%20/g, "+") + ":wght@" + w;
  const fams = [];
  if (!SYSTEM_FONTS.includes(font.toLowerCase())) fams.push(fam(font, "400;500;600;700;800"));
  if (hfont !== font && !SYSTEM_FONTS.includes(hfont.toLowerCase())) fams.push(fam(hfont, "700"));
  const fontLink = fams.length
    ? `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?${fams.join("&")}&display=swap" rel="stylesheet">`
    : "";
  const pub = {
    id: f.id,
    version: f.version,
    closed: isClosed(f),
    closedMessage: f.closedMessage || (f.settings?.closesAt && !f.closed ? "Voting has closed. Thank you." : ""),
    settings: { skipWelcome: !!f.settings?.skipWelcome, showTime: f.settings?.showTime !== false, letters: f.settings?.letters !== false, progress: f.settings?.progress !== false, anonymous: !!f.settings?.anonymous, oneEach: !!f.settings?.oneEach, closesAt: Number(f.settings?.closesAt) || 0, layout: f.settings?.layout === "page" ? "page" : "steps", hero: f.settings?.hero || "", pageTitle: f.settings?.pageTitle || "", heroVideo: f.settings?.heroVideo || "", heroVideoSize: f.settings?.heroVideoSize === "half" ? "half" : "full", bottomVideo: f.settings?.bottomVideo || "", bottomVideoTitle: f.settings?.bottomVideoTitle || "" },
    items: f.items,
    ...extra,
  };
  const data = JSON.stringify(pub).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const rep = {
    __TITLE__: escHtml(stripTags(f.name).replace(/^[^\p{L}\p{N}]+/u, "")),
    __FONT_LINK__: fontLink,
    __BG__: t.bg || "#f7f5f0",
    __TEXT__: t.text || "#1a1a1a",
    __BTN__: t.button || "#5f7468",
    __BTNTEXT__: t.buttonText || "#ffffff",
    __ANSWER__: t.answer || t.button || "#5f7468",
    __FONT__: JSON.stringify(font),
    __HFONT__: JSON.stringify(hfont),
    __BODYCLASS__: premium ? "premium" : "",
    __LOGO__: logoUrl
      ? `<div class="logo-wrap"><img class="logo" src="${escHtml(logoUrl)}" alt="">${premium && t.brandmark !== false ? `<span class="brandmark-t">${escHtml(t.brandText || BRAND)}</span>` : ""}</div>`
      : premium && t.brandmark !== false ? `<div class="brandmark">${escHtml(t.brandText || BRAND)}</div>` : "",
  };
  const abs = (u) => (u && u.startsWith("/") ? origin + u : u);
  const og = abs(f.settings?.ogImage || settings.ogImage || "");
  const welcome = (f.items || []).find((i) => i.type === "welcome");
  const desc = stripTags(f.settings?.ogDescription || welcome?.description || "").replace(/\s+/g, " ").slice(0, 180);
  rep.__OG__ = [
    desc ? `<meta name="description" content="${escHtml(desc)}"><meta property="og:description" content="${escHtml(desc)}">` : "",
    og ? `<meta property="og:image" content="${escHtml(og)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${escHtml(og)}">` : "",
    `<meta property="og:url" content="${escHtml(origin + "/f/" + f.slug)}">`,
  ].join("");
  let out = FORM_HTML;
  for (const [k, v] of Object.entries(rep)) out = out.split(k).join(v);
  return out.replace("__DATA__", () => data);
}

// ---------- submissions ----------
function who(f, answers) {
  let name = "", email = "";
  for (const it of f.items) {
    const a = answers[it.id];
    if (a == null || a === "") continue;
    if (it.type === "contact" && typeof a === "object") {
      name ||= [a.first_name, a.last_name].filter(Boolean).join(" ");
      email ||= a.email || "";
    }
    if (it.type === "email") email ||= a;
    if (it.type === "short" && !name && /\bname\b/i.test(stripTags(it.title)) && !/business|company|brand|client'?s/i.test(stripTags(it.title))) name = String(a);
  }
  return { name: name.slice(0, 80), email: String(email).slice(0, 120) };
}

export function answerText(it, a) {
  if (a == null || a === "" || (Array.isArray(a) && !a.length)) return "";
  if (typeof a === "string" || typeof a === "number") return String(a);
  if (it.type === "contact" || it.type === "address") return (it.fields || []).map((fl) => (a[fl.key] ? fl.label + ": " + a[fl.key] : "")).filter(Boolean).join("\n");
  if (it.type === "file") return Array.isArray(a) ? a.map((x) => x.name || x).join(", ") : String(a);
  if (Array.isArray(a)) return a.join(", ");
  return String(a);
}

async function notify(env, f, sub, origin, opts = {}) {
  const key = env.RESEND_API_KEY;
  if (!key) return { ok: false, error: "RESEND_API_KEY not set" };
  const s = await getSettings(env);
  const to = (f.settings?.notifyTo || s.notifyTo || "").split(/[,\s]+/).filter(Boolean);
  if (!to.length) return { ok: false, error: "no recipient" };
  const rows = f.items
    .filter((it) => !["welcome", "statement", "end", "redirect"].includes(it.type))
    .map((it) => {
      const a = sub.answers[it.id];
      let v = escHtml(answerText(it, a)).replace(/\n/g, "<br>");
      if (it.type === "file" && Array.isArray(a)) v = a.map((x) => `<a href="${origin}/admin/file/${x.id}" style="color:#D2402F">${escHtml(x.name)}</a>`).join("<br>");
      return `<tr><td style="padding:14px 0;border-bottom:1px solid #E3E3E0"><div style="font-size:13px;color:#686872;margin-bottom:5px">${escHtml(stripTags(it.title))}</div><div style="font-size:15px;line-height:1.5;color:#27272C">${v || '<span style="color:#9a9aa2">No answer</span>'}</div></td></tr>`;
    })
    .join("");
  const link = `${origin}/admin#/forms/${f.id}/responses/${encodeURIComponent(sub.key)}`;
  const label = sub.who.name || sub.who.email || "Someone";
  const body = `<div style="background:#F4F4F2;padding:32px 12px;font-family:'DM Sans',Helvetica,Arial,sans-serif"><div style="max-width:620px;margin:0 auto;background:#FFFFFF;border:1px solid #E3E3E0;border-radius:12px;padding:32px">
<div style="font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#686872">New response</div>
<h1 style="font-family:Poppins,'DM Sans',Helvetica,Arial,sans-serif;font-size:22px;line-height:1.15;font-weight:700;text-transform:uppercase;margin:8px 0 6px;color:#27272C">${escHtml(stripTags(f.name))}</h1>
<div style="font-size:14px;color:#686872;margin-bottom:22px">${escHtml(label)}${sub.who.email && sub.who.name ? " · " + escHtml(sub.who.email) : ""} · ${new Date(sub.createdAt).toLocaleString("en-AU", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" })}</div>
<a href="${link}" style="display:inline-block;background:#D2402F;color:#FFFFFF;text-decoration:none;padding:13px 22px;border-radius:8px;font-size:13px;font-weight:700;letter-spacing:.06em;text-transform:uppercase">Open response</a>
<table style="width:100%;border-collapse:collapse;margin-top:18px">${rows}</table>
<div style="font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#9a9aa2;margin-top:24px">${escHtml(BRAND)}</div></div></div>`;
  const warn = opts.unsaved ? `<div style="background:#fbeceb;color:#D2402F;border-radius:8px;padding:12px 14px;margin-bottom:16px;font-size:14px"><b>Not saved in your forms.</b> Storage was unavailable when this came in, so this email is the only copy. Keep it.</div>` : "";
  const payload = { from: s.mailFrom, to, subject: `${opts.unsaved ? "[EMAIL ONLY] " : ""}New response: ${stripTags(f.name)} (${label})`, html: warn ? body.replace('<div style="font-size:11px;letter-spacing:.18em', warn + '<div style="font-size:11px;letter-spacing:.18em') : body };
  if (sub.who.email) payload.reply_to = sub.who.email;
  try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify(payload) });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, id: j.id } : { ok: false, error: j.message || "HTTP " + r.status };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 200) };
  }
}

// ---------- responses live in D1 (100,000 writes/day free); forms, images, files stay in KV ----------
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.RDB.batch([
    env.RDB.prepare(`CREATE TABLE IF NOT EXISTS responses (
      key TEXT PRIMARY KEY, form_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      name TEXT, email TEXT, read INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, notified INTEGER DEFAULT 0,
      partial INTEGER DEFAULT 0, imported_from TEXT, ext_key TEXT, data TEXT NOT NULL)`),
    env.RDB.prepare("CREATE INDEX IF NOT EXISTS idx_resp_form ON responses (form_id, created_at DESC)"),
    env.RDB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_resp_ext ON responses (ext_key)"),
    env.RDB.prepare(`CREATE TABLE IF NOT EXISTS forms_index (
      id TEXT PRIMARY KEY, name TEXT, slug TEXT, folder TEXT, status TEXT, closed INTEGER, deleted INTEGER,
      created_at INTEGER, updated_at INTEGER, questions INTEGER, source TEXT)`),
  ]);
  try { await env.RDB.prepare("ALTER TABLE forms_index ADD COLUMN pos INTEGER").run(); } catch {}
  try { await env.RDB.prepare("ALTER TABLE responses ADD COLUMN contact_id TEXT").run(); } catch {}
  try { await env.RDB.prepare("ALTER TABLE contacts ADD COLUMN name_key TEXT").run(); } catch {}
  await env.RDB.batch([
    env.RDB.prepare(`CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY, email TEXT, phone TEXT, name TEXT, instagram TEXT,
      tags TEXT DEFAULT '[]', notes TEXT DEFAULT '', first_seen INTEGER, last_seen INTEGER, merged_into TEXT)`),
    env.RDB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_email ON contacts (email) WHERE email IS NOT NULL"),
    env.RDB.prepare("CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts (phone)"),
    env.RDB.prepare("CREATE INDEX IF NOT EXISTS idx_resp_contact ON responses (contact_id)"),
  ]);
  try { await env.RDB.prepare("CREATE INDEX IF NOT EXISTS idx_contacts_name ON contacts (name_key)").run(); } catch {}
  schemaReady = true;
}
const extKeyOf = (sub) => (sub.meta?.importedFrom && sub.meta?.externalId ? sub.meta.importedFrom + ":" + sub.meta.externalId : sub.meta?.sessionId ? "session:" + sub.meta.sessionId : null);
function subStmt(env, sub) {
  return env.RDB.prepare(
    `INSERT INTO responses (key, form_id, created_at, name, email, read, deleted, notified, partial, imported_from, ext_key, data, contact_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
     ON CONFLICT(key) DO UPDATE SET created_at=excluded.created_at, name=excluded.name, email=excluded.email, read=excluded.read, deleted=excluded.deleted,
       notified=excluded.notified, partial=excluded.partial, imported_from=excluded.imported_from, ext_key=excluded.ext_key, data=excluded.data,
       contact_id=COALESCE(excluded.contact_id, responses.contact_id)`
  ).bind(sub.key, sub.formId, sub.createdAt, sub.who?.name || "", sub.who?.email || "", sub.read ? 1 : 0, sub.deleted ? 1 : 0, sub.notify?.ok ? 1 : 0, sub.partial ? 1 : 0, sub.meta?.importedFrom || null, extKeyOf(sub), JSON.stringify(sub), sub.contactId || null);
}
// closed by hand, or past its automatic closing time
const isClosed = (f) => !!(f && (f.closed || (f.settings?.closesAt && Date.now() > Number(f.settings.closesAt))));
// anonymous forms keep no device, location or person link
const metaFor = (f, req, extra) => f.settings?.anonymous ? {} : { ua: (req.headers.get("user-agent") || "").slice(0, 200), country: req.cf?.country || "", city: req.cf?.city || "", ...extra };
async function putSub(env, sub, f) {
  await ensureSchema(env);
  const anon = (f || {}).settings?.anonymous || sub.anonymous;
  if (!sub.contactId && !anon) {
    try {
      const form = f || (await getForm(env, sub.formId));
      const how = {};
      if (form) sub.contactId = await resolveContact(env, identify(form, sub.answers || {}, sub.who), sub.createdAt || Date.now(), how);
      if (sub.contactId) sub.contactMatch = how.how || "";
    } catch (e) { console.log("contact link failed", String(e)); }
  }
  await subStmt(env, sub).run();
}

// ---------- people (contacts): one person across every form, matched by email, then phone ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function normEmail(v) { const e = String(v || "").trim().toLowerCase(); return EMAIL_RE.test(e) ? e : ""; }
export function normPhone(v) {
  let d = String(v || "").replace(/[^\d+]/g, "");
  if (!d) return "";
  if (d.startsWith("+")) d = "+" + d.slice(1).replace(/\D/g, "");
  else if (d.startsWith("00")) d = "+" + d.slice(2);
  else if (/^04\d{8}$/.test(d)) d = "+61" + d.slice(1);          // AU mobile
  else if (/^4\d{8}$/.test(d)) d = "+61" + d;                    // AU mobile without 0
  else if (/^61\d{9}$/.test(d)) d = "+" + d;
  return d.replace(/\D/g, "").length >= 8 ? d : "";
}
export function identify(f, answers, whoGuess) {
  if (f && f.settings?.anonymous) return {}; // anonymous forms never identify anyone
  const out = { email: "", phone: "", name: "", instagram: "" };
  for (const it of f.items || []) {
    const a = answers[it.id];
    if (a == null || a === "") continue;
    const title = stripTags(it.title).toLowerCase();
    if (it.type === "contact" && typeof a === "object") {
      out.email ||= normEmail(a.email);
      out.phone ||= normPhone(a.phone);
      out.name ||= [a.first_name, a.last_name].filter(Boolean).join(" ").trim();
      continue;
    }
    if (typeof a !== "string" && typeof a !== "number") continue;
    const v = String(a).trim();
    if (it.type === "email" || (!out.email && EMAIL_RE.test(v) && /mail/.test(title))) out.email ||= normEmail(v);
    if (it.type === "phone" || (/(phone|mobile|whatsapp|number to contact|contact number)/.test(title) && ["number", "short"].includes(it.type))) out.phone ||= normPhone(v);
    if (it.type === "short" && /(instagram|insta\b|\big\b|ig handle)/.test(title)) out.instagram ||= v.replace(/^@+/, "").replace(/^https?:\/\/(www\.)?instagram\.com\//i, "").replace(/\/.*$/, "").slice(0, 60);
  }
  out.name ||= (whoGuess?.name || who(f, answers).name || "").trim();
  if (!out.email && whoGuess?.email) out.email = normEmail(whoGuess.email);
  out.name = out.name.slice(0, 80);
  return out;
}
export function nameKey(n) {
  // drop nicknames in brackets and handles/notes after a dash or @ ("Faizan (Fez) Ali Syed", "Faizan Syed- @fitness...")
  n = String(n || "").replace(/\([^)]*\)/g, " ").split(/\s*@|\s+[-|]\s*|-\s+|\s*–\s*/)[0];
  const k = String(n || "").toLowerCase().normalize("NFKD").replace(/[^a-z\s'-]/g, " ").replace(/['-]/g, "").replace(/\s+/g, " ").trim();
  if (!k || /^(test|n\/?a|na|none|anonymous|me|x)$/.test(k) || k.length < 2) return "";
  const w = k.split(" ");
  return w.length > 2 ? w[0] + " " + w[w.length - 1] : k; // first + last, so middle names don't split one person in two
}
// "Christian D" and "Christian Dobija": same first name, and one surname is the other's initial
function initialMatch(key, rows) {
  const [f, l] = key.split(" ");
  if (!l || key.split(" ").length !== 2) return null;
  const hits = rows.filter((r) => {
    const [rf, rl] = String(r.name_key || "").split(" ");
    if (rf !== f || !rl || rl === l || String(r.name_key).split(" ").length !== 2) return false;
    return (l.length === 1 && rl.startsWith(l)) || (rl.length === 1 && l.startsWith(rl));
  });
  return hits.length === 1 ? hits[0] : null;
}
async function followMerge(env, row) {
  for (let i = 0; row && row.merged_into && i < 5; i++) row = await env.RDB.prepare("SELECT * FROM contacts WHERE id = ?1").bind(row.merged_into).first();
  return row;
}
// Find a person by name. Full names match exactly. A first name alone only matches when exactly one person has it.
async function findByName(env, key, requireNoEmail) {
  if (!key) return { row: null, ambiguous: false };
  const first = key.split(" ")[0];
  const q = requireNoEmail ? " AND email IS NULL AND phone IS NULL" : "";
  if (key.includes(" ")) {
    const exact = await env.RDB.prepare("SELECT * FROM contacts WHERE merged_into IS NULL AND name_key = ?1" + q + " ORDER BY first_seen LIMIT 1").bind(key).first();
    if (exact) return { row: exact, ambiguous: false };
    const sameFirst = (await env.RDB.prepare("SELECT * FROM contacts WHERE merged_into IS NULL AND name_key LIKE ?1 || ' %'" + q + " LIMIT 10").bind(first).all()).results;
    const ini = initialMatch(key, sameFirst);
    if (ini) return { row: ini, ambiguous: false, upgrade: ini.name_key.split(" ")[1].length === 1 };
    // upgrade a first-name-only person if they're the only one with that first name
    const { results } = await env.RDB.prepare("SELECT * FROM contacts WHERE merged_into IS NULL AND (name_key = ?1 OR name_key LIKE ?1 || ' %') LIMIT 3").bind(first).all();
    const solo = results.filter((r) => r.name_key === first && !r.email && !r.phone);
    if (solo.length === 1 && results.length === 1) return { row: solo[0], ambiguous: false, upgrade: true };
    return { row: null, ambiguous: false };
  }
  const { results } = await env.RDB.prepare("SELECT * FROM contacts WHERE merged_into IS NULL AND (name_key = ?1 OR name_key LIKE ?1 || ' %')" + q + " LIMIT 3").bind(first).all();
  if (results.length === 1) return { row: results[0], ambiguous: false };
  return { row: null, ambiguous: results.length > 1 };
}
async function resolveContact(env, id, t, out) {
  const key = nameKey(id.name);
  let row = null, how = "";
  if (id.email) { row = await env.RDB.prepare("SELECT * FROM contacts WHERE email = ?1").bind(id.email).first(); how = "email"; }
  if (!row && id.phone) { row = await env.RDB.prepare("SELECT * FROM contacts WHERE phone = ?1 ORDER BY first_seen LIMIT 1").bind(id.phone).first(); how = "phone"; }
  if (!row && key) {
    // with an email/phone: only join a person known by name alone (no email yet). Without: normal name rules.
    const hit = await findByName(env, key, !!(id.email || id.phone));
    if (hit.ambiguous && !id.email && !id.phone) { if (out) out.how = "ambiguous"; return null; }
    row = hit.row; how = id.email || id.phone ? (row ? "name+email" : "") : "name";
    if (row && hit.upgrade) row.name = id.name;
  }
  if (!row && !id.email && !id.phone && !key) return null;
  row = await followMerge(env, row);
  if (out) out.how = row ? how : (id.email ? "email" : id.phone ? "phone" : "name");
  if (row) {
    const upd = {
      email: row.email || id.email || null,
      phone: row.phone || id.phone || null,
      name: row.name || id.name || null,
      instagram: row.instagram || id.instagram || null,
      first: Math.min(row.first_seen || t, t),
      last: Math.max(row.last_seen || t, t),
    };
    if (upd.name && upd.name.trim().split(/\s+/).length < (id.name || "").trim().split(/\s+/).length) upd.name = id.name; // prefer the fuller name
    try {
      await env.RDB.prepare("UPDATE contacts SET email = ?2, phone = ?3, name = ?4, instagram = ?5, first_seen = ?6, last_seen = ?7, name_key = ?8 WHERE id = ?1")
        .bind(row.id, upd.email, upd.phone, upd.name, upd.instagram, upd.first, upd.last, nameKey(upd.name)).run();
    } catch { /* email already used by another person: keep this one as is */ }
    return row.id;
  }
  const cid = rid(10);
  try {
    await env.RDB.prepare("INSERT INTO contacts (id, email, phone, name, instagram, first_seen, last_seen, name_key) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)")
      .bind(cid, id.email || null, id.phone || null, id.name || null, id.instagram || null, t, key || null).run();
    return cid;
  } catch {
    // created at the same moment by another request: use that one
    const again = id.email ? await env.RDB.prepare("SELECT id FROM contacts WHERE email = ?1").bind(id.email).first() : null;
    return again ? again.id : null;
  }
}
// Re-link every response to a person (same rules as live matching). Keeps tags, notes and merges already made.
async function rebuildContacts(env) {
  await ensureSchema(env);
  const forms = {};
  for (const k of await listAll(env, "form:")) { const f = await env.DB.get(k.name, "json"); if (f) forms[f.id] = f; }
  const existing = (await env.RDB.prepare("SELECT * FROM contacts").all()).results;
  const byId = Object.fromEntries(existing.map((c) => [c.id, { ...c }]));
  const top = (c) => { for (let i = 0; c && c.merged_into && byId[c.merged_into] && i < 5; i++) c = byId[c.merged_into]; return c; };
  const byEmail = {}, byPhone = {};
  const touched = new Set(), created = new Set();
  const hadResp = new Set((await env.RDB.prepare("SELECT DISTINCT contact_id FROM responses WHERE contact_id IS NOT NULL").all()).results.map((x) => x.contact_id));
  // real people only: linked in this run, or holding an email, phone, tags or notes. Empty leftovers from earlier runs are ignored.
  const live = () => Object.values(byId).filter((c) => !c.merged_into && (touched.has(c.id) || hadResp.has(c.id) || c.email || c.phone || (c.tags && c.tags !== "[]") || c.notes));
  for (const c of existing) { if (c.email) byEmail[c.email] = c; if (c.phone && !byPhone[c.phone]) byPhone[c.phone] = c; c.name_key = nameKey(c.name); byId[c.id].name_key = c.name_key; }
  const nameHit = (key, requireNoContact) => {
    if (!key) return { c: null, amb: false };
    const first = key.split(" ")[0];
    const pool = live().filter((c) => !requireNoContact || (!c.email && !c.phone));
    if (key.includes(" ")) {
      const ini = initialMatch(key, pool);
      if (ini && key.split(" ")[1].length === 1) return { c: ini }; // "Christian D" joins the one Christian D-surname
      const exact = pool.find((c) => c.name_key === key);
      if (exact) return { c: exact };
      if (ini) return { c: ini, upgrade: true };
      const same = live().filter((c) => c.name_key === first || (c.name_key || "").startsWith(first + " "));
      if (same.length === 1 && same[0].name_key === first && !same[0].email && !same[0].phone) return { c: same[0], upgrade: true };
      return { c: null };
    }
    const same = pool.filter((c) => c.name_key === first || (c.name_key || "").startsWith(first + " "));
    return same.length === 1 ? { c: same[0] } : { c: null, amb: same.length > 1 };
  };
  const { results } = await env.RDB.prepare("SELECT key, form_id, created_at, data FROM responses ORDER BY created_at ASC").all();
  const parsed = results.map((r) => ({ r, d: JSON.parse(r.data) }));
  // pass 1: email/phone and full names first, so first-name-only answers can find the right person in pass 2
  const order = [...parsed.filter((x) => { const f = forms[x.r.form_id]; if (!f) return false; const id = identify(f, x.d.answers || {}, x.d.who); x.id = id; return id.email || id.phone || nameKey(id.name).includes(" "); }),
                 ...parsed.filter((x) => forms[x.r.form_id] && !(x.id && (x.id.email || x.id.phone || nameKey(x.id.name).includes(" "))))];
  const links = [];
  let byName = 0, amb = 0;
  for (const x of order) {
    const f = forms[x.r.form_id]; const r = x.r;
    const id = x.id || identify(f, x.d.answers || {}, x.d.who);
    const key = nameKey(id.name);
    let c = top((id.email && byEmail[id.email]) || (id.phone && byPhone[id.phone]) || null), how = c ? (id.email && byEmail[id.email] ? "email" : "phone") : "";
    if (!c && key) {
      const h = nameHit(key, !!(id.email || id.phone));
      if (h.amb && !id.email && !id.phone) { links.push([r.key, null, "ambiguous"]); amb++; continue; }
      c = top(h.c); if (c) { how = id.email || id.phone ? "name+email" : "name"; if (h.upgrade) { c.name = id.name; c.name_key = key; } }
    }
    if (!c && !id.email && !id.phone && !key) { links.push([r.key, null, ""]); continue; }
    if (!c) {
      c = { id: rid(10), email: id.email || null, phone: id.phone || null, name: id.name || null, instagram: id.instagram || null, tags: "[]", notes: "", first_seen: r.created_at, last_seen: r.created_at, merged_into: null, name_key: key || null };
      byId[c.id] = c; created.add(c.id); how = id.email ? "email" : id.phone ? "phone" : "name";
    } else {
      if (!c.email && id.email && !byEmail[id.email]) c.email = id.email;
      c.phone ||= id.phone || null; c.instagram ||= id.instagram || null;
      if (!c.name || (id.name && id.name.trim().split(/\s+/).length > c.name.trim().split(/\s+/).length)) { c.name = id.name || c.name; c.name_key = nameKey(c.name); }
      c.first_seen = Math.min(c.first_seen || r.created_at, r.created_at); c.last_seen = Math.max(c.last_seen || 0, r.created_at);
    }
    if (how === "name") byName++;
    if (c.email) byEmail[c.email] = c;
    if (c.phone && !byPhone[c.phone]) byPhone[c.phone] = c;
    touched.add(c.id);
    links.push([r.key, c.id, how]);
  }
  const stmts = [];
  for (const cid of touched) {
    const c = byId[cid];
    stmts.push(created.has(cid)
      ? env.RDB.prepare("INSERT INTO contacts (id, email, phone, name, instagram, tags, notes, first_seen, last_seen, name_key) VALUES (?1, ?2, ?3, ?4, ?5, '[]', '', ?6, ?7, ?8)").bind(c.id, c.email, c.phone, c.name, c.instagram, c.first_seen, c.last_seen, c.name_key)
      : env.RDB.prepare("UPDATE contacts SET email = ?2, phone = ?3, name = ?4, instagram = ?5, first_seen = ?6, last_seen = ?7, name_key = ?8 WHERE id = ?1").bind(c.id, c.email, c.phone, c.name, c.instagram, c.first_seen, c.last_seen, c.name_key));
  }
  for (const [key, cid, how] of links) stmts.push(env.RDB.prepare("UPDATE responses SET contact_id = ?2, data = json_set(json_set(data, '$.contactId', ?2), '$.contactMatch', ?3) WHERE key = ?1").bind(key, cid, how || null));
  for (let i = 0; i < stmts.length; i += 80) await env.RDB.batch(stmts.slice(i, i + 80));
  // clear out empty leftovers: no responses, no tags or notes, and nobody merged into them
  await env.RDB.prepare(`DELETE FROM contacts WHERE merged_into IS NULL AND (tags IS NULL OR tags = '[]') AND (notes IS NULL OR notes = '')
    AND NOT EXISTS (SELECT 1 FROM responses r WHERE r.contact_id = contacts.id)
    AND NOT EXISTS (SELECT 1 FROM contacts m WHERE m.merged_into = contacts.id)`).run();
  return { people: touched.size, created: created.size, responses: links.length, linked: links.filter((x) => x[1]).length, byName, ambiguous: amb };
}
async function getSub(env, key) {
  await ensureSchema(env);
  const r = await env.RDB.prepare("SELECT data FROM responses WHERE key = ?1").bind(key).first();
  return r ? JSON.parse(r.data) : null;
}
async function subKeyByExt(env, source, externalId) {
  if (!externalId) return null;
  await ensureSchema(env);
  const r = await env.RDB.prepare("SELECT key FROM responses WHERE ext_key = ?1").bind(source + ":" + externalId).first();
  return r ? r.key : null;
}
// Same shape the admin already uses: { key, t, n, e, r, d, m, p, i }
async function listSubs(env, formId) {
  await ensureSchema(env);
  const { results } = await env.RDB.prepare("SELECT key, created_at, name, email, read, deleted, notified, partial, imported_from, json_extract(data, '$.startedAt') AS st FROM responses WHERE form_id = ?1 ORDER BY created_at DESC").bind(formId).all();
  // dur: how long they took, from opening the form to submitting (ms)
  return results.map((x) => { const st = Number(x.st) || 0; const dur = !x.partial && st > 0 && x.created_at > st ? x.created_at - st : 0;
    return { key: x.key, t: x.created_at, n: x.name, e: x.email, r: !!x.read, d: !!x.deleted, m: x.notified, ...(dur ? { dur } : {}), ...(x.partial ? { p: 1 } : {}), ...(x.imported_from ? { i: x.imported_from } : {}) }; });
}
function formIndexStmt(env, f) {
  const q = (f.items || []).filter((i) => !["welcome", "end", "redirect", "statement"].includes(i.type)).length;
  return env.RDB.prepare(
    `INSERT INTO forms_index (id, name, slug, folder, status, closed, deleted, created_at, updated_at, questions, source)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, slug=excluded.slug, folder=excluded.folder, status=excluded.status, closed=excluded.closed,
       deleted=excluded.deleted, created_at=excluded.created_at, updated_at=excluded.updated_at, questions=excluded.questions, source=excluded.source`
  ).bind(f.id, f.name || "", f.slug || "", f.folder || "", f.status || "published", f.closed ? 1 : 0, f.deleted ? 1 : 0, f.createdAt || 0, f.updatedAt || 0, q, f.importedFrom?.source || null);
}
async function indexForm(env, f) {
  try { await ensureSchema(env); await formIndexStmt(env, f).run(); } catch (e) { console.log("index failed", String(e)); }
}
async function rebuildFormIndex(env) {
  await ensureSchema(env);
  const stmts = [];
  for (const k of await listAll(env, "form:")) { const f = await env.DB.get(k.name, "json"); if (f) stmts.push(formIndexStmt(env, f)); }
  for (let i = 0; i < stmts.length; i += 50) await env.RDB.batch(stmts.slice(i, i + 50));
  return stmts.length;
}
async function subStats(env) {
  await ensureSchema(env);
  const { results } = await env.RDB.prepare("SELECT form_id, COUNT(*) AS n, SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) AS unread, MAX(created_at) AS last FROM responses WHERE deleted = 0 AND partial = 0 GROUP BY form_id").all();
  return Object.fromEntries(results.map((x) => [x.form_id, x]));
}

// ---------- import (FormSuite) ----------
async function importMedia(env, url) {
  try {
    const r = await fetch(url);
    if (!r.ok) return url;
    const buf = await r.arrayBuffer();
    if (buf.byteLength > 20 * 1024 * 1024) return url;
    const id = rid(12);
    await env.DB.put("med:" + id, buf, { metadata: { type: r.headers.get("content-type") || "image/jpeg", src: url.slice(0, 300) } });
    return "/m/" + id;
  } catch {
    return url;
  }
}
async function importForms(env, list, overwrite) {
  const existing = {};
  for (const k of await listAll(env, "form:")) {
    const f = await env.DB.get(k.name, "json");
    if (f?.importedFrom?.id) existing[f.importedFrom.id] = f;
  }
  const out = [];
  const mediaCache = {};
  for (const fs of list) {
    if (existing[fs.id] && !overwrite) {
      out.push({ name: existing[fs.id].name, slug: existing[fs.id].slug, id: existing[fs.id].id, skipped: true });
      continue;
    }
    const f = convertFormSuite(fs);
    f.id = existing[fs.id]?.id || rid(10);
    if (existing[fs.id]) f.slug = existing[fs.id].slug;
    for (const it of f.items) {
      if (it.media?.type === "image" && /^https?:/.test(it.media.url)) {
        mediaCache[it.media.url] ||= await importMedia(env, it.media.url);
        it.media.url = mediaCache[it.media.url];
      }
    }
    const saved = await saveForm(env, f, { snapshot: !!existing[fs.id] });
    out.push({ name: saved.name, slug: saved.slug, id: saved.id, items: saved.items.length });
  }
  return out;
}

// ---------- CSV ----------
function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ---------- router ----------
export default {
  async fetch(req, env, ctx) {
    TZ = env.TIMEZONE || TZ;
    BRAND = env.BRAND_NAME || BRAND;
    const url = new URL(req.url);
    const p = url.pathname;
    const origin = env.PUBLIC_ORIGIN || url.origin;
    try {
      // public form
      let m = p.match(/^\/f\/([\w-]+)\/?$/);
      if (m && req.method === "GET") {
        const id = (await env.DB.get("slug:" + m[1])) || m[1];
        const f = await getForm(env, id);
        if (!f || f.deleted || f.status === "draft" && !(await authed(req, env))) return html(notFound(), 404);
        return html(renderForm(f, origin, {}, await getSettings(env)), 200, { "cache-control": "no-store" });
      }
      if (p === "/" ) return Response.redirect(origin + "/admin", 302);

      m = p.match(/^\/m\/(\w+)$/);
      if (m) {
        const r = await env.DB.getWithMetadata("med:" + m[1], "arrayBuffer");
        if (!r.value) return new Response("Not found", { status: 404 });
        return new Response(r.value, { headers: { "content-type": r.metadata?.type || "image/jpeg", "cache-control": "public, max-age=31536000, immutable" } });
      }

      // submit
      // partial responses: saved as people move through the form, completed on submit
      m = p.match(/^\/api\/progress\/(\w+)$/);
      if (m && req.method === "POST") {
        const f = await getForm(env, m[1]);
        if (!f || f.deleted || isClosed(f) || f.settings?.partials === false || f.settings?.anonymous) return json({ ok: false }, 200);
        const body = await req.json().catch(() => null);
        const sid = String(body?.sid || "").replace(/[^\w-]/g, "").slice(0, 40);
        if (!body || !sid || body.hp || typeof body.answers !== "object") return json({ ok: false }, 200);
        if (JSON.stringify(body.answers).length > 900000) return json({ ok: false }, 413);
        const ids = new Set(f.items.map((i) => i.id));
        const answers = {};
        for (const [k, v] of Object.entries(body.answers)) if (ids.has(k) && v != null && v !== "" && !(Array.isArray(v) && !v.length)) answers[k] = v;
        if (!Object.keys(answers).length) return json({ ok: true, skipped: true });
        const existingKey = await subKeyByExt(env, "session", sid);
        const prev = existingKey ? await getSub(env, existingKey) : null;
        if (prev && !prev.partial) return json({ ok: true, done: true }); // already submitted
        const now = Date.now();
        const sub = prev || {
          key: "sub:" + f.id + ":" + String(MAX_TS - now) + "-" + rid(6), id: rid(8), formId: f.id, createdAt: now,
          startedAt: Number(body.startedAt) || null, params: body.params && typeof body.params === "object" ? body.params : {},
          meta: metaFor(f, req, { sessionId: sid }),
          read: true, deleted: false, partial: true,
        };
        sub.answers = answers;
        sub.formVersion = f.version;
        sub.updatedAt = now;
        sub.progress = { step: Number(body.step) || 0, of: Number(body.of) || 0 };
        sub.who = who(f, answers);
        await putSub(env, sub, f);
        return json({ ok: true });
      }

      m = p.match(/^\/api\/submit\/(\w+)$/);
      if (m && req.method === "POST") {
        const f = await getForm(env, m[1]);
        if (!f || f.deleted || isClosed(f)) return json({ ok: false, error: f && f.settings?.closesAt ? "Voting has closed" : "This form is closed" }, 404);
        const body = await req.json().catch(() => null);
        if (!body || typeof body.answers !== "object") return json({ ok: false, error: "Bad request" }, 400);
        if (body.hp) return json({ ok: true }); // honeypot
        const raw = JSON.stringify(body.answers);
        if (raw.length > 900000) return json({ ok: false, error: "Response too large" }, 413);
        const answers = {};
        const ids = new Set(f.items.map((i) => i.id));
        for (const [k, v] of Object.entries(body.answers)) if (ids.has(k)) answers[k] = v;
        const now = Date.now();
        const sid = String(body.sid || "").replace(/[^\w-]/g, "").slice(0, 40);
        let partialKey = null;
        if (sid) { try { partialKey = await subKeyByExt(env, "session", sid); } catch {} }
        const sub = {
          key: partialKey || "sub:" + f.id + ":" + String(MAX_TS - now) + "-" + rid(6),
          id: rid(8),
          formId: f.id,
          formVersion: f.version,
          createdAt: now,
          startedAt: Number(body.startedAt) || null,
          answers,
          params: body.params && typeof body.params === "object" ? body.params : {},
          meta: metaFor(f, req, sid ? { sessionId: sid } : {}),
          ...(f.settings?.anonymous ? { anonymous: true } : {}),
          read: false,
          deleted: false,
          partial: false,
        };
        const w0 = who(f, answers);
        sub.who = f.settings?.anonymous ? (w0.name ? { name: w0.name } : {}) : w0; // anonymous forms keep only a name the person chose to give
        let stored = true;
        try { await putSub(env, sub, f); } catch (e) { stored = false; console.log("store failed", String(e)); }
        if (!stored) {
          // Storage unavailable (e.g. daily write limit): email the full response so nothing is lost.
          sub.notify = await notify(env, f, sub, origin, { unsaved: true });
          return json({ ok: sub.notify.ok, error: sub.notify.ok ? undefined : "Couldn't save your answers. Please try again shortly." }, sub.notify.ok ? 200 : 503);
        }
        if (f.settings?.notify !== false) {
          ctx.waitUntil(
            (async () => {
              sub.notify = await notify(env, f, sub, origin);
              try { await putSub(env, sub); } catch {}
            })()
          );
        }
        return json({ ok: true });
      }

      // upload (respondent files)
      m = p.match(/^\/api\/upload\/(\w+)$/);
      if (m && req.method === "POST") {
        const f = await getForm(env, m[1]);
        if (!f || f.deleted || isClosed(f)) return json({ ok: false, error: "Form closed" }, 404);
        const len = Number(req.headers.get("content-length") || 0);
        if (len > 20 * 1024 * 1024) return json({ ok: false, error: "File is over 20MB" }, 413);
        const buf = await req.arrayBuffer();
        if (buf.byteLength > 20 * 1024 * 1024) return json({ ok: false, error: "File is over 20MB" }, 413);
        const id = rid(16);
        try { await env.DB.put("upl:" + id, buf, { metadata: { name: (url.searchParams.get("name") || "file").slice(0, 200), type: req.headers.get("content-type") || "application/octet-stream", size: buf.byteLength, formId: f.id, t: Date.now() } }); }
        catch (e) { return json({ ok: false, error: "File uploads are paused for a moment. Please try again shortly, or skip this question." }, 503); }
        return json({ ok: true, id });
      }

      // FormSuite import (token protected, CORS for the FormSuite tab)
      if (p === "/api/import") {
        const cors = { "access-control-allow-origin": "https://app.formsuite.co", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type, x-import-token" };
        if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
        if (req.method !== "POST") return json({ ok: false }, 405, cors);
        if (!env.IMPORT_TOKEN || req.headers.get("x-import-token") !== env.IMPORT_TOKEN) return json({ ok: false, error: "unauthorised" }, 401, cors);
        const list = await req.json();
        const res = await importForms(env, Array.isArray(list) ? list : [list], url.searchParams.get("overwrite") === "1");
        return json({ ok: true, forms: res }, 200, cors);
      }

      // past responses import (FormSuite / Typeform), token protected
      if (p === "/api/import-responses") {
        const allow = ["https://app.formsuite.co", "https://admin.typeform.com"];
        const o = req.headers.get("origin") || "";
        const cors = { "access-control-allow-origin": allow.includes(o) ? o : allow[0], "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type, x-import-token", vary: "origin" };
        if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
        if (!env.IMPORT_TOKEN || req.headers.get("x-import-token") !== env.IMPORT_TOKEN) return json({ ok: false, error: "unauthorised" }, 401, cors);
        const b = await req.json();
        let f = b.formId ? await getForm(env, b.formId) : null;
        if (!f && b.importedFromId) {
          for (const k of await listAll(env, "form:")) {
            const x = await env.DB.get(k.name, "json");
            if (x?.importedFrom?.id === b.importedFromId) { f = x; break; }
          }
        }
        if (!f) return json({ ok: false, error: "form not found" }, 404, cors);
        const ids = new Set(f.items.map((i) => i.id));
        let added = 0, skipped = 0;
        for (const r of b.responses || []) {
          const existing = await subKeyByExt(env, b.source || "import", r.externalId);
          if (existing) {
            if (b.mergeExtra && Array.isArray(r.extra) && r.extra.length) {
              const sub = await getSub(env, existing);
              if (sub) { const have = new Set((sub.extra || []).map((x) => x.q + "|" + x.a)); sub.extra = [...(sub.extra || []), ...r.extra.filter((x) => !have.has(x.q + "|" + x.a))]; await putSub(env, sub); added++; continue; }
            }
            skipped++; continue;
          }
          const t = Number(new Date(r.createdAt)) || Date.now();
          const answers = {};
          for (const [k, v] of Object.entries(r.answers || {})) if (ids.has(k) && v != null && v !== "") answers[k] = v;
          const sub = {
            key: "sub:" + f.id + ":" + String(MAX_TS - t) + "-" + rid(6),
            id: rid(8), formId: f.id, createdAt: t, startedAt: r.startedAt ? Number(new Date(r.startedAt)) : null,
            answers, extra: Array.isArray(r.extra) ? r.extra : [], params: r.hidden || {}, meta: { importedFrom: b.source || "import", externalId: r.externalId || "" },
            read: true, deleted: false, notify: null, partial: !!r.partial,
          };
          sub.who = who(f, answers);
          if (!sub.who.name && r.name) sub.who.name = String(r.name).slice(0, 80);
          if (!sub.who.email && r.email) sub.who.email = String(r.email).slice(0, 120);
          await putSub(env, sub);
          added++;
        }
        return json({ ok: true, form: f.name, added, skipped }, 200, cors);
      }

      // Typeform import: map onto a matching form, or create an archived copy
      if (p === "/api/import-typeform") {
        const o = req.headers.get("origin") || "";
        const cors = { "access-control-allow-origin": o === "https://admin.typeform.com" ? o : "https://admin.typeform.com", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type, x-import-token" };
        if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
        if (!env.IMPORT_TOKEN || req.headers.get("x-import-token") !== env.IMPORT_TOKEN) return json({ ok: false, error: "unauthorised" }, 401, cors);
        const b = await req.json();
        const tf = b.tf;
        const leaves = flattenTf(tf.fields);
        const forms = [];
        for (const k of await listAll(env, "form:")) { const x = await env.DB.get(k.name, "json"); if (x && !x.deleted) forms.push(x); }
        let form = b.target ? forms.find((x) => x.id === b.target) : null;
        let score = form ? scoreForm(form, leaves) : 0;
        let copy = forms.find((x) => x.importedFrom?.source === "typeform" && x.importedFrom.id === tf.id);
        if (copy && b.reimport && !b.dryRun) { copy.items = convertTypeform(tf); copy = await saveForm(env, copy); }
        if (!form && copy) { form = copy; score = 1; }
        if (!form && !b.forceNew) {
          for (const x of forms) { if (x.importedFrom?.source === "typeform") continue; const sc = scoreForm(x, leaves); if (sc > score) { score = sc; form = x; } }
          if (score < (b.threshold ?? 0.7)) form = null;
        }
        if (b.dryRun) return json({ ok: true, title: tf.title, target: form ? form.name : null, targetId: form?.id || null, score: Math.round(score * 100) / 100, questions: leaves.length }, 200, cors);
        if (!form) {
          const t = tf.title.toLowerCase();
          const folder = "Archive";
          form = await saveForm(env, {
            id: rid(10), name: tf.title.trim() + " (Typeform)", slug: slugify(tf.title) + "-typeform", folder, status: "published", closed: true,
            closedMessage: "This form has moved. Please ask for the new link.",
            settings: { showTime: true, letters: true, notify: false }, theme: { ...PREMIUM_THEME }, items: convertTypeform(tf),
            importedFrom: { source: "typeform", id: tf.id },
          }, { snapshot: false });
        }
        let added = 0, skipped = 0, extras = 0;
        for (const r of b.responses || []) {
          const prevKey = await subKeyByExt(env, "typeform", r.token);
          if (prevKey && !b.reimport) { skipped++; continue; }
          const { answers, extra } = mapResponse(form, leaves, r);
          if (prevKey) {
            const old = await getSub(env, prevKey);
            if (old) { old.answers = answers; old.extra = extra; old.who = who(form, answers); await putSub(env, old); added++; if (extra.length) extras++; continue; }
          }
          const t = Number(new Date(r.submitted_at || r.landed_at)) || Date.now();
          const sub = {
            key: "sub:" + form.id + ":" + String(MAX_TS - t) + "-" + rid(6), id: rid(8), formId: form.id, createdAt: t,
            startedAt: r.landed_at ? Number(new Date(r.landed_at)) : null, answers, extra, params: r.hidden || {},
            meta: { importedFrom: "typeform", externalId: r.token, typeformId: tf.id }, read: true, deleted: false, notify: null,
          };
          sub.who = who(form, answers);
          await putSub(env, sub);
          added++; if (extra.length) extras++;
        }
        return json({ ok: true, title: tf.title, target: form.name, targetId: form.id, score, added, skipped, withExtra: extras }, 200, cors);
      }

      if (p === "/health") {
        const checks = [];
        try {
          await env.DB.put("cfg:health", String(Date.now()));
          checks.push({ name: "storage", ok: true });
        } catch (e) {
          checks.push({ name: "storage", ok: false, detail: String(e) });
        }
        checks.push({ name: "email key set", ok: !!env.RESEND_API_KEY });
        const forms = await listAll(env, "form:");
        checks.push({ name: "forms", ok: forms.length > 0, detail: forms.length + " forms" });
        return json({ ok: checks.every((c) => c.ok), checks });
      }

      // ---------- admin ----------
      if (p === "/admin" || p === "/admin/") return html(ADMIN_HTML, 200, { "cache-control": "no-store" });
      if (p === "/admin/login" && req.method === "POST") {
        const { password } = await req.json().catch(() => ({}));
        if (!(await checkPassword(env, String(password || "")))) return json({ ok: false, error: "Wrong password" }, 401);
        return json({ ok: true }, 200, { "set-cookie": `sosf=${encodeURIComponent(await makeSession(env))}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` });
      }
      if (p === "/admin/logout") return json({ ok: true }, 200, { "set-cookie": "sosf=; Path=/; Max-Age=0" });

      if (p.startsWith("/admin/")) {
        if (!(await authed(req, env))) {
          if (req.method === "GET" && !p.startsWith("/admin/api/")) return Response.redirect(origin + "/admin#/login", 302);
          return json({ ok: false, error: "auth" }, 401);
        }
        return await adminApi(req, env, ctx, url, origin);
      }
      return html(notFound(), 404);
    } catch (e) {
      console.log("error", e && e.stack);
      return json({ ok: false, error: "Server error: " + String(e).slice(0, 200) }, 500);
    }
  },
};

function notFound() {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not found</title><body style="font-family:system-ui;background:#f7f5f0;color:#1a1a1a;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="font-weight:500">This form isn't available.</h1><p style="opacity:.6">Check the link with the person who sent it.</p></div>`;
}

async function adminApi(req, env, ctx, url, origin) {
  const p = url.pathname;
  const M = req.method;
  let m;

  if (p === "/admin/api/me") return json({ ok: true, origin });

  // one-off: copy responses from KV into D1. Reads KV only, writes D1 only; KV copies stay as a backup.
  if (p === "/admin/api/migrate-responses" && M === "POST") {
    await ensureSchema(env);
    const cursor = url.searchParams.get("cursor") || undefined;
    const r = await env.DB.list({ prefix: "sub:", cursor, limit: 200 });
    const stmts = [];
    for (const k of r.keys) {
      const sub = await env.DB.get(k.name, "json");
      if (sub) stmts.push(subStmt(env, sub));
    }
    for (let i = 0; i < stmts.length; i += 50) await env.RDB.batch(stmts.slice(i, i + 50));
    const total = await env.RDB.prepare("SELECT COUNT(*) AS n FROM responses").first();
    if (!cursor) await rebuildFormIndex(env);
    return json({ ok: true, copied: stmts.length, next: r.list_complete ? null : r.cursor, totalInDb: total.n });
  }

  if (p === "/admin/api/preview" && M === "POST") {
    const b = await req.json();
    const f = cleanForm({ ...b.form, version: 0 });
    return html(renderForm(f, origin, { preview: true, start: b.start || null }, await getSettings(env)), 200, { "cache-control": "no-store" });
  }

  // respondent file download
  m = p.match(/^\/admin\/file\/(\w+)$/) || p.match(/^\/admin\/api\/file\/(\w+)$/);
  if (m) {
    const r = await env.DB.getWithMetadata("upl:" + m[1], "arrayBuffer");
    if (!r.value) return new Response("Not found", { status: 404 });
    return new Response(r.value, { headers: { "content-type": r.metadata?.type || "application/octet-stream", "content-disposition": `inline; filename="${(r.metadata?.name || "file").replace(/"/g, "")}"` } });
  }

  if (p === "/admin/api/activity" && M === "GET") {
    await ensureSchema(env);
    const now = Date.now();
    const day = new Date(new Date().toLocaleString("en-US", { timeZone: TZ }));
    const startOfDay = now - ((day.getHours() * 60 + day.getMinutes()) * 60 + day.getSeconds()) * 1000;
    const [recent, stats, newest, partials] = await env.RDB.batch([
      env.RDB.prepare(
        `SELECT r.key, r.form_id, r.created_at, r.name, r.email, r.read, r.partial, r.imported_from, f.name AS form_name, f.folder
         FROM responses r JOIN forms_index f ON f.id = r.form_id
         WHERE r.deleted = 0 AND f.deleted = 0 ORDER BY r.created_at DESC LIMIT 100`),
      env.RDB.prepare(
        `SELECT SUM(CASE WHEN r.read = 0 THEN 1 ELSE 0 END) AS unread,
                SUM(CASE WHEN r.created_at >= ?1 THEN 1 ELSE 0 END) AS today,
                SUM(CASE WHEN r.created_at >= ?2 THEN 1 ELSE 0 END) AS week
         FROM responses r JOIN forms_index f ON f.id = r.form_id WHERE r.deleted = 0 AND f.deleted = 0 AND r.partial = 0`).bind(startOfDay, now - 7 * 864e5),
      env.RDB.prepare(`SELECT id, name, folder, created_at FROM forms_index WHERE deleted = 0 AND closed = 0 ORDER BY created_at DESC LIMIT 3`),
      env.RDB.prepare(`SELECT COUNT(*) AS n FROM responses r JOIN forms_index f ON f.id = r.form_id WHERE r.deleted = 0 AND f.deleted = 0 AND r.partial = 1`),
    ]);
    const st = stats.results[0] || {};
    return json({
      ok: true,
      unread: st.unread || 0, today: st.today || 0, week: st.week || 0, partials: partials.results[0]?.n || 0,
      recent: recent.results.map((x) => ({ key: x.key, formId: x.form_id, t: x.created_at, n: x.name, e: x.email, r: !!x.read, p: !!x.partial, i: x.imported_from, form: x.form_name, folder: x.folder || "" })),
      newest: newest.results.map((x) => ({ id: x.id, name: x.name, folder: x.folder || "", t: x.created_at })),
    });
  }
  // delete every unfinished (partial) response in one go. They go to the recycle bin; if the person later finishes, it comes back as a full response.
  if (p === "/admin/api/partials/delete" && M === "POST") {
    await ensureSchema(env);
    const r = await env.RDB.prepare(`UPDATE responses SET deleted = 1, data = json_set(data, '$.deleted', json('true')) WHERE partial = 1 AND deleted = 0`).run();
    return json({ ok: true, deleted: r.meta?.changes || 0 });
  }
  if (p === "/admin/api/reorder" && M === "POST") {
    await ensureSchema(env);
    const { ids } = await req.json();
    const stmts = (ids || []).slice(0, 500).map((id, i) => env.RDB.prepare("UPDATE forms_index SET pos = ?2 WHERE id = ?1").bind(String(id), i));
    for (let i = 0; i < stmts.length; i += 50) await env.RDB.batch(stmts.slice(i, i + 50));
    return json({ ok: true });
  }
  if (p === "/admin/api/people/rebuild" && M === "POST") {
    return json({ ok: true, ...(await rebuildContacts(env)) });
  }
  // full-text search across everything people wrote in every form (or one form with ?form=)
  if (p === "/admin/api/search" && M === "GET") {
    await ensureSchema(env);
    const q = (url.searchParams.get("q") || "").trim().toLowerCase().slice(0, 120);
    const formId = url.searchParams.get("form") || "";
    const terms = [...new Set(q.split(/\s+/).filter((t) => t.length >= 2))].slice(0, 6);
    if (!terms.length) return json({ ok: true, q, results: [] });
    const like = terms.map((t, i) => `lower(r.data) LIKE ?${i + 1}`).join(" AND ");
    const binds = terms.map((t) => "%" + t.replace(/[%_]/g, "") + "%");
    let sql = `SELECT r.key, r.form_id, f.name AS form, r.created_at, r.partial, r.contact_id, r.data FROM responses r JOIN forms_index f ON f.id = r.form_id
               WHERE r.deleted = 0 AND f.deleted = 0 AND ${like}`;
    if (formId) { sql += ` AND r.form_id = ?${binds.length + 1}`; binds.push(formId); }
    sql += " ORDER BY r.created_at DESC LIMIT 300";
    const { results } = await env.RDB.prepare(sql).bind(...binds).all();
    const forms = {};
    const out = [];
    for (const row of results) {
      let d; try { d = JSON.parse(row.data); } catch (e) { continue; }
      if (!(row.form_id in forms)) forms[row.form_id] = await getForm(env, row.form_id);
      const f = forms[row.form_id] || { items: [] };
      const byId = Object.fromEntries((f.items || []).map((i) => [i.id, i]));
      // only what the person wrote: answers, older imported answers, and their name/email
      const fields = [];
      for (const [k, v] of Object.entries(d.answers || {})) { const it = byId[k] || { type: "short", title: "" }; const t = answerText(it, v); if (t) fields.push({ q: String(it.title || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), t }); }
      for (const x of d.extra || []) if (x && x.a) fields.push({ q: String(x.q || ""), t: String(x.a) });
      const whoTxt = [d.who?.name, d.who?.email, d.who?.phone].filter(Boolean).join(" ");
      const all = (whoTxt + " " + fields.map((x) => x.t).join(" ")).toLowerCase();
      if (!terms.every((t) => all.includes(t))) continue;
      const hits = [];
      for (const fl of fields) {
        const low = fl.t.toLowerCase(); const i = terms.map((t) => low.indexOf(t)).filter((x) => x >= 0).sort((a, b) => a - b)[0];
        if (i == null) continue;
        const a = Math.max(0, i - 70), b = Math.min(fl.t.length, i + 130);
        hits.push({ q: fl.q, text: (a > 0 ? "…" : "") + fl.t.slice(a, b).replace(/\s+/g, " ") + (b < fl.t.length ? "…" : "") });
        if (hits.length >= 3) break;
      }
      out.push({ key: row.key, formId: row.form_id, form: row.form, t: row.created_at, partial: !!row.partial, contactId: row.contact_id || null, who: d.who?.name || d.who?.email || "", hits });
      if (out.length >= 100) break;
    }
    return json({ ok: true, q, terms, results: out });
  }
  if (p === "/admin/api/people" && M === "GET") {
    await ensureSchema(env);
    const { results } = await env.RDB.prepare(
      `SELECT c.id, c.email, c.phone, c.name, c.instagram, c.tags, c.first_seen, c.last_seen,
              SUM(CASE WHEN r.partial = 0 THEN 1 ELSE 0 END) AS done, SUM(CASE WHEN r.partial = 1 THEN 1 ELSE 0 END) AS partial,
              SUM(CASE WHEN r.read = 0 AND r.partial = 0 THEN 1 ELSE 0 END) AS unread,
              GROUP_CONCAT(DISTINCT f.folder) AS folders, COUNT(DISTINCT r.form_id) AS forms
       FROM contacts c
       LEFT JOIN responses r ON r.contact_id = c.id AND r.deleted = 0
       LEFT JOIN forms_index f ON f.id = r.form_id AND f.deleted = 0
       WHERE c.merged_into IS NULL
       GROUP BY c.id HAVING COUNT(r.key) > 0
       ORDER BY c.last_seen DESC`
    ).all();
    const people = results.map((c) => ({ ...c, tags: JSON.parse(c.tags || "[]"), folders: (c.folders || "").split(",").filter(Boolean) }));
    return json({ ok: true, people });
  }
  m = p.match(/^\/admin\/api\/people\/(\w+)$/);
  if (m) {
    await ensureSchema(env);
    const c = await followMerge(env, await env.RDB.prepare("SELECT * FROM contacts WHERE id = ?1").bind(m[1]).first());
    if (!c) return json({ ok: false, error: "not found" }, 404);
    if (M === "PUT") {
      const b = await req.json();
      const tags = Array.isArray(b.tags) ? [...new Set(b.tags.map((x) => String(x).trim()).filter(Boolean))].slice(0, 30) : JSON.parse(c.tags || "[]");
      const notes = b.notes != null ? String(b.notes).slice(0, 20000) : c.notes;
      const name = b.name != null ? String(b.name).trim().slice(0, 80) : c.name;
      await env.RDB.prepare("UPDATE contacts SET tags = ?2, notes = ?3, name = ?4 WHERE id = ?1").bind(c.id, JSON.stringify(tags), notes, name).run();
      return json({ ok: true });
    }
    const { results } = await env.RDB.prepare(
      `SELECT r.key, r.form_id, r.created_at, r.partial, r.read, r.data, f.name AS form_name, f.folder
       FROM responses r LEFT JOIN forms_index f ON f.id = r.form_id
       WHERE r.contact_id = ?1 AND r.deleted = 0 ORDER BY r.created_at DESC`
    ).bind(c.id).all();
    const forms = {};
    for (const fid of [...new Set(results.map((r) => r.form_id))]) {
      const f = await getForm(env, fid);
      if (f) forms[fid] = { name: f.name, folder: f.folder || "", items: f.items.filter((i) => !["welcome", "statement", "end", "redirect"].includes(i.type)).map((i) => ({ id: i.id, type: i.type, title: stripTags(i.title), fields: i.fields, options: i.options, min: i.min, max: i.max })) };
    }
    const responses = results.map((r) => { const d = JSON.parse(r.data); return { key: r.key, formId: r.form_id, t: r.created_at, partial: !!r.partial, read: !!r.read, form: r.form_name, folder: r.folder || "", answers: d.answers || {}, extra: d.extra || [], match: d.contactMatch || "" }; });
    // possible duplicates: same name, different person
    const dupes = c.name ? (await env.RDB.prepare("SELECT id, name, email, phone FROM contacts WHERE id != ?1 AND merged_into IS NULL AND lower(name) = lower(?2) LIMIT 5").bind(c.id, c.name).all()).results : [];
    return json({ ok: true, person: { ...c, tags: JSON.parse(c.tags || "[]") }, responses, forms, dupes });
  }
  m = p.match(/^\/admin\/api\/people\/(\w+)\/merge$/);
  if (m && M === "POST") {
    await ensureSchema(env);
    const { other } = await req.json();
    const a = await env.RDB.prepare("SELECT * FROM contacts WHERE id = ?1").bind(m[1]).first();
    const b2 = await env.RDB.prepare("SELECT * FROM contacts WHERE id = ?1").bind(String(other || "")).first();
    if (!a || !b2 || a.id === b2.id) return json({ ok: false, error: "Can't merge those" }, 400);
    const tags = [...new Set([...JSON.parse(a.tags || "[]"), ...JSON.parse(b2.tags || "[]")])];
    const notes = [a.notes, b2.notes].filter(Boolean).join("\n\n");
    await env.RDB.batch([
      a.email || !b2.email
        ? env.RDB.prepare("UPDATE contacts SET merged_into = ?2 WHERE id = ?1").bind(b2.id, a.id)
        : env.RDB.prepare("UPDATE contacts SET email = NULL, merged_into = ?2 WHERE id = ?1").bind(b2.id, a.id),
      env.RDB.prepare("UPDATE contacts SET email = COALESCE(email, CASE WHEN ?10 = 1 THEN ?2 END), phone = COALESCE(phone, ?3), name = COALESCE(name, ?4), instagram = COALESCE(instagram, ?5), tags = ?6, notes = ?7, first_seen = MIN(COALESCE(first_seen, ?8), ?8), last_seen = MAX(COALESCE(last_seen, ?9), ?9) WHERE id = ?1")
        .bind(a.id, b2.email, b2.phone, b2.name, b2.instagram, JSON.stringify(tags), notes, b2.first_seen || Date.now(), b2.last_seen || 0, !a.email && b2.email ? 1 : 0),
      env.RDB.prepare("UPDATE responses SET contact_id = ?1, data = json_set(data, '$.contactId', ?1) WHERE contact_id = ?2").bind(a.id, b2.id),
    ]);
    return json({ ok: true });
  }

  if (p === "/admin/api/mark-all-read" && M === "POST") {
    await ensureSchema(env);
    // optional { formIds: [...] } marks only those forms; no body marks everything
    let ids = null; try { const b = await req.json(); if (Array.isArray(b?.formIds) && b.formIds.length) ids = b.formIds.map(String).slice(0, 200); } catch (e) {}
    const { results } = ids
      ? await env.RDB.prepare(`SELECT key, data FROM responses WHERE read = 0 AND deleted = 0 AND form_id IN (${ids.map((_, i) => "?" + (i + 1)).join(",")})`).bind(...ids).all()
      : await env.RDB.prepare("SELECT key, data FROM responses WHERE read = 0 AND deleted = 0").all();
    const stmts = results.map((x) => { const d = JSON.parse(x.data); d.read = true; return env.RDB.prepare("UPDATE responses SET read = 1, data = ?2 WHERE key = ?1").bind(x.key, JSON.stringify(d)); });
    for (let i = 0; i < stmts.length; i += 50) await env.RDB.batch(stmts.slice(i, i + 50));
    return json({ ok: true, updated: stmts.length });
  }

  if (p === "/admin/api/forms" && M === "GET") {
    await ensureSchema(env);
    let { results } = await env.RDB.prepare(
      `SELECT f.id, f.name, f.slug, f.folder, f.status, f.closed, f.deleted, f.created_at, f.updated_at, f.questions, f.source, f.pos,
              COALESCE(s.n, 0) AS responses, COALESCE(s.partials, 0) AS partials, COALESCE(s.unread, 0) AS unread, s.last AS last
       FROM forms_index f LEFT JOIN (
         SELECT form_id, SUM(CASE WHEN partial = 0 THEN 1 ELSE 0 END) AS n, SUM(CASE WHEN partial = 1 THEN 1 ELSE 0 END) AS partials,
                SUM(CASE WHEN read = 0 AND partial = 0 THEN 1 ELSE 0 END) AS unread, MAX(CASE WHEN partial = 0 THEN created_at END) AS last
         FROM responses WHERE deleted = 0 GROUP BY form_id) s ON s.form_id = f.id
       ORDER BY (f.pos IS NULL), f.pos ASC, f.created_at DESC`
    ).all();
    if (!results.length) { await rebuildFormIndex(env); return Response.redirect(url.href, 302); }
    const forms = results.map((x) => ({ id: x.id, name: x.name, slug: x.slug, folder: x.folder || "", status: x.status, closed: !!x.closed, deleted: !!x.deleted, createdAt: x.created_at, updatedAt: x.updated_at, questions: x.questions, source: x.source, pos: x.pos, responses: x.responses, partials: x.partials, unread: x.unread, last: x.last }));
    return json({ ok: true, forms, origin });
  }


  if (p === "/admin/api/folders") {
    if (M === "GET") return json({ ok: true, folders: (await env.DB.get("cfg:folders", "json")) || [] });
    if (M === "PUT") {
      const b = await req.json();
      const list = [...new Set((b.folders || []).map((x) => String(x).trim()).filter(Boolean))];
      await env.DB.put("cfg:folders", JSON.stringify(list));
      return json({ ok: true, folders: list });
    }
  }
  if (p === "/admin/api/folders/rename" && M === "POST") {
    const { from, to } = await req.json();
    const list = ((await env.DB.get("cfg:folders", "json")) || []).map((x) => (x === from ? to : x));
    await env.DB.put("cfg:folders", JSON.stringify([...new Set(list)]));
    for (const k of await listAll(env, "form:")) {
      const f = await env.DB.get(k.name, "json");
      if (f && f.folder === from) { f.folder = to; await env.DB.put(k.name, JSON.stringify(f)); await indexForm(env, f); }
    }
    return json({ ok: true });
  }
  m = p.match(/^\/admin\/api\/forms\/(\w+)\/rename$/);
  if (m && M === "POST") {
    const f = await getForm(env, m[1]);
    if (!f) return json({ ok: false, error: "not found" }, 404);
    const name = String((await req.json()).name || "").trim().slice(0, 200);
    if (!name) return json({ ok: false, error: "Name can't be empty" }, 400);
    f.name = name;
    const saved = await saveForm(env, f); // versioned; link (slug) stays the same
    return json({ ok: true, name: saved.name });
  }
  m = p.match(/^\/admin\/api\/forms\/(\w+)\/folder$/);
  if (m && M === "POST") {
    const f = await getForm(env, m[1]);
    if (!f) return json({ ok: false }, 404);
    f.folder = String((await req.json()).folder || "").trim();
    await env.DB.put("form:" + f.id, JSON.stringify(f));
    await indexForm(env, f);
    return json({ ok: true });
  }

  if (p === "/admin/api/forms" && M === "POST") {
    const b = await req.json().catch(() => ({}));
    let f;
    if (b.from) {
      const src = await getForm(env, b.from);
      if (!src) return json({ ok: false, error: "not found" }, 404);
      f = JSON.parse(JSON.stringify(src));
      f.name = src.name + " (copy)";
      f.slug = src.slug + "-copy";
      f.items.forEach((i) => (i.id = crypto.randomUUID()));
      delete f.importedFrom;
      delete f.createdAt;
      delete f.version;
      f.deleted = false;
    } else {
      f = {
        name: b.name || "Untitled form",
        folder: b.folder || "",
        status: "draft",
        settings: { showTime: true, letters: true, notify: true },
        theme: { ...PREMIUM_THEME },
        items: [
          { id: crypto.randomUUID(), type: "welcome", title: b.name || "Untitled form", description: "", button: "Start" },
          { id: crypto.randomUUID(), type: "short", title: "What's your name?", required: true },
          { id: crypto.randomUUID(), type: "end", title: "Thank you. Your answers are in." },
        ],
      };
    }
    f.id = rid(10);
    const saved = await saveForm(env, f, { snapshot: false });
    return json({ ok: true, form: saved });
  }

  m = p.match(/^\/admin\/api\/forms\/(\w+)$/);
  if (m) {
    const f = await getForm(env, m[1]);
    if (!f) return json({ ok: false, error: "not found" }, 404);
    if (M === "GET") return json({ ok: true, form: f });
    if (M === "PUT") {
      const b = await req.json();
      if (b.baseVersion && b.baseVersion !== f.version) return json({ ok: false, error: "This form was changed somewhere else. Reload to get the latest version.", conflict: true }, 409);
      const next = { ...f, ...b.form, id: f.id, importedFrom: f.importedFrom, createdAt: f.createdAt };
      delete next.baseVersion;
      const saved = await saveForm(env, next);
      return json({ ok: true, form: saved });
    }
    if (M === "DELETE") {
      f.deleted = true;
      await saveForm(env, f);
      return json({ ok: true });
    }
  }
  m = p.match(/^\/admin\/api\/forms\/(\w+)\/restore$/);
  if (m && M === "POST") {
    const f = await getForm(env, m[1]);
    f.deleted = false;
    await saveForm(env, f);
    return json({ ok: true });
  }
  m = p.match(/^\/admin\/api\/forms\/(\w+)\/versions$/);
  if (m) {
    const vs = await listAll(env, "ver:" + m[1] + ":");
    return json({ ok: true, versions: vs.slice(0, 50).map((k) => ({ key: k.name, t: k.metadata?.t, v: k.metadata?.v })) });
  }
  m = p.match(/^\/admin\/api\/versions\/(.+)$/);
  if (m && M === "POST") {
    const old = await env.DB.get(decodeURIComponent(m[1]), "json");
    if (!old) return json({ ok: false }, 404);
    const saved = await saveForm(env, old);
    return json({ ok: true, form: saved });
  }

  // responses
  m = p.match(/^\/admin\/api\/forms\/(\w+)\/responses$/);
  if (m) {
    return json({ ok: true, responses: await listSubs(env, m[1]) });
  }
  m = p.match(/^\/admin\/api\/responses\/(.+?)(\/(read|unread|delete|restore))?$/);
  if (m) {
    const key = decodeURIComponent(m[1]);
    if (!key.startsWith("sub:")) return json({ ok: false }, 400);
    const sub = await getSub(env, key);
    if (!sub) return json({ ok: false, error: "not found" }, 404);
    const act = m[3];
    if (M === "GET" && !act) return json({ ok: true, response: sub });
    if (M === "POST" && act) {
      if (act === "read") sub.read = true;
      if (act === "unread") sub.read = false;
      if (act === "delete") sub.deleted = true;
      if (act === "restore") sub.deleted = false;
      await putSub(env, sub);
      return json({ ok: true });
    }
    if (M === "POST" && !act) {
      // resend notification
      const f = await getForm(env, sub.formId);
      sub.notify = await notify(env, f, sub, origin);
      await putSub(env, sub);
      return json({ ok: sub.notify.ok, notify: sub.notify });
    }
  }
  // copy externally hosted uploads (FormSuite/Typeform) into our own storage
  m = p.match(/^\/admin\/api\/forms\/(\w+)\/localise-files$/);
  if (m && M === "POST") {
    const f = await getForm(env, m[1]);
    const fileIds = f.items.filter((i) => i.type === "file").map((i) => i.id);
    let copied = 0, failed = 0, done = 0, budget = 30, remaining = 0;
    const errs = [];
    if (fileIds.length) for (const k of await listSubs(env, f.id)) {
      if (budget <= 0) { remaining++; continue; }
      const sub = await getSub(env, k.key);
      const pending = fileIds.reduce((n, fid) => { const v = sub.answers[fid]; return n + (typeof v === "string" && /^https?:\/\//.test(v) ? v.split(/[\s,]+/).filter((x) => /^https?:/.test(x)).length : 0); }, 0);
      if (!pending) continue;
      budget -= pending;
      let changed = false;
      for (const fid of fileIds) {
        const v = sub.answers[fid];
        if (typeof v !== "string" || !/^https?:\/\//.test(v)) continue;
        const out = [];
        for (const u of v.split(/[\s,]+/).filter((x) => /^https?:/.test(x))) {
          try {
            const r = await fetch(u);
            if (!r.ok) throw new Error("HTTP " + r.status);
            const buf = await r.arrayBuffer();
            if (buf.byteLength > 24 * 1024 * 1024) throw new Error("too large");
            const id = rid(16);
            const name = decodeURIComponent(u.split("?")[0].split("/").pop() || "file").replace(/^[0-9a-f-]{20,}[-_]?/i, "") || "file";
            await env.DB.put("upl:" + id, buf, { metadata: { name, type: r.headers.get("content-type") || "application/octet-stream", size: buf.byteLength, formId: f.id, t: Date.now(), src: u.slice(0, 300) } });
            out.push({ id, name, size: buf.byteLength });
            copied++;
          } catch (e) { failed++; errs.push(String(e).slice(0, 80)); out.push({ url: u, name: u.split("/").pop(), error: true }); }
        }
        if (out.length && out.every((x) => !x.error)) { sub.answers[fid] = out; changed = true; }
      }
      if (changed) { await putSub(env, sub); done++; }
    }
    return json({ ok: true, copied, failed, responsesUpdated: done, remaining, errors: errs.slice(0, 5) });
  }

  m = p.match(/^\/admin\/api\/forms\/(\w+)\/csv$/);
  if (m) {
    const f = await getForm(env, m[1]);
    const keys = (await listSubs(env, f.id)).filter((k) => !k.d || url.searchParams.get("all"));
    const qs = f.items.filter((i) => !["welcome", "statement", "end", "redirect"].includes(i.type));
    const rows = [[`Submitted (${TZ})`, ...qs.map((q) => stripTags(q.title)), "Country"]];
    for (const k of keys.reverse()) {
      const s = await getSub(env, k.key);
      if (!s) continue;
      rows.push([new Date(s.createdAt).toLocaleString("en-AU", { timeZone: TZ }), ...qs.map((q) => answerText(q, s.answers[q.id])), s.meta?.country || ""]);
    }
    const csv = "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
    return new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${slugify(f.name)}-responses.csv"` } });
  }

  // builder media upload
  if (p === "/admin/api/media" && M === "POST") {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 15 * 1024 * 1024) return json({ ok: false, error: "Image is over 15MB" }, 413);
    const id = rid(12);
    await env.DB.put("med:" + id, buf, { metadata: { type: req.headers.get("content-type") || "image/jpeg" } });
    return json({ ok: true, url: "/m/" + id });
  }

  if (p === "/admin/api/settings") {
    if (M === "GET") return json({ ok: true, settings: await getSettings(env), resend: !!env.RESEND_API_KEY });
    if (M === "PUT") {
      const b = await req.json();
      const cur = (await env.DB.get("cfg:settings", "json")) || {};
      if (b.notifyTo != null) cur.notifyTo = String(b.notifyTo).trim();
      if (b.mailFrom != null) cur.mailFrom = String(b.mailFrom).trim();
      if (b.logo != null) cur.logo = String(b.logo).trim();
      if (b.ogImage != null) cur.ogImage = String(b.ogImage).trim();
      await env.DB.put("cfg:settings", JSON.stringify(cur));
      if (b.newPassword) {
        if (String(b.newPassword).length < 8) return json({ ok: false, error: "Password needs 8+ characters" }, 400);
        if (!(await checkPassword(env, String(b.currentPassword || "")))) return json({ ok: false, error: "Current password is wrong" }, 401);
        await env.DB.put("cfg:pwhash", await sha("sosf:" + b.newPassword));
      }
      return json({ ok: true, settings: await getSettings(env) });
    }
  }
  if (p === "/admin/api/test-email" && M === "POST") {
    const fake = { name: "Test form", items: [{ id: "q", type: "short", title: "Test question" }], settings: {} };
    const r = await notify(env, fake, { key: "sub:test", createdAt: Date.now(), answers: { q: "This is a test notification from your forms." }, who: { name: "Saad Forms test", email: "" } }, origin);
    return json(r, r.ok ? 200 : 500);
  }

  return json({ ok: false, error: "not found" }, 404);
}
