import { defineConfig } from "vite-plus";

/** Builds the npm packages, one per run: PACKAGE=node or PACKAGE=playwright. */
const name = process.env["PACKAGE"] ?? "node";
const entries: Record<string, Array<string>> = {
	node: ["index", "edge"],
	playwright: ["index", "cli"],
};

export default defineConfig({
	publicDir: false,
	build: {
		outDir: `packages/${name}/dist`,
		emptyOutDir: true,
		target: "node22",
		minify: false,
		ssr: true,
		rollupOptions: {
			input: Object.fromEntries(
				(entries[name] ?? []).map((entry) => [entry, `packages/${name}/${entry}.ts`]),
			),
			external: [/^node:/, "@playwright/test"],
			output: { entryFileNames: "[name].js", format: "es" },
		},
	},
});
