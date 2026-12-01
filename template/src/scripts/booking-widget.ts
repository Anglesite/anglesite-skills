/**
 * First-party loader for `BookingWidget.astro` (Cal.com and Calendly).
 *
 * The site's Content-Security-Policy has no `'unsafe-inline'`, so the
 * component cannot use the providers' copy-paste inline snippets. Instead it
 * renders an element with a `data-booking` attribute naming the variant
 * (`cal-inline`, `cal-floating`, `cal-button`, `calendly-floating`,
 * `calendly-button`) plus the settings as further `data-*` attributes, and
 * this module — bundled by Astro and served from `/_astro/` under
 * `script-src 'self'` — reads them. Calendly's inline style needs no script
 * of ours: its `widget.js` finds `.calendly-inline-widget` on its own.
 *
 * @module
 */

const CAL_EMBED_JS = "https://app.cal.com/embed/embed.js";

type CalApi = ((...args: unknown[]) => void) & {
  loaded?: boolean;
  ns?: Record<string, unknown>;
  q?: unknown[];
};

interface CalendlyGlobal {
  initBadgeWidget(options: Record<string, string>): void;
  initPopupWidget(options: { url: string }): void;
}

type BookingWindow = Window & { Cal?: CalApi; Calendly?: CalendlyGlobal };

/**
 * Cal.com's embed bootstrap (their documented snippet, unminified): defines a
 * `Cal()` stub that queues calls and injects `embed.js` on first use.
 */
function ensureCal(win: BookingWindow): CalApi {
  if (win.Cal) return win.Cal;
  const doc = win.document;
  const push = (target: { q?: unknown[] }, args: unknown) => {
    (target.q ??= []).push(args);
  };
  const cal: CalApi = function (...args: unknown[]) {
    if (!cal.loaded) {
      cal.ns = {};
      cal.q = cal.q ?? [];
      doc.head.appendChild(doc.createElement("script")).src = CAL_EMBED_JS;
      cal.loaded = true;
    }
    if (args[0] === "init") {
      const api: CalApi = (...apiArgs: unknown[]) => push(api, apiArgs);
      const namespace = args[1];
      api.q = api.q ?? [];
      if (typeof namespace === "string") {
        cal.ns![namespace] = api;
        push(api, args);
      } else {
        push(cal, args);
      }
      return;
    }
    push(cal, args);
  };
  win.Cal = cal;
  cal("init", { origin: "https://cal.com" });
  return cal;
}

/** Run `fn` once the page (including async third-party scripts) has loaded. */
function whenLoaded(win: Window, fn: () => void): void {
  if (win.document.readyState === "complete") fn();
  else win.addEventListener("load", fn, { once: true });
}

/**
 * Activate every `[data-booking]` element on the page.
 * Safe to call more than once — already-activated elements are skipped.
 */
export function initBookingWidgets(doc: Document = document): void {
  const win = doc.defaultView as BookingWindow;
  const nodes = doc.querySelectorAll<HTMLElement>("[data-booking]:not([data-booking-ready])");

  for (const el of nodes) {
    el.dataset.bookingReady = "";
    const { booking, calLink = "", brandColor = "", buttonText = "Book Now", url = "" } = el.dataset;
    const config = { theme: "auto", brandColor };

    switch (booking) {
      case "cal-inline":
        ensureCal(win)("inline", { elementOrSelector: el, calLink, config });
        break;
      case "cal-floating":
        ensureCal(win)("floatingButton", { calLink, buttonText, config });
        break;
      case "cal-button":
        // embed.js opens the popup itself for any clicked [data-cal-link]
        // element; it only needs to be loaded.
        ensureCal(win);
        break;
      case "calendly-floating":
        whenLoaded(win, () => {
          win.Calendly?.initBadgeWidget({
            url,
            text: buttonText,
            color: brandColor,
            textColor: "#ffffff",
          });
        });
        break;
      case "calendly-button":
        el.addEventListener("click", (event) => {
          event.preventDefault();
          win.Calendly?.initPopupWidget({ url });
        });
        break;
    }
  }
}
