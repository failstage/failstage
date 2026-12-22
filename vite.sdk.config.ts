import { defineConfig } from "vite-plus";

/** Builds the script that customers add to their pages: public/sdk.js. */
export default defineConfig({
	publicDir: false,
	build: {
		outDir: "public",
		emptyOutDir: false,
		target: "es2022",
		lib: {
			entry: "web/sdk/index.ts",
			formats: ["iife"],
			name: "Failstage",
			fileName: () => "sdk.js",
		},
	},
});
