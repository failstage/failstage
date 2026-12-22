import { defineConfig } from "cf/config";

/** The public page at failstage.com. Self-hosters don't need it. */
export default defineConfig({
	worker: {
		name: "failstage-site",
		compatibilityDate: "2026-12-17",
		domains: ["failstage.com"],
		assets: { notFoundHandling: "404-page" },
	},
});
