import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			miniflare: { bindings: { ADMIN_TOKEN: "test-token-0123456789" } },
		}),
	],
	test: { include: ["test/**/*.test.ts"] },
});
