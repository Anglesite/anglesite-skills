/**
 * Astro content collection schemas.
 *
 * Validates frontmatter at build time for all Markdoc files in
 * `src/content/`. The Zod schema here must stay in sync with the
 * Keystatic field definitions in `keystatic.config.ts`.
 *
 * Uses the Astro Content Layer API with `glob` loaders. The glob
 * loader does not warn for empty or missing collection directories,
 * so every collection is registered unconditionally — Keystatic
 * creates directories on demand the first time the owner adds an
 * entry.
 *
 * @see https://docs.astro.build/en/guides/content-collections/
 * @module
 */

import { defineCollection, z } from "astro:content";
import { glob } from "astro/loaders";

/** Build a `glob` loader for a collection directory. */
const contentLoader = (name: string) =>
  glob({ pattern: "**/*.{mdoc,mdx,md}", base: `./src/content/${name}` });

/**
 * A frontmatter date, parsed to a `Date`. Keystatic saves `2026-06-09` without
 * quotes, which YAML reads as a `Date`; with quotes it is a string. Rejects
 * unparseable values so a typo fails content validation with the entry's file
 * path, instead of producing an Invalid Date that throws later (e.g. in
 * `toISOString()`) mid-render.
 */
const dateField = () =>
  z
    .union([z.string(), z.date()])
    .transform((value) => new Date(value))
    .refine((date) => !Number.isNaN(date.getTime()), { message: "Invalid date" });

/** Blog posts stored in `src/content/posts/` as `.mdx` / `.mdoc` files. */
const posts = defineCollection({
  loader: contentLoader("posts"),
  schema: z.object({
    /** Post title (also used as the URL slug source in Keystatic). */
    title: z.string(),
    /** Short summary for search engines and social sharing. */
    description: z.string(),
    /** ISO date string, transformed to a `Date` object at build time. */
    publishDate: dateField(),
    /** Path relative to `public/` (e.g. `/images/blog/photo.webp`). */
    image: z.string().optional(),
    /** Alt text for the post image — required if `image` is set. */
    imageAlt: z.string().optional(),
    /** Categorization tags, customized per business by `/anglesite:design-interview`. */
    tags: z.array(z.string()).default([]),
    /** When true, the post is excluded from the production build and RSS feed. */
    draft: z.boolean().default(false),
    /** Marks this post for the newsletter. Nothing is emailed on deploy; the owner sends the email (see `/anglesite:newsletter`). */
    sendNewsletter: z.boolean().default(false),
    /** Set to false to hide the comments widget on this post (no-op if comments aren't configured). */
    comments: z.boolean().default(true),
    /** URLs where this post was cross-posted (rendered as `u-syndication` links). */
    syndication: z.array(z.string().url()).default([]),
    /** Membership tier required to read this post. `premium` triggers edge gating via /anglesite:membership. */
    tier: z.enum(["public", "premium"]).default("public"),
    /** When `tier` is `premium`, number of leading paragraphs to render publicly as a teaser. */
    publicPreview: z.number().int().min(0).default(2),
  }),
});

/** IndieWeb notes (short, often titleless posts) stored in `src/content/notes/`. */
const notes = defineCollection({
  loader: contentLoader("notes"),
  schema: z.object({
    slug: z.string(),
    publishDate: dateField(),
    title: z.string().optional(),
    image: z.string().optional(),
    imageAlt: z.string().optional(),
    inReplyTo: z.string().url().optional(),
    bookmarkOf: z.string().url().optional(),
    likeOf: z.string().url().optional(),
    repostOf: z.string().url().optional(),
    syndication: z.array(z.string().url()).default([]),
    draft: z.boolean().default(false),
  }),
});

/** Services or menu items stored in `src/content/services/`. */
const services = defineCollection({
  loader: contentLoader("services"),
  schema: z.object({
    /** Service name (also used as the URL slug source in Keystatic). */
    name: z.string(),
    /** Short description for listings and search engines. */
    description: z.string(),
    /** Price or price range (free-text, e.g. "$50", "$25–$75", "Free"). */
    price: z.string().optional(),
    /** Path relative to `public/` (e.g. `/images/services/photo.webp`). */
    image: z.string().optional(),
    /** Alt text for the service image. */
    imageAlt: z.string().optional(),
    /** Display order (lower numbers appear first). */
    order: z.number().default(0),
  }),
});

