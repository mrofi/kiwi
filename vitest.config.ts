import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const worker = (bindings: Record<string, unknown>, r2Buckets: string[] = []) =>
  cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings, r2Buckets } });

// A second region for routing tests: BUCKET_ID stands in for AWS Jakarta.
const regions = {
  STORAGE_PROFILES: {
    default: { backend: "r2", binding: "BUCKET" },
    id: { backend: "r2", binding: "BUCKET_ID", locationHint: "apac-se" },
  },
  STORAGE_ROUTES: [
    { keyPrefix: "id:", profile: "id" },
    { country: ["ID"], profile: "id" },
  ],
};

// Storage totals sent at once, so a test can read them back.
const sharedOn = { SHARED_TABLES: "on", SHARED_SETTLE_MS: "0" };

export default defineConfig({
  test: {
    projects: [
      // Opt-in: the same API and storage tests against a real S3-compatible
      // server. `pnpm test:s3` starts one (Versity Gateway) and sets KIWI_S3_*.
      ...(process.env.KIWI_S3_ENDPOINT
        ? [
            {
              plugins: [
                worker({
                  MAX_VERSIONS: "3",
                  ALLOW_ANONYMOUS: "true",
                  STORAGE_BACKEND: "s3",
                  S3_ENDPOINT: process.env.KIWI_S3_ENDPOINT,
                  S3_BUCKET: process.env.KIWI_S3_BUCKET ?? "kiwi-test",
                  S3_REGION: "us-east-1",
                  S3_ACCESS_KEY_ID: process.env.KIWI_S3_ACCESS_KEY_ID ?? "kiwitest",
                  S3_SECRET_ACCESS_KEY: process.env.KIWI_S3_SECRET_ACCESS_KEY ?? "kiwitestsecret",
                }),
              ],
              test: { name: "s3", include: ["test/api.test.ts", "test/storage.test.ts", "test/streaming.test.ts", "test/apikeys.test.ts"] },
            },
            {
              // The production shape: default on R2, "id" on an S3 service
              // (AWS Jakarta in real life), with profile-scoped secrets.
              plugins: [
                worker(
                  {
                    MAX_VERSIONS: "3",
                    ALLOW_ANONYMOUS: "true",
                    STORAGE_PROFILES: {
                      default: { backend: "r2", binding: "BUCKET" },
                      id: {
                        backend: "s3",
                        endpoint: process.env.KIWI_S3_ENDPOINT,
                        bucket: process.env.KIWI_S3_BUCKET ?? "kiwi-test",
                        region: "us-east-1",
                        locationHint: "apac-se",
                      },
                    },
                    STORAGE_ROUTES: regions.STORAGE_ROUTES,
                    S3_ID_ACCESS_KEY_ID: process.env.KIWI_S3_ACCESS_KEY_ID ?? "kiwitest",
                    S3_ID_SECRET_ACCESS_KEY: process.env.KIWI_S3_SECRET_ACCESS_KEY ?? "kiwitestsecret",
                  },
                  ["BUCKET"],
                ),
              ],
              test: { name: "s3-regions", include: ["test/regions.test.ts"] },
            },
            {
              // Envelope encryption and rekey, against the S3 server.
              plugins: [
                worker({
                  AUTH_TOKEN: "test-token",
                  ADMIN_TOKEN: "admin-token",
                  ENCRYPTION_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
                  STORAGE_BACKEND: "s3",
                  S3_ENDPOINT: process.env.KIWI_S3_ENDPOINT,
                  S3_BUCKET: process.env.KIWI_S3_BUCKET ?? "kiwi-test",
                  S3_REGION: "us-east-1",
                  S3_ACCESS_KEY_ID: process.env.KIWI_S3_ACCESS_KEY_ID ?? "kiwitest",
                  S3_SECRET_ACCESS_KEY: process.env.KIWI_S3_SECRET_ACCESS_KEY ?? "kiwitestsecret",
                }),
              ],
              test: { name: "s3-secure", include: ["test/secure/envelope.test.ts"] },
            },
          ]
        : []),
      {
        plugins: [worker({ MAX_VERSIONS: "3", ALLOW_ANONYMOUS: "true", ...regions }, ["BUCKET", "BUCKET_ID"])],
        test: { name: "default", include: ["test/*.test.ts"] },
      },
      // The same tests with every key's index in shared tables (SHARED_TABLES).
      {
        plugins: [worker({ MAX_VERSIONS: "3", ALLOW_ANONYMOUS: "true", ...sharedOn, ...regions }, ["BUCKET", "BUCKET_ID"])],
        test: { name: "shared", include: ["test/*.test.ts"], exclude: ["test/schema.test.ts"] },
      },
      {
        plugins: [worker({ MAX_VERSIONS: "3", ADMIN_TOKEN: "admin", VERSION_OVERHEAD_BYTES: "100", ...sharedOn })],
        test: { name: "shared-overhead", include: ["test/overhead/*.test.ts"] },
      },
      {
        plugins: [
          worker({
            AUTH_TOKEN: "test-token",
            ADMIN_TOKEN: "admin-token",
            ENCRYPTION_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
            LOCATION_HINT: "apac",
            ...sharedOn,
          }),
        ],
        test: { name: "shared-secure", include: ["test/secure/*.test.ts"] },
      },
      {
        // Shared tables themselves, and moving keys in and out of them.
        plugins: [worker({ MAX_VERSIONS: "3", ADMIN_TOKEN: "admin", SHARED_TABLES: "on" })],
        test: { name: "shared-tables", include: ["test/shared/*.test.ts"] },
      },
      {
        // Storage counted with a fixed cost per version.
        plugins: [worker({ MAX_VERSIONS: "3", ADMIN_TOKEN: "admin", VERSION_OVERHEAD_BYTES: "100" })],
        test: { name: "overhead", include: ["test/overhead/*.test.ts"] },
      },
      {
        // Same worker with both secrets set.
        plugins: [
          worker({
            AUTH_TOKEN: "test-token",
            ADMIN_TOKEN: "admin-token",
            ENCRYPTION_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
            LOCATION_HINT: "apac",
          }),
        ],
        test: { name: "secure", include: ["test/secure/*.test.ts"] },
      },
      {
        // The zero-day drill of docs/zero-day.md, alone in its own store.
        plugins: [
          worker({
            MAX_VERSIONS: "3",
            AUTH_TOKEN: "drill-token",
            ADMIN_TOKEN: "drill-admin",
            ENCRYPTION_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
          }),
        ],
        test: { name: "drill", include: ["test/drill/*.test.ts"] },
      },
    ],
  },
});
