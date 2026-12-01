/**
 * First-party loader for `PaddleCheckout.astro`.
 *
 * The site's Content-Security-Policy has no `'unsafe-inline'`, so the
 * component cannot pass its props to an inline `<script>`. Instead each
 * button carries them as `data-paddle-*` attributes and this module — bundled
 * by Astro and served from `/_astro/` under `script-src 'self'` — reads them.
 *
 * @module
 */

const PADDLE_JS = "https://cdn.paddle.com/paddle/v2/paddle.js";
const PADDLE_SANDBOX_JS = "https://sandbox-cdn.paddle.com/paddle/v2/paddle.js";

interface PaddleGlobal {
  Environment: { set(env: string): void };
  Initialize(options: { token: string }): void;
  Checkout: { open(options: { items: { priceId: string }[] }): void };
}

type PaddleWindow = Window & { Paddle?: PaddleGlobal };

/**
 * Wire every `[data-paddle-token]` button on the page to a Paddle checkout
 * overlay. Paddle.js is loaded and initialised once, using the first button's
 * token and environment (all buttons on a site share one client token).
 * Safe to call more than once — already-wired buttons are skipped.
 */
export function initPaddleCheckout(doc: Document = document): void {
  const buttons = [
    ...doc.querySelectorAll<HTMLElement>("[data-paddle-token]:not([data-paddle-ready])"),
  ];
  const first = buttons[0];
  if (!first) return;
  for (const btn of buttons) btn.dataset.paddleReady = "";

  const win = doc.defaultView as PaddleWindow;
  const token = first.dataset.paddleToken ?? "";
  const sandbox = first.dataset.paddleSandbox === "true";

  const start = () => {
    const paddle = win.Paddle;
    if (!paddle) return;
    if (sandbox) paddle.Environment.set("sandbox");
    paddle.Initialize({ token });
    for (const btn of buttons) {
      btn.addEventListener("click", () => {
        paddle.Checkout.open({ items: [{ priceId: btn.dataset.paddlePrice ?? "" }] });
      });
    }
  };

  if (win.Paddle) {
    start();
    return;
  }
  const script = doc.createElement("script");
  script.src = sandbox ? PADDLE_SANDBOX_JS : PADDLE_JS;
  script.async = true;
  script.onload = start;
  doc.head.appendChild(script);
}
