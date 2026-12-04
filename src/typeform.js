// Typeform -> Saad Forms: map a Typeform form + its responses onto an existing form by question wording,
// or convert the Typeform form into a new (archived) form when nothing matches well.

export function norm(s) {
  return String(s || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\{\{[^}]*\}\}/g, " ")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&[a-z]+;/g, " ")
    .replace(/[*_~`]/g, "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const CONTACT_ALIASES = { first_name: ["first name"], last_name: ["last name", "surname"], email: ["email", "email address"], phone: ["phone number", "phone", "mobile"], company: ["company", "business name"] };
const ADDRESS_ALIASES = { address_line_1: ["address"], address_line_2: ["address line 2"], city: ["city town", "city", "town"], region: ["state region province", "state", "region"], postal_code: ["zip post code", "postcode", "post code", "zip code"], country: ["country"] };

// Flatten Typeform fields (groups and contact/address subfields) into answerable leaves.
export function flattenTf(fields, out = [], parentType = null) {
  for (const f of fields || []) {
    if (f.type === "matrix") {
      const rows = f.properties?.fields || [];
      out.push({ ...f, _isGroup: true });
      const trivial = (t) => !norm(t);
      for (const r of rows) out.push({ ...r, title: rows.length === 1 || trivial(r.title) ? f.title : r.title, _matrix: f.id });
    } else if (f.type === "group" || f.type === "inline_group") {
      out.push({ ...f, _isGroup: true });
      flattenTf(f.properties?.fields, out, f.type);
    } else if (f.type === "contact_info" || f.type === "address") {
      out.push({ ...f, _compound: true });
      for (const sf of f.properties?.fields || []) out.push({ ...sf, _sub: f.type, _parent: f.id });
    } else out.push(f);
  }
  return out;
}

// Targets in an form that a Typeform answer can land on.
function sosTargets(form) {
  const t = [];
  for (const it of form.items || []) {
    if (["welcome", "end", "redirect", "statement"].includes(it.type)) continue;
    if (it.type === "contact" || it.type === "address") {
      const al = it.type === "contact" ? CONTACT_ALIASES : ADDRESS_ALIASES;
      for (const fl of it.fields || []) for (const a of [norm(fl.label), ...(al[fl.key] || [])]) t.push({ key: a, itemId: it.id, sub: fl.key, type: it.type });
      continue;
    }
    t.push({ key: norm(it.title), itemId: it.id, type: it.type, item: it });
  }
  return t;
}

function findTarget(targets, tfField) {
  const k = norm(tfField.title);
  if (!k) return null;
  const pool = tfField._sub ? targets.filter((x) => x.sub) : targets.filter((x) => !x.sub);
  let hit = pool.find((x) => x.key === k);
  if (!hit && k.length > 24) hit = pool.find((x) => x.key.length > 24 && (x.key.startsWith(k.slice(0, 40)) || k.startsWith(x.key.slice(0, 40))));
  return hit || null;
}

// Match quality: share of Typeform questions found in the form AND share of form questions covered.
// The lower of the two, so a short form can't "match" a long one just by sharing name and email.
export function scoreForm(form, tfLeaves) {
  const targets = sosTargets(form);
  const q = tfLeaves.filter((f) => !f._isGroup && !f._compound && f.type !== "statement");
  if (!q.length) return 0;
  const hits = q.map((f) => findTarget(targets, f)).filter(Boolean);
  const fwd = hits.length / q.length;
  const sosQ = (form.items || []).filter((i) => !["welcome", "end", "redirect", "statement"].includes(i.type));
  const covered = new Set(hits.map((h) => h.itemId));
  const rev = sosQ.length ? covered.size / sosQ.length : 0;
  return Math.min(fwd, rev);
}

export function tfAnswerValue(a) {
  if (!a) return null;
  switch (a.type) {
    case "text": return a.text;
    case "email": return a.email;
    case "url": return a.url;
    case "file_url": return a.file_url;
    case "phone_number": return a.phone_number;
    case "number": return a.number;
    case "boolean": return a.boolean ? "Yes" : "No";
    case "date": return a.date;
    case "choice": return a.choice?.label ?? a.choice?.other ?? null;
    case "choices": {
      const l = [...(a.choices?.labels || [])];
      if (a.choices?.other) l.push(a.choices.other);
      return l;
    }
    case "payment": return a.payment ? `${a.payment.amount} (${a.payment.name || ""})` : null;
    default: {
      const v = a[a.type];
      return v == null ? null : typeof v === "object" ? JSON.stringify(v) : v;
    }
  }
}

// Map one Typeform response onto an form. Returns { answers, extra }.
export function mapResponse(form, tfLeaves, resp) {
  const targets = sosTargets(form);
  const byId = Object.fromEntries(tfLeaves.map((f) => [f.id, f]));
  const answers = {};
  const extra = [];
  for (const a of resp.answers || []) {
    const f = byId[a.field?.id] || tfLeaves.find((x) => x.ref && x.ref === a.field?.ref);
    let v = tfAnswerValue(a);
    if (v == null || v === "") continue;
    const tgt = f ? findTarget(targets, f) : null;
    if (!tgt) {
      extra.push({ q: f ? stripTitle(f.title) : a.field?.ref || "Question", a: Array.isArray(v) ? v.join(", ") : String(v) });
      continue;
    }
    if (tgt.sub) {
      answers[tgt.itemId] = { ...(answers[tgt.itemId] || {}), [tgt.sub]: String(v) };
      continue;
    }
    const it = tgt.item;
    if (it.type === "choice") {
      const fix = (x) => { const s = String(x); if ((it.options || []).includes(s)) return s; const o = (it.options || []).find((op) => norm(op) === norm(s) || op.startsWith(s + " ") || op.startsWith(s + "-")); return o || s; };
      v = Array.isArray(v) ? v.map(fix) : fix(v);
      if (!it.multi && Array.isArray(v)) v = v.join(", ");
    }
    if ((it.type === "scale" || it.type === "rating") && !isNaN(Number(v))) v = Number(v);
    if (it.type === "file") v = String(v);
    answers[tgt.itemId] = v;
  }
  return { answers, extra };
}

function stripTitle(t) {
  return String(t || "").replace(/\{\{[^}]*\}\}/g, "…").replace(/[*_]/g, "").replace(/<[^>]+>/g, "").trim();
}

// Convert a Typeform definition into form items.
export function convertTypeform(tf) {
  const items = [];
  const html = (s) => String(s || "").replace(/\{\{[^}]*\}\}/g, "…").replace(/\*([^*]+)\*/g, "<b>$1</b>").replace(/_([^_]+)_/g, "<i>$1</i>").replace(/\n/g, "<br />");
  const ws = (tf.welcome_screens || [])[0];
  if (ws) items.push({ id: crypto.randomUUID(), type: "welcome", title: html(ws.title), description: html(ws.properties?.description), button: ws.properties?.button_text || "Start" });
  const add = (f) => {
    const p = f.properties || {};
    const v = f.validations || {};
    const base = { id: f.id, title: html(f.title), description: p.description ? html(p.description) : undefined, required: !!v.required };
    const img = f.attachment?.type === "image" ? { type: "image", url: f.attachment.href } : f.attachment?.type === "video" ? { type: "video", url: f.attachment.href } : undefined;
    if (img) base.media = img;
    switch (f.type) {
      case "short_text": return items.push({ ...base, type: "short" });
      case "long_text": return items.push({ ...base, type: "long" });
      case "email": return items.push({ ...base, type: "email" });
      case "number": return items.push({ ...base, type: "number" });
      case "phone_number": return items.push({ ...base, type: "phone" });
      case "website": return items.push({ ...base, type: "url" });
      case "date": return items.push({ ...base, type: "date" });
      case "multiple_choice": case "picture_choice": case "dropdown":
        return items.push({ ...base, type: "choice", options: (p.choices || []).map((c) => c.label), multi: !!p.allow_multiple_selection, other: !!p.allow_other_choice });
      case "yes_no": return items.push({ ...base, type: "choice", options: ["Yes", "No"] });
      case "legal": return items.push({ ...base, type: "choice", options: ["I accept", "I don't accept"] });
      case "opinion_scale": { const s = p.start_at_one ? 1 : 0; return items.push({ ...base, type: "scale", min: s, max: s + (p.steps || 11) - 1, minLabel: p.labels?.left, maxLabel: p.labels?.right }); }
      case "nps": return items.push({ ...base, type: "scale", min: 0, max: 10, minLabel: p.labels?.left, maxLabel: p.labels?.right });
      case "rating": return items.push({ ...base, type: "rating", max: p.steps || 5 });
      case "file_upload": return items.push({ ...base, type: "file" });
      case "statement": return items.push({ ...base, type: "statement", button: p.button_text || "Continue" });
      case "contact_info": case "address": {
        const al = f.type === "contact_info" ? CONTACT_ALIASES : ADDRESS_ALIASES;
        const fields = (p.fields || []).map((sf) => { const k = norm(sf.title); const key = Object.keys(al).find((x) => al[x].includes(k)) || k.replace(/ /g, "_"); return { key, label: stripTitle(sf.title), required: !!sf.validations?.required }; });
        return items.push({ ...base, type: f.type === "contact_info" ? "contact" : "address", fields });
      }
      case "matrix": {
        const rows = p.fields || [];
        if (rows.length === 1 || rows.every((r) => !norm(r.title))) { for (const r of rows) add({ ...r, title: f.title, properties: { ...(r.properties || {}), description: p.description } }); return; }
        if (f.title) items.push({ ...base, type: "statement", button: "Continue", required: undefined });
        for (const sf of rows) add(sf);
        return;
      }
      case "group": case "inline_group":
        if (f.title) items.push({ ...base, type: "statement", button: "Continue", required: undefined });
        for (const sf of p.fields || []) add(sf);
        return;
      default: return items.push({ ...base, type: "long" });
    }
  };
  for (const f of tf.fields || []) add(f);
  const ty = (tf.thankyou_screens || []).find((t) => t.ref !== "default_tys") || (tf.thankyou_screens || [])[0];
  if (ty?.properties?.redirect_url) items.push({ id: crypto.randomUUID(), type: "redirect", title: "Redirect", url: ty.properties.redirect_url });
  else items.push({ id: crypto.randomUUID(), type: "end", title: html(ty?.title || "Thank you. Your answers are in.") });
  return items;
}
