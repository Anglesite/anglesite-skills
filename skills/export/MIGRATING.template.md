# Migrating {SITE_NAME}

Exported on {DATE}.

This folder is a complete, portable copy of your website. You can host it
anywhere, hand it to any developer, or keep it as an archive. Nothing in this
export depends on Anglesite, Claude, or any specific platform.

## What's in this folder

- `dist/` — the finished website. Static HTML, CSS, and JavaScript files.
  This is what visitors see. You can upload this folder to almost any host
  and the site will work.
- `content/` — your blog posts and pages as `.mdoc` Markdown files. This is
  the source of truth for your writing. It's plain text, readable by any
  editor, and can be imported into most other CMSes.
- `public/` — your images, fonts, redirects, and other static files. These
  get served as-is.
- `source/` — *(if you asked for it)* the full project source code, ready to
  rebuild from scratch with `npm install && npm run build`.

## Self-hosting

Pick whichever option fits your situation. All of them work with the `dist/`
folder.

### Option A — Netlify (drag and drop)

1. Go to https://app.netlify.com/drop
2. Drag the `dist/` folder onto the page
3. Netlify gives you a `*.netlify.app` URL — your site is live in seconds
4. To use your own domain, click "Domain settings" and follow Netlify's
   instructions

Free tier covers most small business sites. No credit card required.

### Option B — Vercel

1. Sign up at https://vercel.com (free tier is generous)
2. Install the Vercel CLI: `npm i -g vercel`
3. From inside `dist/`, run: `vercel --prod`
4. Follow the prompts — Vercel deploys and gives you a URL

To use your own domain, add it via Vercel's dashboard.

### Option C — GitHub Pages

1. Create a new GitHub repository (e.g. `{SITE_NAME}-site`)
2. Copy the contents of `dist/` into the repo
3. Push, then go to Settings → Pages and pick the branch and root folder
4. GitHub Pages gives you a `*.github.io` URL — usually live within a minute

For a custom domain, add a `CNAME` file to the repo with your domain on a
single line, then point your domain's DNS at GitHub Pages.

### Option D — Amazon S3 + CloudFront

1. Create an S3 bucket with static website hosting enabled
2. Upload the contents of `dist/` (not the folder itself — the contents)
3. Set the index document to `index.html` and error document to `404.html`
4. *(Recommended)* Put CloudFront in front for HTTPS and a CDN
5. Point your domain at the CloudFront distribution

This is the most flexible option, and the cheapest at scale. It's also the
most work to set up.

### Option E — Any web server (Apache, nginx, Caddy, etc.)

`dist/` is just a folder of static files. Copy it to your server's web root
and you're done. Make sure the server is configured to:

- Serve `index.html` for directory requests
- Serve `404.html` for missing pages
- Send the correct `Content-Type` for `.css`, `.js`, `.webp`, `.svg`, etc.
  (most servers do this automatically)

If you have an `_redirects` file in `public/` (and now in `dist/`), most
modern static hosts (Netlify, Cloudflare Workers / Pages-style hosts, Render) read it directly. For
Apache or nginx, you'll need to translate those rules into the server's own
redirect format.

## Editing content without Anglesite

The `content/` folder contains all your writing as `.mdoc` (Markdoc) files.
Markdoc is a Markdown variant — most Markdown editors can open and edit these
files. Frontmatter (the YAML between `---` markers at the top) holds the
title, description, publish date, and other metadata.

To rebuild after edits, you need the full project (the `source/` folder, if
included). Then:

```sh
cd source
npm install
npm run build
```

The new `dist/` is what you upload.

## Re-importing into another CMS

The `.mdoc` files in `content/` are close enough to standard Markdown that
most CMSes can import them with minor tweaks:

- **WordPress** — use a Markdown import plugin, or convert to WXR with
  pandoc/scripts
- **Ghost** — Ghost has a JSON import format; convert frontmatter to Ghost's
  fields with a small script
- **Eleventy / Astro / Hugo / Jekyll** — these all read Markdown with
  frontmatter natively; just copy the files into the appropriate folder
- **Notion / other modern editors** — paste the Markdown content directly

The images referenced from posts live in `public/images/` (or wherever the
post points). Bring those along when you migrate.

## Coming back to Anglesite

If you want to come back later, you have two paths:

1. **From the source folder** *(if included)* — open it in Claude Code and
   run `/anglesite:start`. Anglesite will pick up where you left off.
{GITHUB_CLONE_BLOCK}
2. **Fresh import** — start an empty Anglesite project and run
   `/anglesite:import https://{SITE_DOMAIN}` (or the URL of wherever the site
   is hosted now) to pull the content back in.

## Domain considerations

Your domain (`{SITE_DOMAIN}`) is registered in your own account, separate
from the website hosting. Moving the site does not affect the domain. To point
the domain at a new host:

1. Get the new host's DNS instructions (usually a CNAME or set of A records)
2. Log into your domain registrar (or Cloudflare, if you used Cloudflare's
   registrar)
3. Update the DNS records to match the new host
4. Wait — DNS changes usually take effect within minutes but can take up to
   48 hours

If you used Cloudflare DNS for HTTPS, security headers, and analytics, those
features stay with Cloudflare regardless of where the site is hosted. You can
keep Cloudflare in front of any of the options above.

## Privacy and data

This export contains everything that was on the live site. It does **not**
contain:

- Customer or visitor data (the site doesn't collect any)
- Analytics history (lives with Cloudflare or your analytics provider)
- Email account data (separate from the website)
- Payment processor data (Stripe, Square, etc. — separate accounts)
- Domain registration (separate, in your name at your registrar)

You own the domain, the analytics account, the email, and the payment
accounts independently. Migrating the website does not require migrating any
of those.

---

Exported by Anglesite on {DATE}. Questions? Open an issue at
https://github.com/Anglesite/anglesite-skills — or, more importantly, you don't
need to ask permission to leave. You already have everything you need.
