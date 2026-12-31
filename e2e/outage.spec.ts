import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { TOKEN } from "../playwright.config.ts";

const shots = process.env["SHOTS"];

async function shoot(page: Page, name: string) {
	if (shots) {
		await page.screenshot({ path: `${shots}/${name}.png`, animations: "disabled", fullPage: true });
		const size = page.viewportSize()!;
		await page.setViewportSize({ width: 390, height: 800 });
		await page.emulateMedia({ colorScheme: "dark" });
		// Pictures of pages are redrawn at their new size.
		await page.waitForTimeout(500);
		await page.screenshot({
			path: `${shots}/${name}-phone-dark.png`,
			animations: "disabled",
			fullPage: true,
		});
		await page.emulateMedia({ colorScheme: "light" });
		await page.setViewportSize(size);
	}
}

/** Walks through the shop once, as a customer would. */
async function shopAround(page: Page) {
	await page.goto("/demo/");
	await page.getByRole("link", { name: "Field Jacket" }).click();
	await expect(page.getByText("Exactly as described")).toBeVisible();
	await page.waitForTimeout(700);
	await page.getByRole("link", { name: "Add to cart" }).click();
	await page.getByRole("link", { name: "Check out" }).click();
	await expect(page.getByRole("button", { name: "Pay now" })).toBeVisible();
	await page.waitForTimeout(700);
	await page.getByRole("link", { name: "Account" }).click();
	await expect(page.getByText("Hello, Sam Rivera")).toBeVisible();
	await page.waitForTimeout(700);
	await page.getByRole("link", { name: "Home" }).click();
	await expect(page.getByText("Picked for you")).toBeVisible();
	await page.waitForTimeout(700);
}

