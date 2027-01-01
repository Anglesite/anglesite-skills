import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  // `npm run build` writes the finished site to dist/. It is published as it
  // is: nothing in this build changes a file that the security scan read.
  publicDir: "../../dist",
  plugins: [cloudflare()],
});
