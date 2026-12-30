import { expect, test } from "@playwright/test";
import type { FailstageHandle } from "../web/sdk/index.ts";

test("local preview hides text, attributes, styles and form values and respects picture exclusions", async ({
	page,
}) => {
	let sockets = 0;
	page.on("websocket", () => {
		sockets++;
	});
	const preview = async (attrs: string) => {
		await page.route("**/sample", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: `<!doctype html><script src="/sdk.js" data-key="pk_test" data-preview ${attrs}></script><style>.SecretClass:after{content:"SecretCSS"}</style><p id="SecretName" class="SecretClass" style="--label:'SecretStyle'">秘密 Élodie</p><input value="SecretValue">`,
			}),
		);
		await page.goto("/sample");
		return page.evaluate(() =>
			(window as Window & { __failstage?: FailstageHandle }).__failstage!.preview(),
		);
	};
	const data = await preview("");
	expect(data.snapshot?.text).toBeGreaterThan(0);
	expect(data.snapshot?.html).toContain("position:absolute");
	expect(JSON.stringify(data)).not.toMatch(/Secret|秘密|Élodie/);
	expect((await preview("data-metrics-only")).snapshot).toBeNull();
	expect((await preview('data-exclude="/sam*"')).snapshot).toBeNull();
	expect(sockets).toBe(0);
});
