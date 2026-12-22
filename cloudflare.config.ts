import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/** This file runs in Node.js, while the types here are for Workers. */
declare const process: { env: Record<string, string | undefined> };

/** Your own domain, such as app.example.com. Without it, workers.dev is used. */
const domain = process.env["FAILSTAGE_DOMAIN"];

export default defineConfig(({ mode }) => ({
	worker: {
		name: "failstage",
		compatibilityDate: "2026-12-17",
		entrypoint,
		...(domain ? { domains: [domain] } : null),
		assets: { runWorkerFirst: ["/api/*", "/connect", "/demo-api/*"] },
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
		env: {
			/** Signs people in to the cockpit. At least 16 characters. */
			ADMIN_TOKEN: bindings.secret(),
			/** The sample shop is available only while developing. */
			DEMO: bindings.text(mode === "development" || mode === "test" ? "on" : "off"),
		},
		exports: {
			ProjectRoom: exports.durableObject({ storage: "sqlite" }),
			Registry: exports.durableObject({ storage: "sqlite" }),
		},
	},
}));
