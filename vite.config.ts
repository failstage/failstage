import workersLint from "@cloudflare/oxlint-config/vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [cloudflare()],
	environments: {
		client: {
			build: { rollupOptions: { input: ["index.html", "demo/index.html"] } },
		},
	},
	fmt: { useTabs: true },
	lint: {
		extends: [workersLint],
		env: workersLint.env,
		ignorePatterns: workersLint.ignorePatterns,
		options: { typeAware: true, typeCheck: true },
		rules: {
			// Data that crosses a JSON boundary is asserted once, where it enters.
			"typescript/no-unsafe-type-assertion": "off",
			"typescript/no-non-null-assertion": "off",
			"unicorn/consistent-function-scoping": "off",
			"@nkzw/no-instanceof": "off",
			"quality/no-unsafe-dictionary-type": "off",
			"quality/no-unknown-returns": "off",
			"quality/no-array-filter-map": "off",
			// Event handlers may be async. They catch their own errors.
			"typescript/no-misused-promises": ["error", { checksVoidReturn: false }],
		},
		overrides: [
			{
				// The SDK and packages wrap built-in methods and call them with an explicit `this`.
				files: ["web/sdk/**", "packages/**"],
				rules: { "typescript/unbound-method": "off", "no-console": "off" },
			},
			{
				// `import * as entrypoint` lets defineConfig infer the Worker's types.
				// cf only reads the entrypoint's path and doesn't load the module.
				files: ["cloudflare.config.ts"],
				rules: { "import/no-namespace": "off" },
			},
			{
				// Workers Logs captures console output from the Worker.
				files: ["src/**"],
				rules: {
					"no-console": ["error", { allow: ["log", "warn", "error"] }],
				},
			},
		],
	},
});
