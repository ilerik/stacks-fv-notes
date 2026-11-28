import { defineConfig } from "vite";
import { vitestSetupFilePath, getClarinetVitestsArgv } from "@stacks/clarinet-sdk/vitest";
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: "clarinet",
    pool: "forks",
    singleFork: true,
    setupFiles: [vitestSetupFilePath],
    environmentOptions: { clarinet: { ...getClarinetVitestsArgv() } },
    hookTimeout: 600000,
    testTimeout: 600000,
  },
});
