/**
 * First-party loader for `ShopifyBuyButton.astro`.
 *
 * The site's Content-Security-Policy has no `'unsafe-inline'`, so the
 * component cannot pass its props to an inline `<script>`. Instead each
 * product node carries them as `data-shopify-*` attributes and this module —
 * bundled by Astro and served from `/_astro/` under `script-src 'self'` —
 * reads them.
 *
 * @module
 */

const SDK_URL =
  "https://sdks.shopifycdn.com/buy-button/latest/buy-button-storefront.min.js";

interface ShopifyUI {
  createComponent(type: "product", options: Record<string, unknown>): void;
}

interface ShopifyBuyGlobal {
  buildClient(options: { domain: string; storefrontAccessToken: string }): unknown;
  UI?: { onReady(client: unknown): Promise<ShopifyUI> };
}

type ShopifyWindow = Window & { ShopifyBuy?: ShopifyBuyGlobal };

/**
 * Render a Shopify product card into every `[data-shopify-product]` node on
 * the page. The Buy Button SDK is loaded once and shared by all nodes.
 * Safe to call more than once — already-rendered nodes are skipped.
 */
export function initShopifyBuyButtons(doc: Document = document): void {
  const nodes = [
    ...doc.querySelectorAll<HTMLElement>("[data-shopify-product]:not([data-shopify-ready])"),
  ];
  if (nodes.length === 0) return;
  for (const node of nodes) node.dataset.shopifyReady = "";

  const win = doc.defaultView as ShopifyWindow;

  const start = () => {
    const sdk = win.ShopifyBuy;
    if (!sdk?.UI) return;
    for (const node of nodes) {
      const client = sdk.buildClient({
        domain: node.dataset.shopifyDomain ?? "",
        storefrontAccessToken: node.dataset.shopifyToken ?? "",
      });
      void sdk.UI.onReady(client).then((ui) => {
        ui.createComponent("product", {
          id: node.dataset.shopifyProduct,
          node,
          moneyFormat: "%24%7B%7Bamount%7D%7D",
          options: {
            product: {
              buttonDestination: "checkout",
              contents: { img: true, title: true, price: true, description: false },
              text: { button: node.dataset.shopifyLabel ?? "Buy Now" },
            },
            cart: { popup: true },
          },
        });
      });
    }
  };

  if (win.ShopifyBuy?.UI) {
    start();
    return;
  }
  const script = doc.createElement("script");
  script.async = true;
  script.src = SDK_URL;
  script.onload = start;
  doc.head.appendChild(script);
}
