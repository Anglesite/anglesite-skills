# Sending form email with Cloudflare

The contact, forms, and review Workers send mail through a `send_email` binding
named `EMAIL` ([Cloudflare Email Service](https://developers.cloudflare.com/email-service/)).
Two things must be true before a message arrives. `wrangler deploy` checks
neither, so a Worker can deploy cleanly and still deliver nothing.

1. The **recipient** is a verified destination address in the site's Cloudflare
   account. Sends to verified addresses are
   [free on every plan](https://developers.cloudflare.com/email-service/platform/pricing/).
   On the Workers Free plan, they are the only sends allowed.
2. The **sender's domain** is set up for sending. The Workers send from
   `contact@`, `reviews@`, and `forms@` at `SITE_DOMAIN`. No mailbox is needed
   at those addresses. If `SITE_DOMAIN` is a subdomain,
   [set up that subdomain](https://developers.cloudflare.com/email-service/configuration/subdomains/).

Do both once per site, and step 1 again for each new recipient. Use the site's
account (`CLOUDFLARE_ACCOUNT_ID` in `.site-config`).

## Step 1 — Verify the recipient

Only the person who reads that mailbox can do this. Tell the owner: "Cloudflare
needs to know that this address is yours before it sends your form messages
there."

1. Open `https://dash.cloudflare.com/?to=/:account/email-service/routing`
2. Open **Destination Addresses** and add the address
3. Open the message from Cloudflare in that mailbox and select **Verify email
   address**

The address must show as verified before you go on. Reference:
[destination addresses](https://developers.cloudflare.com/email-service/configuration/destination-addresses/).

## Step 2 — Protect the owner's existing email

Setting up the domain adds a strict DMARC record (`p=reject`) if the domain has
none. If another service sends the owner's mail (iCloud, Google Workspace,
Fastmail, a newsletter service) and is not fully authenticated, that record can
make other providers reject the owner's own mail.

Check for an existing record first:

```sh
npm run ai-cf -- GET "/zones/{CF_ZONE_ID}/dns_records?type=TXT&name=_dmarc.{SITE_DOMAIN}"
```

- **A record exists:** leave it. Cloudflare keeps it too.
- **No record, and the domain has other email:** with the owner's agreement, add
  a record that only monitors, before Step 3:

  ```sh
  npm run ai-cf -- POST "/zones/{CF_ZONE_ID}/dns_records" '{"type":"TXT","name":"_dmarc.{SITE_DOMAIN}","content":"v=DMARC1; p=none;","ttl":1,"proxied":false}'
  ```

- **No record, and the domain has no other email:** go on. The strict record is
  right for this domain.

## Step 3 — Set up the domain for sending

1. Open `https://dash.cloudflare.com/?to=/:account/email-service/sending`
2. Select **Onboard Domain** and choose the domain
3. Review the DNS records that Cloudflare shows, then select **Done**

The records usually work within 15 minutes.

Cloudflare adds its records under `cf-bounce.` and does not change the domain's
own MX records, so the owner's mailbox keeps working. Reference:
[domain configuration](https://developers.cloudflare.com/email-service/configuration/domains/).

Do **not** set up Email Routing on the domain for this. Routing is for incoming
mail and needs Cloudflare's own MX records, so it cannot run beside the owner's
mail service.

## When a message does not arrive

The form shows "Failed to send", and the Worker writes `Email send failed:` with
a code to its logs. The dashboard link to the logs is in the Worker's
`wrangler.toml`.

| In the log | Cause | Repair |
|---|---|---|
| `no EMAIL binding on this Worker` | The `[[send_email]]` block is missing | Copy it from the plugin's template and redeploy |
| `E_RECIPIENT_PLAN_RESTRICTED`, `E_RECIPIENT_NOT_ALLOWED` | The recipient is not verified | Step 1 |
| `E_SENDER_DOMAIN_NOT_AVAILABLE`, `E_SENDER_DOMAIN_NOT_CONFIGURED`, `E_SENDER_NOT_VERIFIED` | The domain is not set up for sending | Step 3 |
| `E_EMAIL_SENDING_NOT_READY` | The domain setup has not finished | Wait, then send again |

All codes: [Workers API error codes](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/#error-codes).

If the log shows no error, look in the spam folder.
