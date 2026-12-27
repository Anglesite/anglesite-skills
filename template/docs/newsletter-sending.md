# Sending a Newsletter from a Blog Post

After the owner has a newsletter platform set up (Buttondown or Mailchimp), the Webmaster drafts emails from blog posts and the owner sends them. Nothing is emailed automatically on deploy.

## When to send

The owner decides which posts become newsletters. Not every blog post needs to be emailed — ask the owner before sending. Common patterns:

- Send every new post as a newsletter
- Send only certain tagged posts (e.g., posts tagged "newsletter" or "update")
- Send a weekly digest with links to recent posts

## Who sends

The owner sends each newsletter from their own account. The API key lives only in the subscribe Worker's secret store, so the Webmaster cannot send for them, and must not ask for the key to do so.

1. Draft the email from the published post (see "Content preparation") and show it to the owner.
2. The owner pastes it into the platform's composer, previews it, chooses the audience, and sends it:
   - **Buttondown:** Emails → New email. Buttondown accepts Markdown, so no HTML conversion is needed.
   - **Mailchimp:** Create → Email.
3. When the owner confirms that it went out, add the web-archive link of the email to the post's `syndication` field, if the platform shows one, and set `sendNewsletter: false`.

## Content preparation

When converting a blog post to newsletter format:

1. **Keep it concise.** The full post may be long. Consider sending the first few paragraphs with a "Read more on the website" link.
2. **Include the canonical URL.** Always link back to the blog post on the Anglesite website: `Read the full post at: SITE_URL/blog/SLUG`
3. **Strip interactive elements.** Remove anything that won't work in email: embedded videos (use a thumbnail + link), interactive widgets, code playgrounds.
4. **Images.** Use absolute URLs to images on the Anglesite site (`https://example.com/images/blog/...`). Email clients won't render relative paths.
5. **No tracking scripts.** Per ADR-0008, don't add tracking pixels or analytics. Ghost and Buttondown handle open/click tracking on their end.

## Storing newsletter configuration

After initial newsletter setup, store the platform choice in `.site-config`:

```text
NEWSLETTER_PLATFORM=buttondown
```

Do NOT store API keys in `.site-config` or any committed file. The subscribe Worker keeps the key as a secret.