/** Team or staff members stored in `src/content/team/`. */
const team = defineCollection({
  loader: contentLoader("team"),
  schema: z.object({
    /** Person's name. */
    name: z.string(),
    /** Job title or role. */
    role: z.string().optional(),
    /** Short biography for listings. */
    bio: z.string().optional(),
    /** Path relative to `public/` (e.g. `/images/team/photo.webp`). */
    photo: z.string().optional(),
    /** Alt text for the team photo. */
    photoAlt: z.string().optional(),
    /** Display order (lower numbers appear first). */
    order: z.number().default(0),
  }),
});

/** Customer testimonials stored in `src/content/testimonials/`. */
const testimonials = defineCollection({
  loader: contentLoader("testimonials"),
  schema: z.object({
    /** Name of the person giving the testimonial. */
    author: z.string(),
    /** The testimonial quote (short version for listings). */
    quote: z.string(),
    /** Author's business name or role for attribution. */
    attribution: z.string().optional(),
    /** Date the testimonial was given. */
    date: dateField().optional(),
    /** Star rating (1–5). */
    rating: z.number().min(1).max(5).optional(),
  }),
});

/** Gallery images stored in `src/content/gallery/`. */
const gallery = defineCollection({
  loader: contentLoader("gallery"),
  schema: z.object({
    /** Path relative to `public/` (e.g. `/images/gallery/photo.webp`). */
    image: z.string(),
    /** Alt text describing the image (required for accessibility). */
    alt: z.string(),
    /** Optional caption shown below the image. */
    caption: z.string().optional(),
    /** Category for filtering (e.g. "Interior", "Food", "Events"). */
    category: z.string().optional(),
    /** Display order (lower numbers appear first). */
    order: z.number().default(0),
  }),
});

/** Events stored in `src/content/events/`. */
const events = defineCollection({
  loader: contentLoader("events"),
  schema: z.object({
    /** Event title. */
    title: z.string(),
    /** Event date as ISO string. */
    date: dateField(),
    /** Start time (e.g. "7:00 PM"). */
    time: z.string().optional(),
    /** End time (e.g. "9:00 PM"). */
    endTime: z.string().optional(),
    /** Location name or address. */
    location: z.string().optional(),
    /** Short description for listings and search engines. */
    description: z.string(),
    /** Whether the event repeats (e.g. "weekly", "monthly"). */
    recurring: z.string().optional(),
    /** Path relative to `public/` (e.g. `/images/events/photo.webp`). */
    image: z.string().optional(),
    /** Alt text for the event image. */
    imageAlt: z.string().optional(),
  }),
});

/** Menus stored in `src/content/menus/` (e.g. "Lunch", "Dinner", "Drinks"). */
const menus = defineCollection({
  loader: contentLoader("menus"),
  schema: z.object({
    /** Menu name (e.g. "Lunch", "Dinner", "Drinks"). */
    name: z.string(),
    /** When this menu is available (e.g. "Available weekdays 11am–3pm"). */
    description: z.string().optional(),
    /** Display order (lower numbers appear first). */
    order: z.number().default(0),
    /** How multiple menus are displayed: scroll (one page), tabs, or separate pages. */
    layout: z
      .enum(["scroll", "tabs", "pages"])
      .optional(),
    /** Menu type — affects styling and semantic hints. */
    menuType: z
      .enum([
        "standard",
        "daily-specials",
        "seasonal",
        "kids",
        "catering",
        "wine-cocktails",
      ])
      .default("standard"),
  }),
});