test("learns usage, then breaks one session from the cockpit", async ({ browser }) => {
	const cockpit = await (await browser.newContext()).newPage();
	await cockpit.goto("/");
	await cockpit.getByLabel("Administrator access token").fill(TOKEN);
	await cockpit.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(cockpit.getByRole("link", { name: "Outages" })).toBeVisible();
	// Other tests add projects at the same time, and any of them could open first.
	const me = (await (await cockpit.request.get("/api/me")).json()) as {
		workspaces: Array<{ projects: Array<{ id: string; key: string }> }>;
	};
	const shop = me.workspaces.flatMap((w) => w.projects).find((p) => p.key === "pk_demo")!;
	await cockpit.goto(`/#/project/${shop.id}/outages`);
	await expect(cockpit.getByText(/Add one line to your page|What should fail\?/)).toBeVisible();

	const chosen = await (await browser.newContext()).newPage();
	const bystander = await (await browser.newContext()).newPage();
	await shopAround(chosen);
	await shopAround(bystander);

	await cockpit.getByRole("link", { name: "Outages" }).click();
	const code = await chosen.evaluate(() =>
		sessionStorage.getItem("failstage:session")!.slice(0, 4).toUpperCase(),
	);
	const choose = async () => {
		await cockpit.getByRole("checkbox", { name: /recommendations/ }).check();
		await cockpit.getByRole("checkbox", { name: /payments/ }).check();
		await cockpit.getByRole("checkbox", { name: /profile/ }).check();
		await cockpit.getByRole("checkbox", { name: new RegExp(code) }).check();
	};
	await choose();
	await expect(cockpit.getByText("What should happen")).toBeVisible();
	// The table drops page columns that don't fit, and brings them back.
	const table = cockpit.locator(".scroll", { has: cockpit.locator(".matrix") });
	const size = cockpit.viewportSize()!;
	for (const [width, columns] of [
		[820, 3],
		[920, 3],
		[1366, 3],
		[1700, 5],
	] as const) {
		await cockpit.setViewportSize({ width, height: 900 });
		await expect
			.poll(() => table.locator("th.route").count(), { message: `columns at ${width}` })
			.toBeGreaterThanOrEqual(columns);
		await expect
			.poll(() => table.evaluate((e) => e.scrollWidth - e.clientWidth), {
				message: `cut off at ${width}`,
			})
			.toBe(0);
	}
	// Both side panels collapse to give the table more room, and stay that way.
	await cockpit.setViewportSize({ width: 1440, height: 900 });
	const width = () => table.evaluate((e) => e.clientWidth);
	const before = await width();
	await cockpit.getByRole("button", { name: "Collapse menu" }).click();
	await cockpit.getByRole("button", { name: "Collapse outage panel" }).click();
	await expect.poll(width).toBeGreaterThan(before + 400);
	await expect(cockpit.getByRole("button", { name: "Start outage" })).toBeHidden();
	await shoot(cockpit, "1-collapsed");
	await cockpit.reload();
	await expect(cockpit.getByRole("link", { name: "Usage" })).toBeVisible();
	await cockpit.getByRole("button", { name: "Expand outage panel" }).click();
	await cockpit.getByRole("button", { name: "Expand menu" }).click();
	await expect.poll(width).toBe(before);
	await choose();
	await cockpit.setViewportSize(size);

	// The dropdown can be used with the keyboard alone.
	const how = cockpit.getByRole("combobox", { name: /How it fails/ });
	await how.press("Enter");
	await shoot(cockpit, "1-dropdown");
	await how.press("ArrowDown");
	await how.press("Enter");
	await expect(how).toHaveText("Returns an error");
	await how.press("u");
	await how.press("Enter");
	await expect(how).toHaveText("Unreachable");
	if (shots) {
		await cockpit.getByRole("button", { name: /^Project/ }).click();
		await shoot(cockpit, "1-projects");
		await cockpit.keyboard.press("Escape");
	}
	await shoot(cockpit, "1-predict");
	await cockpit.getByRole("button", { name: "Start outage" }).click();
	await expect(cockpit.getByRole("button", { name: "Stop outage" })).toBeVisible();

	// Account handles the failure (XMLHttpRequest). Checkout and home don't.
	await chosen.getByRole("link", { name: "Account" }).click();
	await expect(chosen.getByText("We can't load your details")).toBeVisible();
	await chosen.waitForTimeout(3500);
	await chosen.goto("/demo/#/checkout");
	await expect(chosen.getByText("Preparing secure payment")).toBeVisible();
	await chosen.waitForTimeout(3500);
	await chosen.getByRole("link", { name: "Home" }).click();
	await expect(chosen.getByText("Loading…")).toBeVisible();
	await chosen.waitForTimeout(3500);

	// Faults survive a reload, so the earliest requests fail too.
	await chosen.reload();
	await expect(chosen.getByText("Loading…")).toBeVisible();

	// Nobody else is affected.
	await bystander.reload();
	await expect(bystander.getByText("Picked for you")).toBeVisible();

	const results = cockpit.getByRole("region", { name: "Outage in progress" });
	const row = (route: string) =>
		results
			.getByRole("row")
			.filter({ has: cockpit.getByRole("cell", { name: route, exact: true }) });
	await expect(row("/demo/#/")).toContainText("Broken");
	await expect(row("/demo/#/checkout")).toContainText("Broken");
	await expect(row("/demo/#/account")).toContainText("Resilient");
	await expect(results.getByText("Before", { exact: true })).toBeVisible();
	await cockpit.waitForTimeout(800);
	await shoot(cockpit, "2-running");

	// A page that reloads before the server has stopped the outage still gets it.
	const stopped = cockpit.waitForResponse((response) => response.url().endsWith("/stop"));
	await cockpit.getByRole("button", { name: "Stop outage" }).click();
	await stopped;
	await chosen.reload();
	await expect(chosen.getByText("Picked for you")).toBeVisible();

	await cockpit.getByRole("link", { name: "History" }).click();
	await expect(
		cockpit.getByRole("heading", { name: "Finished outages", exact: true }),
	).toBeVisible();
	// The server waits for recovery observations before publishing the verdict.
	await expect(cockpit.getByRole("cell", { name: "Resilient" })).toBeVisible({ timeout: 15_000 });
	await shoot(cockpit, "3-history");
	await cockpit.getByRole("link", { name: "Usage" }).click();
	// The shop redirects from /demo as it starts. That isn't a page visit.
	await expect(cockpit.getByRole("cell", { name: "/demo", exact: true })).toHaveCount(0);
	await shoot(cockpit, "4-usage");
	await cockpit.getByRole("link", { name: "Setup" }).click();
	await shoot(cockpit, "5-setup");
});

for (const state of ["closed", "silent"]) {
	test("an outage ends by itself when the socket is " + state, async ({ page }) => {
		await page.routeWebSocket(/\/connect/, (socket) => {
			if (state === "closed") {
				void socket.close();
			}
		});
		await page.addInitScript(() => {
			if (sessionStorage.getItem("seeded")) {
				return;
			}
			sessionStorage.setItem("seeded", "1");
			const fault = { type: "down", status: 503, latencyMs: 0, probability: 1 };
			const targets = [{ method: "GET", origin: location.origin, path: "/demo-api/profile" }];
			const until = Date.now() + 600_000;
			sessionStorage.setItem(
				"failstage:faults",
				JSON.stringify([{ experimentId: "x", targets, fault, until }]),
			);
		});
		await page.goto("/demo/#/account");
		await expect(page.getByText("We can't load your details")).toBeVisible();
		await page.waitForTimeout(6000);
		await page.reload();
		await expect(page.getByText("Hello, Sam Rivera")).toBeVisible();
	});
}

