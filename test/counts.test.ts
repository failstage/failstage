import { expect, it } from "vite-plus/test";
import { countAction } from "../src/worker/counts.ts";

it("sends only an action on the hosted app and isolates counter failures", async () => {
	const pending: Array<Promise<unknown>> = [];
	const ctx = {
		waitUntil(task: Promise<unknown>) {
			pending.push(task);
		},
	};
	const calls: Array<Array<unknown>> = [];
	const binding = {
		record(...args: Array<unknown>) {
			calls.push(args);
			throw new Error("offline");
		},
	};
	const url = "https://app.failstage.com/api/projects?secret=test";
	countAction(new Request(url), undefined, ctx, "signup");
	countAction(new Request("https://example.org"), binding, ctx, "signup");
	for (const header of ["DNT", "Sec-GPC"]) {
		countAction(new Request(url, { headers: { [header]: "1" } }), binding, ctx, "signup");
	}
	expect(pending).toHaveLength(0);
	countAction(new Request(url), binding, ctx, "project_created");
	await Promise.all(pending);
	expect(calls).toEqual([["project_created"]]);
});