/** Menu sections stored in `src/content/menuSections/` (e.g. "Appetizers", "Entrees"). */
const menuSections = defineCollection({
  loader: contentLoader("menuSections"),
  schema: z.object({
    /** Section name (e.g. "Appetizers", "Entrees", "Desserts"). */
    name: z.string(),
    /** Slug of the parent menu this section belongs to. */
    menu: z.string().optional(),
    /** Optional section description. */
    description: z.string().optional(),
    /** Display order (lower numbers appear first). */
    order: z.number().default(0),
  }),
});

/** Menu items stored in `src/content/menuItems/`. */
const menuItems = defineCollection({
  loader: contentLoader("menuItems"),
  schema: z.object({
    /** Item name. */
    name: z.string(),
    /** Slug of the parent section this item belongs to. */
    section: z.string().optional(),
    /** Dish description. */
    description: z.string().optional(),
    /** Price or range (free-text, e.g. "$12", "$12–$16", "Market Price"). */
    price: z.string().optional(),
    /** Path relative to `public/` (e.g. `/images/menu/photo.webp`). */
    image: z.string().optional(),
    /** Alt text for the item image — required if `image` is set. */
    imageAlt: z.string().optional(),
    /** Standardized dietary tags. */
    dietary: z.array(z.string()).default([]),
    /** Restaurant-specific tags (spice levels, house specialties, etc.). */
    customTags: z
      .array(
        z.object({
          label: z.string(),
          icon: z.string().optional(),
          color: z.string().optional(),
        }),
      )
      .default([]),
    /** Whether this item is currently available (false hides seasonal/sold-out items). */
    available: z.boolean().default(true),
    /** Display order (lower numbers appear first). */
    order: z.number().default(0),
  }),
});

/** FAQ entries stored in `src/content/faq/`. */
const faq = defineCollection({
  loader: contentLoader("faq"),
  schema: z.object({
    /** The question. */
    question: z.string(),
    /** The answer (short version for listings; full answer in the content body). */
    answer: z.string(),
    /** Category for grouping related questions. */
    category: z.string().optional(),
    /** Display order (lower numbers appear first). */
    order: z.number().default(0),
  }),
});

/** Products for Snipcart ecommerce stored in `src/content/products/`. */
const products = defineCollection({
  loader: contentLoader("products"),
  schema: z.object({
    /** Product name (also used as the URL slug source in Keystatic). */
    name: z.string(),
    /** Short description for listings and search engines. */
    description: z.string(),
    /** Price in cents (e.g., 4500 = $45.00). */
    price: z.number(),
    /** Path relative to `public/` (e.g. `/images/products/photo.webp`). */
    image: z.string().optional(),
    /** Alt text for the product image. */
    imageAlt: z.string().optional(),
    /** Weight in grams (for shipping calculation). */
    weight: z.number().optional(),
    /** Display order (lower numbers appear first). */
    order: z.number().default(0),
  }),
});

/** Podcast episodes stored in `src/content/episodes/`. */
const episodes = defineCollection({
  loader: contentLoader("episodes"),
  schema: z.object({
    /** Episode title. */
    title: z.string(),
    /** Short description for listings, RSS, and search engines. */
    description: z.string(),
    /** Publish date as ISO string. */
    publishDate: dateField(),
    /** Path to the audio file relative to `public/` (e.g. `/audio/ep-01.mp3`)
     *  or an absolute URL when audio is hosted off-site (Buzzsprout, S3). */
    audioUrl: z.string(),
    /** Audio MIME type — usually `audio/mpeg` for MP3. */
    audioType: z.string().default("audio/mpeg"),
    /** Audio file size in bytes — required by RSS `<enclosure length>`. */
    audioLength: z.number().optional(),
    /** Episode duration in `HH:MM:SS` or `MM:SS` form. */
    duration: z.string().optional(),
    /** Sequential episode number within its season. */
    episodeNumber: z.number().optional(),
    /** Season number. */
    season: z.number().optional(),
    /** Episode type — `full` (default), `trailer`, or `bonus`. */
    episodeType: z.enum(["full", "trailer", "bonus"]).default("full"),
    /** Whether the episode contains explicit content. */
    explicit: z.boolean().default(false),
    /** Guests featured in the episode (free-text names). */
    guests: z.array(z.string()).default([]),
    /** Episode artwork relative to `public/` — falls back to show artwork. */
    image: z.string().optional(),
    /** Alt text for the episode image. */
    imageAlt: z.string().optional(),
    /** Optional YouTube video URL (full watch URL or short youtu.be link).
     *  When set, the episode page embeds a privacy-respecting youtube-nocookie
     *  iframe alongside the audio player. */
    youtubeUrl: z.string().optional(),
    /** When true, excluded from the build and the RSS feed. */
    draft: z.boolean().default(false),
  }),
});

