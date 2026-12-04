// Converts a FormSuite form export (the compact shape pulled from the FormSuite editor) into an Saad Forms record.

const TYPE_MAP = {
  WELCOME_SCREEN: "welcome",
  STATEMENT: "statement",
  SHORT_TEXT: "short",
  LONG_TEXT: "long",
  EMAIL: "email",
  NUMBER: "number",
  PHONE_NUMBER: "phone",
  WEBSITE: "url",
  DATE: "date",
  MULTIPLE_CHOICE: "choice",
  OPTION_SCALE: "scale",
  RATING: "rating",
  FILE: "file",
  CONTACT_INFO: "contact",
  ADDRESS: "address",
  END_SCREEN: "end",
  REDIRECT_SCREEN: "redirect",
};

export const CONTACT_FIELDS = {
  first_name: "First name",
  last_name: "Last name",
  email: "Email",
  phone: "Phone number",
  company: "Company",
};
export const ADDRESS_FIELDS = {
  address_line_1: "Address",
  address_line_2: "Address line 2",
  city: "City / Town",
  region: "State / Region / Province",
  postal_code: "Postcode",
  country: "Country",
};

function decode(s) {
  if (!s) return "";
  return String(s)
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ");
}

export function slugify(s) {
  return (
    String(s || "form")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-")
      .slice(0, 60) || "form"
  );
}

export function convertFormSuite(fs) {
  const items = [];
  for (const i of fs.items || []) {
    const type = TYPE_MAP[i.t];
    if (!type) continue;
    const it = { id: i.id || crypto.randomUUID(), type, title: decode(i.c) };
    if (i.c2 && type !== "date") it.description = decode(i.c2);
    if (type === "welcome") it.button = decode(i.c3) || "Start";
    if (type === "statement") it.button = decode(i.c3) || "Continue";
    if (type === "date") it.dateFormat = i.c2 || "DDMMYYYY";
    if (i.req) it.required = true;
    if (type === "choice") {
      it.options = (i.opts || []).map((o) => decode(o));
      if (i.multi) it.multi = true;
      if (i.other) it.other = true;
    }
    if (type === "scale") {
      it.min = i.min ?? 1;
      it.max = i.max ?? 10;
      if (i.minL) it.minLabel = decode(i.minL);
      if (i.maxL) it.maxLabel = decode(i.maxL);
    }
    if (type === "rating") it.max = i.min || i.max || 5;
    if (type === "contact" || type === "address") {
      const def = type === "contact" ? CONTACT_FIELDS : ADDRESS_FIELDS;
      it.fields = Object.keys(def)
        .filter((k) => !i.set || !i.set[k] || i.set[k].visible !== false)
        .map((k) => ({ key: k, label: def[k], required: !!(i.set && i.set[k] && i.set[k].required) }));
      if (it.title === "...") it.title = type === "contact" ? "Your details" : "Your address";
    }
    if (type === "redirect") it.url = i.c;
    if (i.media && i.media.link) it.media = { type: i.media.type === "video" ? "video" : "image", url: i.media.link };
    if (i.yt) it.media = { type: "video", url: i.yt };
    items.push(it);
  }

  const theme = {
    bg: fs.bg || "#f7f5f0",
    text: fs.text || "#1a1a1a",
    button: fs.btn || "#5f7468",
    buttonText: fs.btnText || "#ffffff",
    answer: fs.answer || fs.btn || "#5f7468",
    font: fs.font || "DM Sans",
    logo: fs.logo || "",
  };

  return {
    name: decode(fs.name).trim() || "Untitled form",
    slug: slugify(decode(fs.name).replace(/[^\p{L}\p{N}\s-]/gu, "")),
    status: "published",
    closed: !!fs.closed,
    closedMessage: fs.closedMessage || "",
    settings: {
      skipWelcome: !!fs.skipWelcome,
      showTime: fs.showTime !== false,
      letters: fs.letters !== false,
      notify: true,
      notifyTo: "",
    },
    theme,
    items,
    importedFrom: { source: "formsuite", id: fs.id },
  };
}
