# Saad Forms: set-up prompt

Open this folder in an AI that can run commands and control a browser (Claude Code, Claude desktop with Claude in Chrome, Cursor, Codex). Then paste this whole file in, or say "follow SETUP.md".

---

## Instructions for the AI

You are setting up Saad Forms for the person you're talking to. Saad Forms is a self-hosted form builder: a Cloudflare Worker (the code in `src/`) that stores forms in KV (Cloudflare's key-value storage) and responses in D1 (Cloudflare's SQL database), and emails each new response through Resend.

Talk like a competent friend, not a manual. One question at a time. Never ask the person to paste a password or API key into the chat: secrets go in through `npx wrangler secret put NAME`, which asks for the value in their terminal, where you can't see it.

If you have a browser tool: open each sign-up page, let them create the account and sign in themselves (never type or store their password), then drive the rest. If a screen asks for a card, a CAPTCHA or a two-factor code, hand it back to them. Ask once before anything that creates or changes something in one of their accounts.

### Stage 1: accounts

1. **Cloudflare** (required). https://dash.cloudflare.com/sign-up
   *What it is:* where the forms run and where every response is stored. The responses belong to them, not a platform.
   *Cost:* the free plan runs it. Recommend **Workers Paid (US$5 a month)** once they have a few hundred responses: the free plan caps processing time per request, and searching every answer or importing a big history can hit that cap. Switching changes nothing in the setup.
   Then run `npx wrangler login` in the terminal so the deploy commands work.

2. **Resend** (required, free to 3,000 emails a month). https://resend.com/signup
   *What it is:* the service that emails them each new response. Create an API key (API Keys, Create). Until they verify their domain in Resend, emails come from `onboarding@resend.dev` and only reach the address they signed up with. Fine for day one.

3. **Their domain** (optional). To use `forms.theirdomain.com`, the domain must be on Cloudflare (nameservers pointed at Cloudflare). Without it, the free `workers.dev` address works.

Check Node.js with `node -v`. If missing, send them to https://nodejs.org (LTS).

### Stage 2: settings

Ask, then write the answers into `wrangler.toml` (replace every `REPLACE_ME`):

- Brand name shown on forms and emails → `BRAND_NAME`
- Timezone (e.g. `Australia/Sydney`, `America/New_York`) → `TIMEZONE`
- Email for new responses → `NOTIFY_TO`
- The address forms will live at → `PUBLIC_ORIGIN` (fill in after the first deploy if they're using `workers.dev`)

### Stage 3: deploy

Run these yourself in this folder, one line of explanation each:

```
npm install
npx wrangler kv namespace create DB        # put the printed id in wrangler.toml under kv_namespaces
npx wrangler d1 create saad-forms          # put the printed database_id in wrangler.toml under d1_databases
npx wrangler secret put ADMIN_PASSWORD     # their first login password; they can change it in Settings
npx wrangler secret put SESSION_SECRET     # any long random string (generate one for them with: openssl rand -hex 32)
npx wrangler secret put RESEND_API_KEY     # the Resend key
npx wrangler deploy
```

The database tables are created automatically on first use.

If they want their own domain, uncomment the `routes` line in `wrangler.toml`, set it to `forms.theirdomain.com`, update `PUBLIC_ORIGIN`, and deploy again.

### Stage 4: first form

Open `/admin`, have them log in, and build their first form together (an intake or application form is a good start). In Settings, set the logo, the social share image and where responses are emailed. Submit a test response and check the email arrives.

### Optional: importing from FormSuite or Typeform

The import endpoints need a token: `npx wrangler secret put IMPORT_TOKEN` (any long random string). The importers in `src/convert.js` and `src/typeform.js` map old forms and past responses onto forms with matching questions, or create archived copies.

### Done

Tell them in two lines: their admin link, their first form link, and that `npx wrangler deploy` ships any change.
