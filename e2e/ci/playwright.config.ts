import { defineConfig } from "@playwright/test";

/** A customer's own tests, which e2e/packages.spec.ts runs through the CLI. */
export default defineConfig({
	testDir: ".",
	testMatch: "shop.ts",
	outputDir: "../../test-results/ci",
	reporter: "line",
	timeout: 15_000,
	fullyParallel: true,
	workers: 2,
	use: { baseURL: process.env["SHOP_URL"] ?? "" },
});
