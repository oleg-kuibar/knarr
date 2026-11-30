import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    testTimeout: 15000,
    hookTimeout: 30000,
    exclude: [...configDefaults.exclude, ".claude/**"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.bench.ts", "src/__tests__/helpers/**"],
      thresholds: {
        lines: 70,
      },
    },
    benchmark: {
      include: ["**/*.bench.ts"],
    },
  },
});
