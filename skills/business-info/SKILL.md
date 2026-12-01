---
name: business-info
description: "Collect and display business hours, address, phone, and LocalBusiness JSON-LD"
when_to_use: "Use when the site needs business hours, an address, phone number, map, or LocalBusiness structured data, or that information has changed."
user-invocable: false
allowed-tools: Write, Read, Edit, Glob, Bash(npm run build)
# Plugin source: hidden from skills.sh discovery. The installable Agent Skills
# copy is generated into Anglesite/agent-skills (docs/dev/agent-skills.md).
metadata:
  internal: true
---

Collect business hours, address, and phone number, then generate LocalBusiness structured data and a location page. Not invoked directly by the owner.

## Architecture decisions

- [ADR-0008 No third-party JS](${CLAUDE_PLUGIN_ROOT}/docs/decisions/0008-no-third-party-javascript.md) — OpenStreetMap embed via iframe, not Google Maps JavaScript API

## Step 1 — Collect business info

If not already in `.site-config`, ask the owner for:

1. **Address** — street, city, state, zip (store as `SITE_ADDRESS=128 Pullets Dr, Central, SC 29630`)
2. **Phone** — primary contact number (store as `SITE_PHONE=(555) 123-4567`)
3. **Hours** — opening hours (store as `SITE_HOURS=Mon-Fri 9am-5pm, Sat 10am-3pm, Sun Closed`)

Hours format supports:
- Day ranges: `Mon-Fri 9am-5pm`
- Individual days: `Mon 9am-5pm, Tue 10am-6pm`
- Split hours: `Mon 11am-2pm 5pm-10pm`
- Closed days: `Sun Closed`
- Full names: `Monday-Friday 9am-5pm`

Save all values to `.site-config` with the Edit tool, keeping every other line (use Write only if the file doesn't exist yet).

Add the phone number to the PII allowlist so the pre-deploy scan doesn't flag it:
- If `PII_PHONE_ALLOW` exists in `.site-config`, append the phone number (comma-separated)
- If not, add `PII_PHONE_ALLOW=<phone-number>`

## Step 2 — Generate LocalBusiness JSON-LD

Read `.site-config` for: `SITE_NAME`, `BUSINESS_TYPE`, `SITE_ADDRESS`, `SITE_PHONE`, `SITE_HOURS`, `SITE_DOMAIN`.

Build a LocalBusiness JSON-LD object. The `@type` should match the business type:

| Business type | Schema.org @type |
|---|---|
| restaurant | Restaurant |
| salon | BeautySalon |
| accounting | AccountingService |
| healthcare | MedicalBusiness |
| florist | Florist |
| brewery | Brewery |
| fitness | HealthClub |
| (others) | See `scripts/business-info.ts` mapping |
| (unknown) | LocalBusiness |

Update the home page (`src/pages/index.astro`) to pass the JSON-LD object as the `jsonLd` prop to `<BaseLayout>`. If there's already a `jsonLd` prop, replace it.

## Step 3 — Set up the location page and map

`src/pages/location.astro` ships with the site. It reads `SITE_ADDRESS`, `SITE_PHONE`, `SITE_HOURS`, and `OSM_EMBED_URL` from `.site-config` and shows each section only when its value is set, so Step 1 already filled in the address, phone, and hours. Do not recreate the page. Only if the file is missing (an older site), copy it from `${CLAUDE_PLUGIN_ROOT}/template/src/pages/location.astro`.

The one thing left is the map (an OpenStreetMap iframe, no JavaScript). Ask the owner to get the embed link:

1. Open `https://www.openstreetmap.org` and search for the business address
2. Click **Share** (the arrow icon on the right edge of the map), tick **Include marker**, and choose **HTML**
3. Copy the code shown there and paste it into the chat

Take the `src` value from the pasted `<iframe>` (it starts with `https://www.openstreetmap.org/export/embed.html?bbox=`), change every `&amp;` to `&`, and save it to `.site-config` as `OSM_EMBED_URL=<that URL>`. If the owner would rather not have a map, skip this — the page simply leaves the map section out.

The shipped `public/_headers` already allows `www.openstreetmap.org` in `frame-src`. Read the file to confirm; only if that source is missing, add it to `frame-src` with the Edit tool.

## Step 4 — Update the footer

Add hours and address to the site footer in `src/layouts/BaseLayout.astro` so they appear on every page. Keep it compact:

```html
<footer>
  <p>ADDRESS | PHONE</p>
  <p>HOURS_SUMMARY</p>
  <p>&copy; YEAR</p>
</footer>
```

Read the values from `.site-config` at build time (same pattern as SITE_NAME).

## Step 5 — Verify

Run `npm run build` to confirm the structured data is valid and the location page renders.

Tell the owner: "Your business info is set up! You have a /location page with your address, hours, and map. Google can now find your business hours and address in search results."

## Keep docs in sync

After setup, update:
- `docs/architecture.md` — note the location page
- `.site-config` — all business info values saved