/** Creative experiments stored in `src/content/experiments/`. */
const experiments = defineCollection({
  loader: contentLoader("experiments"),
  schema: z.object({
    /** Experiment title. */
    title: z.string(),
    /** Short description for the gallery listing. */
    description: z.string(),
    /** Date the experiment was created. */
    date: dateField(),
    /** Tags for categorization (e.g., "p5.js", "Three.js", "audio"). */
    tags: z.array(z.string()).default([]),
    /** Library or framework used. */
    library: z.string().optional(),
    /** Thumbnail image path relative to `public/`. */
    thumbnail: z.string().optional(),
    /** When true, excluded from the gallery. */
    draft: z.boolean().default(false),
  }),
});

/**
 * Custom forms (RSVP, lead capture, survey, callback) stored in
 * `src/content/forms/`. The dynamic `/forms/[slug]` route renders these,
 * and the `forms-handler` Worker validates submissions against the same
 * field definitions.
 */
const formField = z.object({
  name: z.string(),
  label: z.string(),
  type: z.enum([
    "text",
    "email",
    "tel",
    "textarea",
    "number",
    "select",
    "radio",
    "checkbox",
    "scale",
    "date",
    "hidden",
  ]),
  required: z.boolean().default(false),
  placeholder: z.string().optional(),
  helpText: z.string().optional(),
  options: z.array(z.string()).default([]),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  pattern: z.string().optional(),
  defaultValue: z.string().optional(),
});

const forms = defineCollection({
  loader: contentLoader("forms"),
  schema: z.object({
    title: z.string(),
    slug: z.string(),
    description: z.string().optional(),
    destinationEmail: z.string().email(),
    successMessage: z.string().optional(),
    redirectUrl: z.string().optional(),
    rateLimitSeconds: z.number().min(0).max(3600).default(60),
    fields: z.array(formField).default([]),
  }),
});

/**
 * Persisted form submissions, synced from the Worker's D1 database into
 * `src/content/submissions/*.mdoc` by `npm run ai-inbox-fetch`. The
 * Keystatic inbox uses these for triage (status: new/archived/spam) and
 * CSV export. Not rendered on the public site — they live in the content
 * tree to keep editing and version history consistent with everything
 * else, but no Astro page reads from this collection.
 */
const submissions = defineCollection({
  loader: contentLoader("submissions"),
  schema: z.object({
    /** Sortable submission ID generated by the worker. */
    id: z.string(),
    /** Slug of the form this submission came from (`contact` for /contact). */
    formSlug: z.string(),
    /** Human-friendly title of the form. */
    formTitle: z.string().optional(),
    /** ISO timestamp from the worker. */
    submittedAt: z.string(),
    /** Triage state — owner-editable in Keystatic. */
    status: z.enum(["new", "archived", "spam"]).default("new"),
    /** Best-effort identifier for list views. */
    senderName: z.string().optional(),
    /** Best-effort email for list views and reply-to. */
    senderEmail: z.string().optional(),
    /** Submitter IP captured by the worker. */
    ip: z.string().optional(),
    /** Field-by-field record of the submission. */
    entries: z
      .array(
        z.object({
          key: z.string(),
          label: z.string().optional(),
          type: z.string().optional(),
          value: z.string().default(""),
        }),
      )
      .default([]),
  }),
});

export const collections = {
  posts,
  notes,
  services,
  team,
  testimonials,
  gallery,
  events,
  menus,
  menuSections,
  menuItems,
  faq,
  products,
  experiments,
  episodes,
  forms,
  submissions,
};
