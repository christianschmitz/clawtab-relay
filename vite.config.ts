import { defineConfig } from "vite";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
export default defineConfig({
  root: "web",
  build: {
    outDir: "../dist/client",
    emptyOutDir: true,
    rollupOptions: {
      input: { main: resolve("web/index.html"), sw: resolve("web/sw.ts") },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === "sw" ? "sw.js" : "assets/[name]-[hash].js",
      },
    },
  },
  plugins: [
    {
      name: "precache-app-shell",
      closeBundle() {
        const files = readdirSync("dist/client", { recursive: true }).filter(
          (file): file is string =>
            typeof file === "string" &&
            /\.(?:js|css|html|png|svg|webmanifest)$/.test(file) &&
            file !== "sw.js",
        );
        const path = "dist/client/sw.js";
        const source = readFileSync(path, "utf8");
        writeFileSync(
          path,
          source
            .replace(
              /(["'`])__APP_ASSETS__\1/,
              files.map((f) => JSON.stringify(f === "index.html" ? "/" : "/" + f)).join(","),
            )
            .replace(
              "tabs-shell-v1",
              "tabs-shell-" +
                createHash("sha256")
                  .update(source + files.join(","))
                  .digest("hex")
                  .slice(0, 12),
            ),
        );
      },
    },
  ],
});
