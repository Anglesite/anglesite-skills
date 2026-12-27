/**
 * Keystatic CMS configuration — defines the content schema for the
 * visual editor at `/keystatic`.
 *
 * Content collections are stored as Markdoc files in `src/content/`.
 * The schema here must stay in sync with the Zod schema in
 * `src/content.config.ts`; both validate the same frontmatter fields.
 *
 * @see https://keystatic.com/docs/configuration
 * @module
 */

import { config, fields, collection } from "@keystatic/core";

const allCollections = {
    posts: collection({
      label: "Blog Posts",
      slugField: "title",
      path: "src/content/posts/*",
      format: { contentField: "content" },
      schema: {
        title: fields.slug({ name: { label: "Title" } }),
        description: fields.text({
          label: "Description",
          description: "For search engines and social sharing (1–2 sentences)",
        }),
        publishDate: fields.date({
          label: "Publish Date",
          validation: { isRequired: true },
        }),
        image: fields.text({
          label: "Image",
          description: "Path relative to public/ (e.g., /images/blog/photo.webp)",
        }),
        imageAlt: fields.text({
          label: "Image Alt Text",
          description: "Required if image is set",
        }),
        // Tags are updated by /design-interview to match the business
        tags: fields.multiselect({
          label: "Tags",
          options: [
            { label: "News", value: "news" },
            { label: "Update", value: "update" },
            { label: "Event", value: "event" },
          ],
        }),
        draft: fields.checkbox({
          label: "Draft",
          description: "Drafts are not published to the live site",
          defaultValue: false,
        }),
        sendNewsletter: fields.checkbox({
          label: "Send to Newsletter",
          description: "Marks this post for your newsletter. Nothing is emailed on deploy. Run /anglesite:newsletter to draft the email, then send it from your newsletter service.",
          defaultValue: false,
        }),
        comments: fields.checkbox({
          label: "Allow Comments",
          description: "When unchecked, hides the comments widget on this post (only applies if comments are configured site-wide)",
          defaultValue: true,
        }),
        tier: fields.select({
          label: "Membership tier",
          description:
            "Public posts are visible to everyone. Premium posts are gated via /anglesite:membership.",
          options: [
            { label: "Public", value: "public" },
            { label: "Premium (members only)", value: "premium" },
          ],
          defaultValue: "public",
        }),
        publicPreview: fields.integer({
          label: "Public preview paragraphs",
          description:
            "When premium, the first N paragraphs are visible to non-members.",
          defaultValue: 2,
        }),
        syndication: fields.array(fields.url({ label: "URL" }), {
          label: "Syndication Links",
          description: "URLs where this post was shared (added after posting to social media)",
          itemLabel: (props) => props.value || "Add URL",
        }),
        content: fields.markdoc({ label: "Content" }),
      },
    }),
    notes: collection({
      label: "Notes",
      slugField: "slug",
      path: "src/content/notes/*",
      format: { contentField: "content" },
      schema: {
        slug: fields.slug({
          name: {
            label: "ID",
            description: "Timestamp or short identifier (auto-filled by Micropub)",
          },
        }),
        publishDate: fields.date({
          label: "Publish Date",
          validation: { isRequired: true },
        }),
        title: fields.text({
          label: "Title",
          description: "Optional — notes are often titleless",
        }),
        image: fields.text({
          label: "Image",
          description: "Path relative to public/ (e.g., /images/notes/photo.webp)",
        }),
        imageAlt: fields.text({
          label: "Image Alt Text",
          description: "Required if image is set",
        }),
        inReplyTo: fields.url({
          label: "In Reply To",
          description: "URL of the post this note is replying to",
        }),
        bookmarkOf: fields.url({
          label: "Bookmark Of",
          description: "URL being bookmarked",
        }),
        likeOf: fields.url({
          label: "Like Of",
          description: "URL being liked",
        }),
        repostOf: fields.url({
          label: "Repost Of",
          description: "URL being reposted",
        }),
        syndication: fields.array(fields.url({ label: "URL" }), {
          label: "Syndication Links",
          description: "URLs where this note was shared",
          itemLabel: (props) => props.value || "Add URL",
        }),
        draft: fields.checkbox({
          label: "Draft",
          description: "Drafts are not published to the live site",
          defaultValue: false,
        }),
        content: fields.markdoc({ label: "Content" }),
      },
    }),
    services: collection({
      label: "Services",
      slugField: "name",
      path: "src/content/services/*",
      format: { contentField: "content" },
      schema: {
        name: fields.slug({ name: { label: "Service Name" } }),
        description: fields.text({
          label: "Description",
          description: "Short description for listings and search engines",
        }),
        price: fields.text({
          label: "Price",
          description: "Price or range (e.g., $50, $25–$75, Free)",
        }),
        image: fields.text({
          label: "Image",
          description: "Path relative to public/ (e.g., /images/services/photo.webp)",
        }),
        imageAlt: fields.text({ label: "Image Alt Text" }),
        order: fields.integer({
          label: "Display Order",
          description: "Lower numbers appear first",
          defaultValue: 0,
        }),
        content: fields.markdoc({ label: "Details" }),
      },
    }),
    team: collection({
      label: "Team",
      slugField: "name",
      path: "src/content/team/*",
      format: { contentField: "content" },
      schema: {
        name: fields.slug({ name: { label: "Name" } }),
        role: fields.text({ label: "Role / Title" }),
        bio: fields.text({
          label: "Short Bio",
          description: "1–2 sentences for the team listing page",
        }),
        photo: fields.text({
          label: "Photo",
          description: "Path relative to public/ (e.g., /images/team/photo.webp)",
        }),
        photoAlt: fields.text({ label: "Photo Alt Text" }),
        order: fields.integer({
          label: "Display Order",
          description: "Lower numbers appear first",
          defaultValue: 0,
        }),
        content: fields.markdoc({ label: "Full Bio" }),
      },
    }),
    testimonials: collection({
      label: "Testimonials",
      slugField: "author",
      path: "src/content/testimonials/*",
      format: { contentField: "content" },
      schema: {
        author: fields.slug({ name: { label: "Author Name" } }),
        quote: fields.text({
          label: "Quote",
          description: "The testimonial text (1–3 sentences)",
          multiline: true,
        }),
        attribution: fields.text({
          label: "Attribution",
          description: "Author's business or role (e.g., Owner, Acme Co.)",
        }),
        date: fields.date({ label: "Date" }),
        rating: fields.integer({
          label: "Rating",
          description: "Star rating from 1–5",
        }),
        content: fields.markdoc({ label: "Full Testimonial" }),
      },
    }),
    gallery: collection({
      label: "Gallery",
      slugField: "alt",
      path: "src/content/gallery/*",
      format: { contentField: "content" },
      schema: {
        image: fields.text({
          label: "Image",
          description: "Path relative to public/ (e.g., /images/gallery/photo.webp)",
          validation: { isRequired: true },
        }),
        alt: fields.slug({
          name: {
            label: "Alt Text",
            description: "Describe the image for accessibility",
          },
        }),
        caption: fields.text({ label: "Caption" }),
        category: fields.text({
          label: "Category",
          description: "For filtering (e.g., Interior, Food, Events)",
        }),
        order: fields.integer({
          label: "Display Order",
          description: "Lower numbers appear first",
          defaultValue: 0,
        }),
        content: fields.markdoc({ label: "Description" }),
      },
    }),
    events: collection({
      label: "Events",
      slugField: "title",
      path: "src/content/events/*",
      format: { contentField: "content" },
      schema: {
        title: fields.slug({ name: { label: "Event Title" } }),
        date: fields.date({
          label: "Date",
          validation: { isRequired: true },
        }),
        time: fields.text({
          label: "Start Time",
          description: "e.g., 7:00 PM",
        }),
        endTime: fields.text({
          label: "End Time",
          description: "e.g., 9:00 PM",
        }),
        location: fields.text({ label: "Location" }),
        description: fields.text({
          label: "Description",
          description: "Short summary for listings and search engines",
        }),
        recurring: fields.text({
          label: "Recurring",
          description: "e.g., weekly, monthly, or leave empty for one-time",
        }),
        image: fields.text({
          label: "Image",
          description: "Path relative to public/ (e.g., /images/events/photo.webp)",
        }),
        imageAlt: fields.text({ label: "Image Alt Text" }),
        content: fields.markdoc({ label: "Details" }),
      },
    }),
    products: collection({
      label: "Products",
      slugField: "name",
      path: "src/content/products/*",
      format: { contentField: "content" },
      schema: {
        name: fields.slug({ name: { label: "Product Name" } }),
        description: fields.text({
          label: "Description",
          description: "Short description for product listings",
        }),
        price: fields.integer({
          label: "Price (cents)",
          description: "Price in cents (e.g., 4500 = $45.00)",
          validation: { isRequired: true, min: 0 },
        }),
        image: fields.text({
          label: "Image",
          description: "Path relative to public/ (e.g., /images/products/photo.webp)",
        }),
        imageAlt: fields.text({ label: "Image Alt Text" }),
        weight: fields.integer({
          label: "Weight (grams)",
          description: "Product weight for shipping calculation",
        }),
        order: fields.integer({
          label: "Display Order",
          description: "Lower numbers appear first",
          defaultValue: 0,
        }),
        content: fields.markdoc({ label: "Full Description" }),
      },
    }),
    menus: collection({
      label: "Menus",
      slugField: "name",
      path: "src/content/menus/*",
      format: { contentField: "content" },
      schema: {
        name: fields.slug({ name: { label: "Menu Name" } }),
        description: fields.text({
          label: "Description",
          description: "When this menu is available (e.g., Available weekdays 11am–3pm)",
        }),
        order: fields.integer({
          label: "Display Order",
          description: "Lower numbers appear first",
          defaultValue: 0,
        }),
        layout: fields.select({
          label: "Layout",
          description:
            "How menus are displayed: scroll (one long page), tabs (tabbed navigation), or pages (separate page per menu). Leave empty to auto-detect.",
          options: [
            { label: "Auto (recommended)", value: "" },
            { label: "Single scrolling page", value: "scroll" },
            { label: "Tabbed navigation", value: "tabs" },
            { label: "Separate pages", value: "pages" },
          ],
          defaultValue: "",
        }),
        menuType: fields.select({
          label: "Menu Type",
          description: "Affects styling and layout hints",
          options: [
            { label: "Standard", value: "standard" },
            { label: "Daily Specials", value: "daily-specials" },
            { label: "Seasonal", value: "seasonal" },
            { label: "Kids", value: "kids" },
            { label: "Catering", value: "catering" },
            { label: "Wine & Cocktails", value: "wine-cocktails" },
          ],
          defaultValue: "standard",
        }),
        content: fields.markdoc({ label: "Introduction" }),
      },
    }),
    menuSections: collection({
      label: "Menu Sections",
      slugField: "name",
      path: "src/content/menuSections/*",
      format: { contentField: "content" },
      schema: {
        name: fields.slug({ name: { label: "Section Name" } }),
        menu: fields.relationship({
          label: "Menu",
          description: "Which menu this section belongs to",
          collection: "menus",
        }),
        description: fields.text({
          label: "Description",
          description: "Optional section description",
        }),
        order: fields.integer({
          label: "Display Order",
          description: "Lower numbers appear first",
          defaultValue: 0,
        }),
        content: fields.markdoc({ label: "Section Notes" }),
      },
    }),
    menuItems: collection({
      label: "Menu Items",
      slugField: "name",
      path: "src/content/menuItems/*",
      format: { contentField: "content" },
      schema: {
        name: fields.slug({ name: { label: "Item Name" } }),
        section: fields.relationship({
          label: "Section",
          description: "Which menu section this item belongs to",
          collection: "menuSections",
        }),
        description: fields.text({
          label: "Description",
          description: "Dish description",
        }),
        price: fields.text({
          label: "Price",
          description: "Price or range (e.g., $12, $12–$16, Market Price)",
        }),
        image: fields.text({
          label: "Image",
          description: "Path relative to public/ (e.g., /images/menu/photo.webp)",
        }),
        imageAlt: fields.text({
          label: "Image Alt Text",
          description: "Required if image is set",
        }),
        dietary: fields.multiselect({
          label: "Dietary Tags",
          options: [
            { label: "Vegetarian", value: "vegetarian" },
            { label: "Vegan", value: "vegan" },
            { label: "Gluten-Free", value: "gluten-free" },
            { label: "Dairy-Free", value: "dairy-free" },
            { label: "Nut-Free", value: "nut-free" },
            { label: "Halal", value: "halal" },
            { label: "Kosher", value: "kosher" },
            { label: "Spicy", value: "spicy" },
            { label: "Raw", value: "raw" },
            { label: "Contains Alcohol", value: "contains-alcohol" },
          ],
        }),
        customTags: fields.array(
          fields.object({
            label: fields.text({ label: "Label" }),
            icon: fields.text({
              label: "Icon",
              description: "Emoji or symbol (optional)",
            }),
            color: fields.text({
              label: "Color",
              description: "CSS color value (optional)",
            }),
          }),
          {
            label: "Custom Tags",
            description: "Restaurant-specific tags (e.g., spice levels, house specialties)",
            itemLabel: (props) => props.fields.label.value || "New tag",
          },
        ),
        available: fields.checkbox({
          label: "Available",
          description: "Uncheck to hide seasonal or sold-out items without deleting",
          defaultValue: true,
        }),
        order: fields.integer({
          label: "Display Order",
          description: "Lower numbers appear first",
          defaultValue: 0,
        }),
        content: fields.markdoc({ label: "Details" }),
      },
    }),
    episodes: collection({
      label: "Podcast Episodes",
      slugField: "title",
      path: "src/content/episodes/*",
      format: { contentField: "content" },
      schema: {
        title: fields.slug({ name: { label: "Title" } }),
        description: fields.text({
          label: "Description",
          description: "Short summary for listings, RSS, and social sharing",
          multiline: true,
        }),
        publishDate: fields.date({
          label: "Publish Date",
          validation: { isRequired: true },
        }),
        audioUrl: fields.text({
          label: "Audio URL",
          description:
            "Path under public/ (e.g. /audio/ep-01.mp3) or full URL when hosted on Buzzsprout, Transistor, S3, etc.",
          validation: { isRequired: true },
        }),
        audioType: fields.text({
          label: "Audio MIME Type",
          description: "Usually audio/mpeg for MP3",
          defaultValue: "audio/mpeg",
        }),
        audioLength: fields.integer({
          label: "Audio File Size (bytes)",
          description:
            "Required for podcast directories — get this from the host or run `wc -c <file>`",
        }),
        duration: fields.text({
          label: "Duration",
          description: "HH:MM:SS or MM:SS (e.g., 42:15)",
        }),
        episodeNumber: fields.integer({
          label: "Episode Number",
          description: "Sequential number within the season",
        }),
        season: fields.integer({
          label: "Season",
        }),
        episodeType: fields.select({
          label: "Episode Type",
          options: [
            { label: "Full", value: "full" },
            { label: "Trailer", value: "trailer" },
            { label: "Bonus", value: "bonus" },
          ],
          defaultValue: "full",
        }),
        explicit: fields.checkbox({
          label: "Explicit",
          description: "Marks the episode as explicit in podcast directories",
          defaultValue: false,
        }),
        guests: fields.array(fields.text({ label: "Guest" }), {
          label: "Guests",
          itemLabel: (props) => props.value || "Guest",
        }),
        image: fields.text({
          label: "Episode Artwork",
          description: "Path relative to public/ — falls back to show artwork if empty",
        }),
        imageAlt: fields.text({ label: "Artwork Alt Text" }),
        youtubeUrl: fields.text({
          label: "YouTube URL",
          description:
            "Optional. Full watch URL (https://www.youtube.com/watch?v=…) or short link (https://youtu.be/…). Embeds a privacy-respecting video player on the episode page.",
        }),
        draft: fields.checkbox({
          label: "Draft",
          description: "Drafts are excluded from the site and the RSS feed",
          defaultValue: false,
        }),
        content: fields.markdoc({
          label: "Show Notes & Transcript",
          description:
            "Show notes, links, and full transcript. Use timestamp links like [12:34](#t-12-34) to anchor playback positions.",
        }),
      },
    }),
    experiments: collection({
      label: "Experiments",
      slugField: "title",
      path: "src/content/experiments/*",
      format: { contentField: "content" },
      schema: {
        title: fields.slug({ name: { label: "Title" } }),
        description: fields.text({
          label: "Description",
          description: "Short description for the gallery",
        }),
        date: fields.date({
          label: "Date",
          validation: { isRequired: true },
        }),
        tags: fields.multiselect({
          label: "Tags",
          options: [
            { label: "p5.js", value: "p5" },
            { label: "Three.js", value: "three" },
            { label: "GSAP", value: "gsap" },
            { label: "Audio", value: "audio" },
            { label: "D3", value: "d3" },
          ],
        }),
        library: fields.text({ label: "Library" }),
        thumbnail: fields.text({
          label: "Thumbnail",
          description: "Path relative to public/ (e.g., /images/experiments/thumb.webp)",
        }),
        draft: fields.checkbox({
          label: "Draft",
          description: "Hide from the gallery",
          defaultValue: false,
        }),
        content: fields.markdoc({ label: "Content" }),
      },
    }),
    faq: collection({
      label: "FAQ",
      slugField: "question",
      path: "src/content/faq/*",
      format: { contentField: "content" },
      schema: {
        question: fields.slug({ name: { label: "Question" } }),
        answer: fields.text({
          label: "Short Answer",
          description: "Brief answer for the FAQ listing (full answer in content body)",
          multiline: true,
        }),
        category: fields.text({
          label: "Category",
          description: "Group related questions (e.g., Pricing, Hours, Policies)",
        }),
        order: fields.integer({
          label: "Display Order",
          description: "Lower numbers appear first",
          defaultValue: 0,
        }),
        content: fields.markdoc({ label: "Full Answer" }),
      },
    }),
    submissions: collection({
      label: "Form Submissions",
      slugField: "id",
      path: "src/content/submissions/*",
      format: { contentField: "notes" },
      // Keystatic has no read-only flag — treat the value fields as
      // canonical and use this collection mainly to triage `status` and
      // jot private `notes`. The /anglesite:inbox skill syncs from KV.
      schema: {
        id: fields.slug({
          name: {
            label: "ID",
            description: "Generated by the worker; do not edit",
          },
        }),
        formSlug: fields.text({
          label: "Form",
          description: "Slug of the form this submission came from",
        }),
        formTitle: fields.text({ label: "Form Title" }),
        submittedAt: fields.text({
          label: "Submitted At",
          description: "ISO timestamp from the worker",
        }),
        status: fields.select({
          label: "Status",
          options: [
            { label: "New", value: "new" },
            { label: "Archived", value: "archived" },
            { label: "Spam", value: "spam" },
          ],
          defaultValue: "new",
        }),
        aiCategory: fields.select({
          label: "AI Category",
          description: "On-device suggestion (advisory). The Status field above is what you triage.",
          options: [
            { label: "—", value: "" },
            { label: "Lead", value: "lead" },
            { label: "Support", value: "support" },
            { label: "Question", value: "question" },
            { label: "Other", value: "other" },
          ],
          defaultValue: "",
        }),
        aiSpam: fields.select({
          label: "AI Spam?",
          description: "On-device suggestion (advisory).",
          options: [
            { label: "—", value: "" },
            { label: "Yes", value: "yes" },
            { label: "No", value: "no" },
          ],
          defaultValue: "",
        }),
        aiReason: fields.text({
          label: "AI Reason",
          description: "Why the model suggested the above. Advisory — safe to ignore or edit.",
          multiline: true,
        }),
        senderName: fields.text({ label: "Sender Name" }),
        senderEmail: fields.text({ label: "Sender Email" }),
        ip: fields.text({
          label: "IP",
          description: "Submitter IP captured by the worker",
        }),
        entries: fields.array(
          fields.object({
            key: fields.text({ label: "Field Name" }),
            label: fields.text({ label: "Label" }),
            type: fields.text({ label: "Type" }),
            value: fields.text({ label: "Value", multiline: true }),
          }),
          {
            label: "Submitted Values",
            itemLabel: (props) =>
              `${props.fields.label.value || props.fields.key.value || "(field)"}: ${
                (props.fields.value.value || "").slice(0, 60)
              }`,
          },
        ),
        notes: fields.markdoc({
          label: "Private Notes",
          description: "Owner-only notes; not visible on the public site",
        }),
      },
    }),
    forms: collection({
      label: "Forms",
      slugField: "slug",
      path: "src/content/forms/*",
      format: { contentField: "intro" },
      schema: {
        title: fields.text({
          label: "Title",
          description: "Heading shown above the form",
          validation: { isRequired: true },
        }),
        slug: fields.slug({
          name: {
            label: "Slug",
            description: "URL path — the form renders at /forms/<slug>",
          },
        }),
        description: fields.text({
          label: "Description",
          description: "Short blurb shown under the title",
          multiline: true,
        }),
        destinationEmail: fields.text({
          label: "Destination Email",
          description: "Where submissions for this form are forwarded",
          validation: { isRequired: true },
        }),
        successMessage: fields.text({
          label: "Success Message",
          description:
            "Shown after submission. Leave empty if you set a Redirect URL.",
          multiline: true,
        }),
        redirectUrl: fields.text({
          label: "Redirect URL",
          description:
            "Send the visitor here after submission (overrides Success Message)",
        }),
        rateLimitSeconds: fields.integer({
          label: "Rate Limit (seconds)",
          description: "Per-IP cooldown between submissions",
          defaultValue: 60,
          validation: { min: 0, max: 3600 },
        }),
        fields: fields.array(
          fields.object({
            name: fields.text({
              label: "Name",
              description: "Form field name (used in submissions, no spaces)",
              validation: { isRequired: true },
            }),
            label: fields.text({
              label: "Label",
              description: "Visible label",
              validation: { isRequired: true },
            }),
            type: fields.select({
              label: "Type",
              options: [
                { label: "Text", value: "text" },
                { label: "Email", value: "email" },
                { label: "Phone", value: "tel" },
                { label: "Long text", value: "textarea" },
                { label: "Number", value: "number" },
                { label: "Dropdown", value: "select" },
                { label: "Radio", value: "radio" },
                { label: "Checkbox", value: "checkbox" },
                { label: "1–5 scale", value: "scale" },
                { label: "Date", value: "date" },
                { label: "Hidden (UTM passthrough)", value: "hidden" },
              ],
              defaultValue: "text",
            }),
            required: fields.checkbox({
              label: "Required",
              defaultValue: false,
            }),
            placeholder: fields.text({ label: "Placeholder" }),
            helpText: fields.text({
              label: "Help Text",
              description: "Shown beneath the field",
            }),
            options: fields.array(fields.text({ label: "Option" }), {
              label: "Options",
              description:
                "Used by Dropdown, Radio, Checkbox. One per row.",
              itemLabel: (props) => props.value || "Option",
            }),
            minLength: fields.integer({ label: "Min Length" }),
            maxLength: fields.integer({ label: "Max Length" }),
            min: fields.integer({ label: "Min (number / scale)" }),
            max: fields.integer({ label: "Max (number / scale)" }),
            pattern: fields.text({
              label: "Pattern",
              description: "Regex (without delimiters) for text/tel fields",
            }),
            defaultValue: fields.text({
              label: "Default Value",
              description: "Used as-is for hidden fields (UTM tags read at runtime)",
            }),
          }),
          {
            label: "Fields",
            itemLabel: (props) =>
              `${props.fields.label.value || "(unlabeled)"} — ${props.fields.type.value}`,
          },
        ),
        intro: fields.markdoc({
          label: "Intro",
          description: "Optional rich-text intro shown above the form",
        }),
      },
    }),
};

export default config({
  storage: { kind: "local" },
  collections: allCollections,
});
