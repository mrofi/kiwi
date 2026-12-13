import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const worker = (bindings: Record<string, string>) =>
  cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings } });

export default defineConfig({
  test: {
    projects: [
      // Opt-in: the same API and storage tests against a real S3-compatible
      // server. `pnpm test:s3` starts MinIO and sets KIWI_S3_ENDPOINT.
      ...(process.env.KIWI_S3_ENDPOINT
        ? [
            {
              plugins: [
                worker({
                  MAX_VERSIONS: "3",
                  STORAGE_BACKEND: "s3",
                  S3_ENDPOINT: process.env.KIWI_S3_ENDPOINT,
                  S3_BUCKET: process.env.KIWI_S3_BUCKET ?? "kiwi-test",
                  S3_REGION: "us-east-1",
                  S3_ACCESS_KEY_ID: process.env.KIWI_S3_ACCESS_KEY_ID ?? "minioadmin",
                  S3_SECRET_ACCESS_KEY: process.env.KIWI_S3_SECRET_ACCESS_KEY ?? "minioadmin",
                }),
              ],
              test: { name: "s3", include: ["test/api.test.ts", "test/storage.test.ts"] },
            },
          ]
        : []),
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
