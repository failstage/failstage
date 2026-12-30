// SPDX-License-Identifier: MIT
import { test as base } from "@playwright/test";
import type { BrowserContext } from "@playwright/test";
import type { FailstageHandle } from "../../web/sdk/index.ts";
import { encodeSession, SERVER_COOKIE } from "../../web/sdk/server-cookie.ts";
import type { HeldFault } from "../../web/sdk/server-cookie.ts";

export { expect } from "@playwright/test";

/** Set by `failstage run`. Without it, tests run as usual. */
export const RUN_VARIABLE = "FAILSTAGE_RUN";

export interface Run {
	label: string;
	origins?: Array<string>;
	faults: Array<HeldFault>;
	/** Records how pages look without an outage. */
	baseline: boolean;
}

/** Returns a function that waits until the results of open pages were sent. */
export async function joinOutage(
	context: BrowserContext,
	baseURL?: string,
): Promise<() => Promise<void>> {
	const variable = process.env[RUN_VARIABLE];
	if (!variable) {
		return async () => {};
	}
	const run = JSON.parse(variable) as Run;
	const sessionId = crypto.randomUUID();
	if (baseURL && (!run.origins || run.origins.includes(new URL(baseURL).origin))) {
		// The first page is rendered before the script can set this cookie.
		const value = encodeSession({
			s: sessionId,
			experimentId: run.faults[0]?.experimentId,
			label: run.label,
		});
		await context.addCookies([{ name: SERVER_COOKIE, value, url: baseURL, sameSite: "Lax" }]);
	}
	// Faults are in place before the page's first request, not once it has connected.
	await context.addInitScript(
		({ label, faults, baseline, id, origins }) => {
			if (window !== window.top || !origins.includes(location.origin)) {
				return;
			}
			try {
				if (sessionStorage.getItem("failstage:label")) {
					return;
				}
				sessionStorage.setItem("failstage:label", label);
				sessionStorage.setItem("failstage:session", id);
				if (baseline) {
					sessionStorage.setItem("failstage:baseline", "1");
				}
				if (faults.length > 0) {
					sessionStorage.setItem("failstage:faults", JSON.stringify(faults));
				}
			} catch {
				// Pages such as about:blank have no storage.
			}
		},
		{ ...run, id: sessionId, origins: run.origins ?? (baseURL ? [new URL(baseURL).origin] : []) },
	);
	return async () => {
		await Promise.all(
			context.pages().map((page) =>
				page
					.evaluate(async () => {
						const { __failstage: handle } = window as Window & { __failstage?: FailstageHandle };
						await handle?.flush();
					})
					// A page that closed or crashed has nothing more to send.
					.catch(() => null),
			),
		);
	};
}

export const test = base.extend({
	context: async ({ context, baseURL }, provide) => {
		const finish = await joinOutage(context, baseURL);
		await provide(context);
		await finish();
	},
});
