// ---------------------------------------------------------------------------
// Booking widget helpers — URL builders, embed generators, Schema.org, CSP
// ---------------------------------------------------------------------------

export type BookingProvider = "cal" | "calendly";
export type BookingStyle = "inline" | "floating" | "button";

// ---------------------------------------------------------------------------
// URL builders
// ---------------------------------------------------------------------------

/**
 * Build a Cal.com booking URL.
 * @param username - Cal.com username or slug
 * @param eventSlug - Optional event type slug (omit for profile page)
 * @returns Full Cal.com URL
 */
export function buildCalUrl(username: string, eventSlug?: string): string {
  const user = username.trim();
  const base = `https://cal.com/${user}`;
  return eventSlug ? `${base}/${eventSlug.trim()}` : base;
}

/**
 * Build a Calendly booking URL.
 * @param username - Calendly username or slug
 * @param eventSlug - Optional event type slug (omit for profile page)
 * @param brandColor - Optional hex color (with or without #) for primary_color param
 * @returns Full Calendly URL with optional color param
 */
export function buildCalendlyUrl(
  username: string,
  eventSlug?: string,
  brandColor?: string,
): string {
  const user = username.trim();
  const base = eventSlug
    ? `https://calendly.com/${user}/${eventSlug.trim()}`
    : `https://calendly.com/${user}`;
  if (brandColor) {
    const hex = brandColor.replace(/^#/, "");
    return `${base}?primary_color=${hex}`;
  }
  return base;
}

// ---------------------------------------------------------------------------
// Schema.org ReserveAction
// ---------------------------------------------------------------------------

/** A Schema.org ReserveAction for structured data */
export interface ReserveAction {
  "@type": "ReserveAction";
  target: {
    "@type": "EntryPoint";
    urlTemplate: string;
    inLanguage: string;
    actionPlatform: string[];
  };
  result: {
    "@type": "Reservation";
    name: string;
  };
}

/**
 * Build Schema.org ReserveAction entries for booking event types.
 * @param provider - "cal" or "calendly"
 * @param username - Provider username/slug
 * @param eventSlugs - Event type slugs (empty array = profile page)
 * @returns Array of ReserveAction objects for JSON-LD injection
 */
export function buildReserveAction(
  provider: BookingProvider,
  username: string,
  eventSlugs: string[],
): ReserveAction[] {
  const buildUrl = provider === "cal" ? buildCalUrl : buildCalendlyUrl;
  const slugs = eventSlugs.length > 0 ? eventSlugs : [undefined];

  return slugs.map((slug) => ({
    "@type": "ReserveAction" as const,
    target: {
      "@type": "EntryPoint" as const,
      urlTemplate: buildUrl(username, slug),
      inLanguage: "en-US",
      actionPlatform: [
        "https://schema.org/DesktopWebPlatform",
        "https://schema.org/MobileWebPlatform",
      ],
    },
    result: {
      "@type": "Reservation" as const,
      name: "Appointment",
    },
  }));
}

// ---------------------------------------------------------------------------
// Brand color extraction
// ---------------------------------------------------------------------------

/**
 * Extract the --color-primary CSS custom property value from a CSS string.
 * @param css - CSS file contents
 * @param fallback - Fallback hex color if not found (default: "#000000")
 * @returns Hex color string
 */
export function extractBrandColor(css: string, fallback = "#000000"): string {
  const match = css.match(/--color-primary:\s*([^;]+)/);
  return match ? match[1].trim() : fallback;
}

// ---------------------------------------------------------------------------
// Embed snippet generators
// ---------------------------------------------------------------------------

/** Escape a string for safe inclusion in a double-quoted HTML attribute or text node */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/*
 * The generators below emit markup only — no inline `<script>` and no `on*`
 * handlers. The site's Content-Security-Policy has no `'unsafe-inline'`
 * (ADR-0008), so the providers' copy-paste snippets are blocked in production.
 * Settings travel as `data-*` attributes instead and are read by the bundled
 * first-party module `src/scripts/booking-widget.ts`: the component loads it
 * with a plain (bundled) `<script>` that calls its `initBookingWidgets()`
 * export — see `src/components/BookingWidget.astro`.
 */

/**
 * Generate Cal.com embed markup for a given style.
 * @param username - Cal.com username
 * @param eventSlug - Optional event slug
 * @param style - "inline" | "floating" | "button"
 * @param brandColor - Hex color for theming
 * @param buttonText - Button label (default: "Book Now")
 * @returns HTML string to embed in an Astro component (pair it with the
 *   `initBookingWidgets()` script — see the note above)
 */
export function buildCalEmbed(
  username: string,
  eventSlug: string | undefined,
  style: BookingStyle,
  brandColor: string,
  buttonText = "Book Now",
): string {
  const rawColor = brandColor.replace(/^#/, "");
  const calLink = escapeHtml(eventSlug ? `${username.trim()}/${eventSlug.trim()}` : username.trim());
  const color = escapeHtml(rawColor);
  const safeButtonText = escapeHtml(buttonText);

  if (style === "inline") {
    return `<div id="booking-cal" data-booking="cal-inline" data-cal-link="${calLink}" data-brand-color="${color}"></div>`;
  }

  if (style === "floating") {
    return `<div hidden data-booking="cal-floating" data-cal-link="${calLink}" data-brand-color="${color}" data-button-text="${safeButtonText}"></div>`;
  }

  // button → popup. Cal's embed.js opens the popup for any clicked
  // [data-cal-link] element and reads its settings from data-cal-config.
  const calConfig = escapeHtml(JSON.stringify({ theme: "auto", brandColor: rawColor }));
  return `<button class="booking-button" data-booking="cal-button" data-cal-link="${calLink}" data-cal-config="${calConfig}">${safeButtonText}</button>`;
}

/**
 * Generate Calendly embed markup for a given style.
 * @param username - Calendly username
 * @param eventSlug - Optional event slug
 * @param style - "inline" | "floating" | "button"
 * @param brandColor - Hex color for theming
 * @param buttonText - Button label (default: "Book Now")
 * @returns HTML string to embed in an Astro component (floating and button
 *   styles need the `initBookingWidgets()` script — see the note above)
 */
export function buildCalendlyEmbed(
  username: string,
  eventSlug: string | undefined,
  style: BookingStyle,
  brandColor: string,
  buttonText = "Book Now",
): string {
  const url = escapeHtml(buildCalendlyUrl(username, eventSlug, brandColor));
  const color = escapeHtml(brandColor.replace(/^#/, ""));
  const safeButtonText = escapeHtml(buttonText);

  const cssLink = `<link href="https://assets.calendly.com/assets/external/widget.css" rel="stylesheet">`;
  const jsScript = `<script is:inline src="https://assets.calendly.com/assets/external/widget.js" async></script>`;

  if (style === "inline") {
    return `${cssLink}\n<div class="calendly-inline-widget" data-url="${url}" style="min-width:320px;height:700px;"></div>\n${jsScript}`;
  }

  if (style === "floating") {
    return `${cssLink}\n<div hidden data-booking="calendly-floating" data-url="${url}" data-brand-color="#${color}" data-button-text="${safeButtonText}"></div>\n${jsScript}`;
  }

  // button → popup
  return `${cssLink}\n<button class="booking-button" data-booking="calendly-button" data-url="${url}">${safeButtonText}</button>\n${jsScript}`;
}
