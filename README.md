# Saad Forms

Your own form builder, on your own Cloudflare account. A replacement for Typeform, FormSuite and Jotform.

Built by Saad Alexander (Strength Of Saad) to run every client intake, onboarding, check-in and application form in his business, without paying per response.

Runs on Cloudflare Workers, KV and D1, with Resend for email.

## What it does

- **Builder**: drag-and-drop questions with a live preview. Short and long text, email, phone, number (with a prefix like $), website, date, multiple choice, opinion scales, ratings, file uploads, contact details and address blocks, section labels, statements, welcome and end screens, and redirects.
- **Rich text**: double-click a word to bold, italicise, underline or colour it (Cmd+B, Cmd+I and Cmd+U work too).
- **Logic**: show a question only when an earlier answer matches.
- **Two layouts**: one question at a time, or the whole form on one page with a hero image and video.
- **Themes**: fonts, colours, logo, social share image, presets.
- **Responses**: every submission stored and emailed to you. Search across every answer, copy a full response as text (for pasting into AI), CSV export, time to complete per response and the form average.
- **Partials and resume**: half-finished forms are saved. People who close the tab pick up where they left off on the same link.
- **People**: every respondent matched into one profile across all your forms, with tags and notes.
- **Voting mode**: anonymous forms, one response per device, and a closing date.
- **Safety**: every form save keeps the previous version (History), and deleted forms and responses go to a recycle bin.
- **Import**: bring forms and past responses across from FormSuite and Typeform.

## Set it up

1. Download this repo: the green **Code** button, then **Download ZIP**, then unzip it. (Or `git clone` it.)
2. Open the folder in an AI that can run commands: Claude Code, Claude desktop with Claude in Chrome, Cursor or Codex.
3. Say: **"Follow SETUP.md"**.

It explains each account before you sign up, deploys, connects your domain and builds your first form with you. About 20 minutes.

## The admin

`https://<your-worker>.workers.dev/admin` (or your own domain + `/admin`)

Public form links look like `https://<your-domain>/f/<form-slug>`.

## Updating

Edit, then `npx wrangler deploy`. Forms live in KV and responses in D1, so a redeploy never touches them.

## Licence

MIT. Use it, change it, run it for clients.
