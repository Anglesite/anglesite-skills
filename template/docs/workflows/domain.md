# DNS Management Workflow

Manage DNS records for the site's domain on Cloudflare.

## Prerequisites

- `SITE_DOMAIN` set in `.site-config`
- Cloudflare API token with "Edit zone DNS" permission for the domain
- The token saved as `CF_API_TOKEN` in `.env` (gitignored) — never in `.site-config`, which is committed

### Create an API token

1. Go to <https://dash.cloudflare.com/profile/api-tokens>
2. Click "Create Token"
3. Use the "Edit zone DNS" template
4. Scope to the specific zone (domain)
5. Save the token to `.env` as `CF_API_TOKEN=...`

### Get zone ID

All commands below use `npm run ai-cf`, which reads the token from `.env` and
fills `{CF_ZONE_ID}` and `{SITE_DOMAIN}` from `.env` and `.site-config`. Look up
the zone ID once and save it to `.env`:

```sh
npm run ai-cf -- GET "/zones?name={SITE_DOMAIN}" --save CF_ZONE_ID=result.0.id
```

## Common DNS tasks

### Email setup

Add records for your email provider (iCloud Mail, Fastmail, Google Workspace, Proton Mail, etc.):

- **MX records** — where to deliver email
- **TXT (SPF)** — prevents email spoofing
- **CNAME/TXT (DKIM)** — digital signature for email
- **TXT (DMARC)** — policy for failed authentication

```sh
npm run ai-cf -- POST "/zones/{CF_ZONE_ID}/dns_records" '{"type":"MX","name":"@","content":"mx1.example.com","priority":10,"ttl":1,"proxied":false}'
```

Email records must always use `"proxied": false`.

### Bluesky verification

1. In Bluesky: Settings → Account → Handle → "I have my own domain"
2. Copy the `did=did:plc:...` value
3. Add TXT record:

   ```sh
   npm run ai-cf -- POST "/zones/{CF_ZONE_ID}/dns_records" '{"type":"TXT","name":"_atproto","content":"did=did:plc:VALUE","ttl":1,"proxied":false}'
   ```

4. Return to Bluesky and verify

### Google site verification

Add the TXT or CNAME record Google provides, then verify in Google Search Console.

### View current records

```sh
npm run ai-cf -- GET "/zones/{CF_ZONE_ID}/dns_records?per_page=100"
```

### Remove a record

```sh
npm run ai-cf -- DELETE "/zones/{CF_ZONE_ID}/dns_records/RECORD_ID"
```

## Safety rules

- Never change the CNAME record for `www` (points to Workers project)
- Never change nameservers via the API
- Remove old MX records before adding new ones when switching email providers
- Email records (MX, SPF, DKIM, DMARC) must never be proxied
- Update `docs/cloudflare.md` after any DNS change
