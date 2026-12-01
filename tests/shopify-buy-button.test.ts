import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  parseShopifyEmbed,
} from "../template/scripts/shopify-buy-button.js";

const templateDir = resolve(import.meta.dirname!, "..", "template");

// ---------------------------------------------------------------------------
// parseShopifyEmbed
// ---------------------------------------------------------------------------

describe("parseShopifyEmbed", () => {
  it("extracts domain and product ID from a standard embed snippet", () => {
    const embed = `<div id="product-component-123"></div>
<script type="text/javascript">
/*<![CDATA[*/
(function () {
  var scriptURL = 'https://sdks.shopifycdn.com/buy-button/latest/buy-button-storefront.min.js';
  if (window.ShopifyBuy) {
    if (window.ShopifyBuy.UI) {
      ShopifyBuyInit();
    } else {
      loadScript();
    }
  } else {
    loadScript();
  }
  function loadScript() {
    var script = document.createElement('script');
    script.async = true;
    script.src = scriptURL;
    (document.getElementsByTagName('head')[0] || document.getElementsByTagName('body')[0]).appendChild(script);
    script.onload = ShopifyBuyInit;
  }
  function ShopifyBuyInit() {
    var client = ShopifyBuy.buildClient({
      domain: 'my-cool-store.myshopify.com',
      storefrontAccessToken: 'abc123def456',
    });
    ShopifyBuy.UI.onReady(client).then(function (ui) {
      ui.createComponent('product', {
        id: '7654321098765',
        node: document.getElementById('product-component-123'),
      });
    });
  }
})();
/*]]>*/
</script>`;

    const result = parseShopifyEmbed(embed);
    expect(result).not.toBeNull();
    expect(result!.domain).toBe("my-cool-store.myshopify.com");
    expect(result!.storefrontAccessToken).toBe("abc123def456");
    expect(result!.productId).toBe("7654321098765");
  });

  it("returns null for invalid embed code", () => {
    expect(parseShopifyEmbed("not a shopify embed")).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(parseShopifyEmbed("")).toBeNull();
  });

  it("extracts from embed with single quotes", () => {
    const embed = `domain: 'test-shop.myshopify.com', storefrontAccessToken: 'token789', id: '1234567890123'`;
    const result = parseShopifyEmbed(embed);
    expect(result).not.toBeNull();
    expect(result!.domain).toBe("test-shop.myshopify.com");
    expect(result!.storefrontAccessToken).toBe("token789");
    expect(result!.productId).toBe("1234567890123");
  });

  it("extracts from embed with double quotes", () => {
    const embed = `domain: "another-shop.myshopify.com", storefrontAccessToken: "tokenABC", id: "9876543210987"`;
    const result = parseShopifyEmbed(embed);
    expect(result).not.toBeNull();
    expect(result!.domain).toBe("another-shop.myshopify.com");
    expect(result!.storefrontAccessToken).toBe("tokenABC");
    expect(result!.productId).toBe("9876543210987");
  });
});

// ---------------------------------------------------------------------------
// ShopifyBuyButton component
// ---------------------------------------------------------------------------

describe("ShopifyBuyButton component", () => {
  const componentPath = resolve(
    templateDir,
    "src/components/ShopifyBuyButton.astro",
  );

  it("exists", () => {
    expect(existsSync(componentPath)).toBe(true);
  });

  it("accepts domain, storefrontAccessToken, and productId props", () => {
    const src = readFileSync(componentPath, "utf-8");
    expect(src).toContain("domain");
    expect(src).toContain("storefrontAccessToken");
    expect(src).toContain("productId");
  });

  it("passes its props to the loader as data-* attributes", () => {
    const src = readFileSync(componentPath, "utf-8");
    expect(src).toContain("data-shopify-domain={domain}");
    expect(src).toContain("data-shopify-token={storefrontAccessToken}");
    expect(src).toContain("data-shopify-product={productId}");
    expect(src).toContain("data-shopify-label={buttonLabel}");
  });

  it("loads the bundled first-party loader instead of an inline script", () => {
    const src = readFileSync(componentPath, "utf-8");
    expect(src).toContain('from "../scripts/shopify-buy-button"');
    expect(src).not.toContain("is:inline");
    expect(src).not.toContain("define:vars");
  });

  it("does not import a layout (it is embedded in pages)", () => {
    const src = readFileSync(componentPath, "utf-8");
    expect(src).not.toContain("import BaseLayout");
  });
});

// ---------------------------------------------------------------------------
// Pre-deploy scan allows cdn.shopify.com and sdks.shopifycdn.com when configured
// ---------------------------------------------------------------------------

describe("pre-deploy scan allows Shopify scripts", () => {
  it("includes cdn.shopify.com in allowedScripts when configured", async () => {
    const { buildAllowedScripts } = await import("../template/scripts/csp.js");
    expect(buildAllowedScripts({ ecommerce: "shopify", turnstile: false })).toContain("cdn.shopify.com");
  });

  it("includes sdks.shopifycdn.com in allowedScripts when configured", async () => {
    const { buildAllowedScripts } = await import("../template/scripts/csp.js");
    expect(buildAllowedScripts({ ecommerce: "shopify", turnstile: false })).toContain("sdks.shopifycdn.com");
  });

  it("does not include Shopify domains when not configured", async () => {
    const { buildAllowedScripts } = await import("../template/scripts/csp.js");
    const scripts = buildAllowedScripts({ turnstile: false });
    expect(scripts).not.toContain("cdn.shopify.com");
    expect(scripts).not.toContain("sdks.shopifycdn.com");
  });

  it("does not flag Shopify Buy Button SDK script when configured", async () => {
    const { scanScripts } = await import("../template/scripts/pre-deploy-check.js");
    const { buildAllowedScripts } = await import("../template/scripts/csp.js");
    const allowed = buildAllowedScripts({ ecommerce: "shopify", turnstile: false });
    const html =
      '<script src="https://sdks.shopifycdn.com/buy-button/latest/buy-button-storefront.min.js"></script>';
    expect(scanScripts(html, allowed)).toEqual([]);
  });

  it("does not flag cdn.shopify.com script when configured", async () => {
    const { scanScripts } = await import("../template/scripts/pre-deploy-check.js");
    const { buildAllowedScripts } = await import("../template/scripts/csp.js");
    const allowed = buildAllowedScripts({ ecommerce: "shopify", turnstile: false });
    const html =
      '<script src="https://cdn.shopify.com/shopifycloud/buy-button/assets/buy-button-storefront.min.js"></script>';
    expect(scanScripts(html, allowed)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// CSP headers (config-driven via csp.ts)
// ---------------------------------------------------------------------------

describe("CSP headers allow Shopify when configured", () => {
  it("includes cdn.shopify.com in script-src when ECOMMERCE_PROVIDER=shopify", async () => {
    const { generateHeadersContent } = await import("../template/scripts/csp.js");
    const headers = generateHeadersContent({ ecommerce: "shopify", turnstile: false });
    expect(headers).toContain("cdn.shopify.com");
  });

  it("includes sdks.shopifycdn.com in script-src when ECOMMERCE_PROVIDER=shopify", async () => {
    const { generateHeadersContent } = await import("../template/scripts/csp.js");
    const headers = generateHeadersContent({ ecommerce: "shopify", turnstile: false });
    expect(headers).toContain("sdks.shopifycdn.com");
  });

  it("does not include Shopify domains in template _headers (minimal CSP)", () => {
    const headers = readFileSync(
      resolve(templateDir, "public/_headers"),
      "utf-8",
    );
    expect(headers).not.toContain("cdn.shopify.com");
  });
});
