// @vitest-environment jsdom
/**
 * Behaviour tests for the first-party embed loaders in template/src/scripts/.
 * Each reads its settings from data-* attributes (the site CSP forbids inline
 * scripts, so components cannot pass props via `define:vars`).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { initPaddleCheckout } from "../template/src/scripts/paddle-checkout.js";
import { initShopifyBuyButtons } from "../template/src/scripts/shopify-buy-button.js";
import { initBookingWidgets } from "../template/src/scripts/booking-widget.js";

type AnyWindow = Window & Record<string, any>;
const win = window as unknown as AnyWindow;

/** Third-party <script> elements the loader appended to <head>. */
function injectedScripts(): HTMLScriptElement[] {
  return [...document.head.querySelectorAll<HTMLScriptElement>("script[src]")];
}

beforeEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  delete win.Paddle;
  delete win.ShopifyBuy;
  delete win.Cal;
  delete win.Calendly;
});

// ---------------------------------------------------------------------------
// Paddle
// ---------------------------------------------------------------------------

describe("initPaddleCheckout", () => {
  function fakePaddle() {
    return {
      Environment: { set: vi.fn() },
      Initialize: vi.fn(),
      Checkout: { open: vi.fn() },
    };
  }
  const button = (price: string, sandbox: boolean, token = sandbox ? "test_abc" : "live_abc") =>
    `<button data-paddle-token="${token}" data-paddle-price="${price}" data-paddle-sandbox="${sandbox}"></button>`;

  it("does nothing on a page without Paddle buttons", () => {
    initPaddleCheckout();
    expect(injectedScripts()).toEqual([]);
  });

  it("loads sandbox Paddle.js for a test_ token and sets the sandbox environment", () => {
    document.body.innerHTML = button("pri_1", true);
    initPaddleCheckout();
    const [script] = injectedScripts();
    expect(script.src).toBe("https://sandbox-cdn.paddle.com/paddle/v2/paddle.js");

    const paddle = (win.Paddle = fakePaddle());
    script.onload!(new Event("load"));
    expect(paddle.Environment.set).toHaveBeenCalledWith("sandbox");
    expect(paddle.Initialize).toHaveBeenCalledWith({ token: "test_abc" });
  });

  it("loads production Paddle.js for a live_ token without touching the environment", () => {
    document.body.innerHTML = button("pri_1", false);
    initPaddleCheckout();
    const [script] = injectedScripts();
    expect(script.src).toBe("https://cdn.paddle.com/paddle/v2/paddle.js");

    const paddle = (win.Paddle = fakePaddle());
    script.onload!(new Event("load"));
    expect(paddle.Environment.set).not.toHaveBeenCalled();
    expect(paddle.Initialize).toHaveBeenCalledWith({ token: "live_abc" });
  });

  it("initialises once and opens each button's own price", () => {
    document.body.innerHTML = button("pri_1", true) + button("pri_2", true);
    const paddle = (win.Paddle = fakePaddle());
    initPaddleCheckout();

    expect(injectedScripts()).toEqual([]); // Paddle.js already present
    expect(paddle.Initialize).toHaveBeenCalledTimes(1);

    const [first, second] = document.querySelectorAll("button");
    second.click();
    expect(paddle.Checkout.open).toHaveBeenLastCalledWith({ items: [{ priceId: "pri_2" }] });
    first.click();
    expect(paddle.Checkout.open).toHaveBeenLastCalledWith({ items: [{ priceId: "pri_1" }] });
  });

  it("is idempotent — a second call does not double-wire buttons", () => {
    document.body.innerHTML = button("pri_1", true);
    const paddle = (win.Paddle = fakePaddle());
    initPaddleCheckout();
    initPaddleCheckout();
    document.querySelector("button")!.click();
    expect(paddle.Initialize).toHaveBeenCalledTimes(1);
    expect(paddle.Checkout.open).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Shopify
// ---------------------------------------------------------------------------

describe("initShopifyBuyButtons", () => {
  function fakeShopify() {
    const ui = { createComponent: vi.fn() };
    return {
      ui,
      sdk: {
        buildClient: vi.fn((options: unknown) => ({ client: options })),
        UI: { onReady: vi.fn(async () => ui) },
      },
    };
  }
  const node = (product: string, label = "Buy Now") =>
    `<div id="shopify-product-${product}" data-shopify-domain="shop.myshopify.com" data-shopify-token="tok" data-shopify-product="${product}" data-shopify-label="${label}"></div>`;

  it("does nothing on a page without product nodes", () => {
    initShopifyBuyButtons();
    expect(injectedScripts()).toEqual([]);
  });

  it("loads the Buy Button SDK once for several products", () => {
    document.body.innerHTML = node("1") + node("2");
    initShopifyBuyButtons();
    const scripts = injectedScripts();
    expect(scripts).toHaveLength(1);
    expect(scripts[0].src).toBe(
      "https://sdks.shopifycdn.com/buy-button/latest/buy-button-storefront.min.js",
    );
  });

  it("creates a product component per node from its data attributes", async () => {
    document.body.innerHTML = node("1") + node("2", "Add to bag");
    initShopifyBuyButtons();
    const { sdk, ui } = fakeShopify();
    win.ShopifyBuy = sdk;
    injectedScripts()[0].onload!(new Event("load"));
    await vi.waitFor(() => expect(ui.createComponent).toHaveBeenCalledTimes(2));

    expect(sdk.buildClient).toHaveBeenCalledWith({
      domain: "shop.myshopify.com",
      storefrontAccessToken: "tok",
    });
    const [type, options] = ui.createComponent.mock.calls[1];
    expect(type).toBe("product");
    expect(options.id).toBe("2");
    expect(options.node).toBe(document.getElementById("shopify-product-2"));
    expect(options.options.product.text.button).toBe("Add to bag");
  });

  it("skips the SDK download when it is already on the page", async () => {
    document.body.innerHTML = node("1");
    const { sdk, ui } = fakeShopify();
    win.ShopifyBuy = sdk;
    initShopifyBuyButtons();
    expect(injectedScripts()).toEqual([]);
    await vi.waitFor(() => expect(ui.createComponent).toHaveBeenCalledTimes(1));
  });
});

// ---------------------------------------------------------------------------
// Booking (Cal.com + Calendly)
// ---------------------------------------------------------------------------

describe("initBookingWidgets", () => {
  /** Everything queued on the Cal() stub, as [method, options] pairs. */
  const calQueue = () => (win.Cal.q as unknown[][]).map((args) => [...args]);

  it("does nothing on a page without booking elements", () => {
    initBookingWidgets();
    expect(win.Cal).toBeUndefined();
    expect(injectedScripts()).toEqual([]);
  });

  it("cal inline: loads embed.js and queues init + inline for the element", () => {
    document.body.innerHTML = `<div id="booking-cal" data-booking="cal-inline" data-cal-link="jane/30min" data-brand-color="2563eb"></div>`;
    initBookingWidgets();

    expect(injectedScripts().map((s) => s.src)).toEqual(["https://app.cal.com/embed/embed.js"]);
    expect(calQueue()).toEqual([
      ["init", { origin: "https://cal.com" }],
      [
        "inline",
        {
          elementOrSelector: document.getElementById("booking-cal"),
          calLink: "jane/30min",
          config: { theme: "auto", brandColor: "2563eb" },
        },
      ],
    ]);
  });

  it("cal floating: queues floatingButton with the button text", () => {
    document.body.innerHTML = `<div hidden data-booking="cal-floating" data-cal-link="jane" data-brand-color="000000" data-button-text="Schedule"></div>`;
    initBookingWidgets();
    expect(calQueue()[1]).toEqual([
      "floatingButton",
      { calLink: "jane", buttonText: "Schedule", config: { theme: "auto", brandColor: "000000" } },
    ]);
  });

  it("cal button: only loads embed.js (it handles [data-cal-link] clicks itself)", () => {
    document.body.innerHTML = `<button data-booking="cal-button" data-cal-link="jane"></button>`;
    initBookingWidgets();
    expect(injectedScripts()).toHaveLength(1);
    expect(calQueue()).toEqual([["init", { origin: "https://cal.com" }]]);
  });

  it("loads embed.js once for several Cal widgets", () => {
    document.body.innerHTML =
      `<div data-booking="cal-inline" data-cal-link="a"></div>` +
      `<button data-booking="cal-button" data-cal-link="b"></button>`;
    initBookingWidgets();
    expect(injectedScripts()).toHaveLength(1);
  });

  it("calendly floating: opens the badge once the page has loaded", () => {
    document.body.innerHTML = `<div hidden data-booking="calendly-floating" data-url="https://calendly.com/jane" data-brand-color="#2563eb" data-button-text="Book"></div>`;
    win.Calendly = { initBadgeWidget: vi.fn(), initPopupWidget: vi.fn() };
    initBookingWidgets();
    window.dispatchEvent(new Event("load"));
    expect(win.Calendly.initBadgeWidget).toHaveBeenCalledWith({
      url: "https://calendly.com/jane",
      text: "Book",
      color: "#2563eb",
      textColor: "#ffffff",
    });
    expect(win.Cal).toBeUndefined();
  });

  it("calendly button: opens the popup on click", () => {
    document.body.innerHTML = `<button data-booking="calendly-button" data-url="https://calendly.com/jane/30min"></button>`;
    win.Calendly = { initBadgeWidget: vi.fn(), initPopupWidget: vi.fn() };
    initBookingWidgets();
    document.querySelector("button")!.click();
    expect(win.Calendly.initPopupWidget).toHaveBeenCalledWith({
      url: "https://calendly.com/jane/30min",
    });
  });

  it("calendly button: a click before widget.js has loaded does not throw", () => {
    document.body.innerHTML = `<button data-booking="calendly-button" data-url="https://calendly.com/jane"></button>`;
    initBookingWidgets();
    expect(() => document.querySelector("button")!.click()).not.toThrow();
  });

  it("is idempotent — a second call does not re-queue widgets", () => {
    document.body.innerHTML = `<div data-booking="cal-inline" data-cal-link="jane"></div>`;
    initBookingWidgets();
    initBookingWidgets();
    expect(calQueue()).toHaveLength(2); // init + inline, once
  });
});
