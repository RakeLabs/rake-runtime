import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const fromRoot = (relativePath: string): string =>
  fileURLToPath(new URL(relativePath, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@rake/connector-sdk": fromRoot("./packages/connector-sdk/src/index.ts"),
      "@rake/core": fromRoot("./packages/core/src/index.ts"),
      "@rake/connector-filesystem": fromRoot("./packages/connector-filesystem/src/index.ts"),
      "@rake/connector-sftp": fromRoot("./packages/connector-sftp/src/index.ts"),
      "@rake/connector-postgres": fromRoot("./packages/connector-postgres/src/index.ts"),
      "@rake/connector-rest": fromRoot("./packages/connector-rest/src/index.ts"),
      "@rake/query": fromRoot("./packages/query/src/index.ts"),
      "@rake/query-duckdb": fromRoot("./packages/query-duckdb/src/index.ts"),
      "@rake/flow": fromRoot("./packages/flow/src/index.ts"),
      "@rake/execution": fromRoot("./packages/execution/src/index.ts"),
      "@rake/cli": fromRoot("./packages/cli/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/integration/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