test("each failure type reaches the app as a real failure would", async ({ page }) => {
	await page.routeWebSocket(/\/connect/, () => {});
	const run = async (type: string, extra: object = {}) => {
		await page.goto("/demo/#/cart");
		await page.evaluate(
			([t, e]) => {
				const fault = { type: t, status: 503, latencyMs: 600, probability: 1, ...e };
				const targets = [{ method: "GET", origin: location.origin, path: "/demo-api/catalog" }];
				const until = Date.now() + 600_000;
				sessionStorage.setItem(
					"failstage:faults",
					JSON.stringify([{ experimentId: "x", targets, fault, until }]),
				);
			},
			[type, extra] as const,
		);
		await page.reload();
		return page.evaluate(async () => {
			const url = "/demo-api/catalog";
			const startedAt = performance.now();
			const viaFetch = await fetch(url, { signal: AbortSignal.timeout(1500) }).then(
				async (r) => `${r.status} ${await r.text()}`,
				(error: unknown) => (error instanceof Error ? error.name : String(error)),
			);
			const fetchMs = performance.now() - startedAt;
			const viaXhr = await new Promise<string>((resolve) => {
				const xhr = new XMLHttpRequest();
				xhr.open("GET", url);
				xhr.timeout = 1500;
				xhr.addEventListener("load", () => resolve(`${xhr.status} ${xhr.responseText}`));
				xhr.addEventListener("error", () => resolve("error"));
				xhr.addEventListener("timeout", () => resolve("timeout"));
				xhr.send();
			});
			return { viaFetch, viaXhr, fetchMs };
		});
	};
	expect(await run("down")).toMatchObject({ viaFetch: "TypeError", viaXhr: "error" });
	const http = '503 {"error":"Simulated outage"}';
	expect(await run("http")).toMatchObject({ viaFetch: http, viaXhr: http });
	const slow = await run("latency");
	expect(slow.viaFetch).toContain("Field Jacket");
	expect(slow.viaXhr).toContain("Field Jacket");
	expect(slow.fetchMs).toBeGreaterThan(600);
	expect(await run("hang")).toMatchObject({ viaFetch: "TimeoutError", viaXhr: "timeout" });
	expect(await run("empty")).toMatchObject({ viaFetch: "200 ", viaXhr: "200 " });
	expect((await run("malformed")).viaXhr).toMatch(/^200 \{"data":\[/);
	const partial = '200 {"products":null}';
	expect(await run("partial")).toMatchObject({ viaFetch: partial, viaXhr: partial });
});

test("one GraphQL operation can fail while others work", async ({ page }) => {
	await page.routeWebSocket(/\/connect/, () => {});
	await page.route("**/graphql", (route) => route.fulfill({ json: { data: "real" } }));
	await page.addInitScript(() => {
		const fault = { type: "graphql", status: 503, latencyMs: 0, probability: 1 };
		const targets = [{ method: "POST", origin: location.origin, path: "/graphql#Cart" }];
		const until = Date.now() + 60_000;
		sessionStorage.setItem(
			"failstage:faults",
			JSON.stringify([{ experimentId: "x", targets, fault, until }]),
		);
	});
	await page.goto("/demo/#/cart");
	const answers = await page.evaluate(async () => {
		const body = (name: string) => JSON.stringify({ query: `query ${name} { total }` });
		const init = (name: string) => ({ method: "POST", body: body(name) });
		const viaXhr = new Promise<string>((resolve) => {
			const xhr = new XMLHttpRequest();
			xhr.open("POST", "/graphql");
			xhr.addEventListener("load", () => resolve(xhr.responseText));
			xhr.send(body("Cart"));
		});
		const text = async (response: Promise<Response>) => (await response).text();
		return Promise.all([
			text(fetch("/graphql", init("Cart"))),
			text(fetch(new Request("/graphql", init("Cart")))),
			viaXhr,
			text(fetch("/graphql", init("Search"))),
			text(fetch(new Request("/graphql", init("Search")))),
		]);
	});
	const failed = '{"data":null,"errors":[{"message":"Simulated outage"}]}';
	const real = '{"data":"real"}';
	expect(answers).toEqual([failed, failed, failed, real, real]);
});
