import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/** This file runs in Node.js, while the types here are for Workers. */
declare const process: { env: Record<string, string | undefined> };

/** Your own domain, such as app.example.com. Without it, workers.dev is used. */
const domain = process.env["FAILSTAGE_DOMAIN"];

/** Where emails come from, such as hello@example.com. Without it, none are sent. */
const emailFrom = process.env["FAILSTAGE_EMAIL_FROM"];

/** Your own terms and privacy policy, linked where people sign in. Optional. */
const termsUrl = process.env["FAILSTAGE_TERMS_URL"];
const privacyUrl = process.env["FAILSTAGE_PRIVACY_URL"];

/** How many days outage results are kept. Recorded activity is kept for 30. */
const resultDays = process.env["FAILSTAGE_RESULT_DAYS"];

// Only the upstream production deployment gets a private counting binding.
// Local builds, forks and self-hosted copies have no reporting destination.
const hostedCounts =
	process.env["GITHUB_REPOSITORY_ID"] === "1507642339" &&
	process.env["GITHUB_REF"] === "refs/heads/main" &&
	process.env["GITHUB_JOB"] === "deploy";

export default defineConfig(({ mode }) => ({
	worker: {
		name: "failstage",
		compatibilityDate: "2026-12-17",
		entrypoint,
		...(domain ? { domains: [domain] } : null),
		assets: { runWorkerFirst: ["/api/*", "/connect", "/collect", "/assignment", "/demo-api/*"] },
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
		env: {
			...(hostedCounts && mode === "production"
				? {
						APP_FLAGS: bindings.worker({
							worker: "scalable-analytics",
							exportName: "FailstageFlags",
						}),
						APP_COUNTS: bindings.worker({
							worker: "scalable-analytics",
							exportName: "FailstageEvents",
						}),
					}
				: null),
			/** Signs the administrator in. At least 16 characters. */
			ADMIN_TOKEN: bindings.secret(),
			PUBLIC_ORIGIN: bindings.text(domain ? "https://" + domain : ""),
			/** The sample shop is available only while developing. */
			DEMO: bindings.text(mode === "development" || mode === "test" ? "on" : "off"),
			...(emailFrom
				? {
						EMAIL: bindings.sendEmail({ allowedSenderAddresses: [emailFrom] }),
						EMAIL_FROM: bindings.text(emailFrom),
					}
				: null),
			...(resultDays ? { RESULT_DAYS: bindings.text(resultDays) } : null),
			...(termsUrl ? { TERMS_URL: bindings.text(termsUrl) } : null),
			...(privacyUrl ? { PRIVACY_URL: bindings.text(privacyUrl) } : null),
		},
		exports: {
			ProjectRoom: exports.durableObject({ storage: "sqlite" }),
			Registry: exports.durableObject({ storage: "sqlite" }),
		},
	},
}));
