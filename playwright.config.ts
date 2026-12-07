import { defineConfig, devices } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const state = mkdtempSync(join(tmpdir(), "tabs-browser-"));
process.on("exit", () => rmSync(state, { recursive: true, force: true }));
export default defineConfig({
  testDir: "./browser",
  workers: 1,
  fullyParallel: false,
  use: {
    baseURL: "http://localhost:8788",
    ...devices["iPhone 13"],
    browserName: "chromium",
    serviceWorkers: "block",
  },
  webServer: {
    command: `pnpm exec wrangler dev --port 8788 --local --persist-to ${state}`,
    url: "http://localhost:8788",
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
  reporter: "list",
});
