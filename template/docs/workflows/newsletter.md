# Newsletter setup

Connect your site to a newsletter service for email updates to subscribers.

## Supported platforms

| Platform | Free tier | Recommended for |
|---|---|---|
| Buttondown | 100 subscribers | Most businesses (simple, indie, private) |
| Mailchimp | 500 contacts | Businesses already using Mailchimp |

## What gets set up

- **Subscribe page** (`/subscribe`) — email signup form
- **Worker proxy** — protects your API key (subscribers never see it)
- **Email drafts** — the Webmaster drafts an email from a blog post, and the owner sends it. Nothing is emailed on deploy
- **New signups** — signups from the site's form are shown in `/anglesite:stats`. The total subscriber count is on the platform's dashboard

## Configuration

Stored in `.site-config`:

| Key | Purpose |
|---|---|
| `NEWSLETTER_PLATFORM` | `buttondown` or `mailchimp` |
| `SUBSCRIBE_WORKER_URL` | Worker endpoint for the subscribe form |
| `MAILCHIMP_LIST_ID` | Mailchimp audience ID (if using Mailchimp) |

Secrets stored in Cloudflare (not in code):

| Secret | Purpose |
|---|---|
| `NEWSLETTER_API_KEY` | Platform API key |
| `NEWSLETTER_PLATFORM` | Platform identifier |
| `MAILCHIMP_LIST_ID` | Audience ID (Mailchimp only) |

## Sending a post

To mark a blog post for the newsletter, tick **Send to Newsletter** in Keystatic, or add `sendNewsletter: true` to the post's frontmatter:

```yaml
title: Spring Menu Update
description: Five new seasonal dishes
sendNewsletter: true
```

This does not send anything. After the post is published, run `/anglesite:newsletter` and ask for the email. The Webmaster drafts it (see `docs/newsletter-sending.md`), and the owner sends it from Buttondown or Mailchimp. When the owner confirms that it went out, the Webmaster adds the email's web link to the post's `syndication` field, if there is one, and sets `sendNewsletter` back to `false`.

## Privacy

Newsletter subscribers' email addresses are stored by the newsletter service (Buttondown or Mailchimp), not on your site. Mention this in your privacy policy.
