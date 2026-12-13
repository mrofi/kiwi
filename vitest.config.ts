import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const worker = (bindings: Record<string, string>) =>
  cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings } });

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [worker({ MAX_VERSIONS: "3" })],
        test: { name: "default", include: ["test/*.test.ts"] },
      },
      {
        // Same worker with both secrets set.
        plugins: [
          worker({
            AUTH_TOKEN: "test-token",
            ENCRYPTION_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
            LOCATION_HINT: "apac",
          }),
        ],
        test: { name: "secure", include: ["test/secure/*.test.ts"] },
      },
    ],
  },
});
