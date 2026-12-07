import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
const password = readFileSync(".owner-credentials", "utf8")
  .split("Password: ")[1]!
  .trim();
export default defineConfig({
  define: { __TEST_PASSWORD__: JSON.stringify(password) },
  test: { include: ["test/**/*.test.ts"] },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { OPENAI_API_KEY: "" } },
    }),
  ],
});
