import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { TOKEN } from "../playwright.config.ts";
import type { Experiment, Overview, Project } from "../src/shared/protocol.ts";

const shots = process.env["SHOTS"];
const shoot = async (page: Page, name: string) => {
	if (shots) {
		await page.screenshot({ path: `${shots}/${name}.png`, animations: "disabled", fullPage: true });
	}
};

/** A cockpit that is signed in, with a project of its own. */
async function setUp(browser: Browser, server: string, name: string) {
	const cockpit = await (await browser.newContext()).newPage();
	const headers = { origin: server };
	await cockpit.request.post("/api/auth/admin", { headers, data: { token: TOKEN } });
	const created = await cockpit.request.post("/api/workspaces/main/projects", {
		headers,
		data: { name, origins: [server] },
	});
	const project = (await created.json()) as Project;
	const api = `/api/projects/${project.id}`;
	const overview = async () =>
		(await (await cockpit.request.get(`${api}/overview`)).json()) as Overview;
	return { cockpit, project, api, headers, overview };
}

test("an outage changes from stage to stage", async ({ page }) => {
	await page.routeWebSocket(/\/connect/, () => {});
	await page.goto("/demo/#/cart");
	await page.evaluate(() => {
		const targets = [{ method: "GET", origin: location.origin, path: "/demo-api/profile" }];
		const fault = { status: 503, latencyMs: 0, probability: 1 };
		const now = Date.now();
		const common = { experimentId: "x", targets, until: now + 4500 };
		sessionStorage.setItem(
			"failstage:faults",
			JSON.stringify([
				{ ...common, fault: { ...fault, type: "hang" }, from: 0, since: now, until: now + 2000 },
				{ ...common, fault: { ...fault, type: "http" }, from: 2, since: now + 2000 },
			]),
		);
	});
	await page.reload();
	const seen = await page.evaluate(async () => {
		const get = () =>
			fetch("/demo-api/profile").then(
				(response) => String(response.status),
				() => "failed",
			);
		const startedAt = performance.now();
		// Hangs until its stage is over, and not until the whole outage is.
		const first = await get();
		const waited = performance.now() - startedAt;
		const second = await get();
		await new Promise((resolve) => {
			setTimeout(resolve, 3000);
		});
		return { first, waited, second, third: await get() };
	});
	expect(seen).toMatchObject({ first: "failed", second: "503", third: "200" });
	expect(seen.waited).toBeLessThan(2500);
});

test("the resilience page shows gaps, fills them, and watches journeys", async ({
	browser,
	baseURL,
}) => {
	const server = baseURL!;
	const { cockpit, project, api, overview } = await setUp(browser, server, "Resilience");
	const shop = await (await browser.newContext()).newPage();
	await shop.route("**/sdk.js", async (route) => {
		const response = await route.fetch();
		const body = `document.currentScript.dataset.key = "${project.key}";\n${await response.text()}`;
		await route.fulfill({ response, body });
	});
	await shop.goto("/demo/#/account");
	await expect(shop.getByText("Hello, Sam Rivera")).toBeVisible();
	await shop.waitForTimeout(700);
	await shop.getByRole("link", { name: "Cart" }).click();
	await shop.waitForTimeout(700);
	await shop.getByRole("link", { name: "Check out" }).click();
	await expect(shop.getByRole("button", { name: "Pay now" })).toBeVisible();
	// A second service, so that the two can be grouped.
	await shop.evaluate(() => fetch("https://fraud.test/score").catch(() => null));
	await expect.poll(async () => (await overview()).resilience.length).toBe(2);

	await cockpit.goto(`/#/project/${project.id}/resilience`);
	const journeys = cockpit.getByRole("region", { name: "Critical journeys" });
	await journeys.getByLabel("Journey name").fill("Buy");
	await journeys.getByLabel(/Its pages in order/).fill("/demo/#/cart\n/demo/#/checkout");
	await journeys.getByRole("button", { name: "Add journey" }).click();
	await expect(journeys.getByText(/Nothing is known to stop it/)).toBeVisible();

	const groups = cockpit.getByRole("region", { name: "Shared failures" });
	await groups.getByLabel("What they share").fill("One region");
	await groups.getByRole("checkbox", { name: server }).check();
	await groups.getByRole("checkbox", { name: "fraud.test" }).check();
	await groups.getByRole("button", { name: "Add group" }).click();
	await expect(groups.getByRole("cell", { name: "One region", exact: true })).toBeVisible();
	await shoot(cockpit, "20-resilience-empty");

	// The drawing says what a failure reaches, and its lines meet their boxes.
	await cockpit.getByRole("link", { name: "Wiring" }).click();
	const wiring = cockpit.getByRole("region", { name: "Wiring" });
	const service = wiring.getByRole("button", { name: server });
	await service.click();
	await expect(wiring.getByText(/fails, up to \d+ of 100 page visits could break/)).toBeVisible();
	await expect(wiring.getByText(/It touches the critical journey Buy/)).toBeVisible();
	const box = (await service.boundingBox())!;
	const start = await wiring
		.locator('path[data-on="true"]')
		.first()
		.evaluate((path: SVGPathElement) => {
			const { x, y } = path.getPointAtLength(0).matrixTransform(path.getScreenCTM()!);
			return { x, y };
		});
	expect(Math.abs(start.y - (box.y + box.height / 2))).toBeLessThan(2);
	expect(Math.abs(start.x - (box.x + box.width))).toBeLessThan(2);
	await shoot(cockpit, "24-wiring");
	await wiring.getByRole("button", { name: "/demo/#/checkout" }).click();
	await expect(wiring.getByText(/checkout needs/)).toBeVisible();
	await service.click();
	await wiring.getByRole("button", { name: "Prepare this outage" }).click();
	await expect(
		cockpit
			.getByRole("region", { name: "Start an outage" })
			.getByText("/demo-api/payments/session"),
	).toBeVisible();
	await cockpit.goto(`/#/project/${project.id}/resilience`);

	// A gap in the map opens the Outages page with the outage filled in.
	await cockpit.getByRole("button", { name: `Test ${server}: unreachable` }).click();
	const launch = cockpit.getByRole("region", { name: "Start an outage" });
	await expect(launch.getByText("/demo-api/payments/session")).toBeVisible();
	await launch.getByRole("button", { name: /Unfold like a real incident/ }).click();
	await expect(launch.getByText("Stages, 40 s each")).toBeVisible();
	await shoot(cockpit, "21-stages");
	await launch.getByRole("button", { name: "Remove stage 1" }).click();
	await launch.getByRole("button", { name: "Remove stage 1" }).click();
	await cockpit.getByRole("combobox", { name: /Requests affected/ }).press("Enter");
	await cockpit.getByRole("option", { name: "All of them" }).click();
	await launch.locator(".sessions").getByRole("checkbox").check();
	await launch.getByRole("button", { name: /^Start outage/ }).click();
	await expect(cockpit.getByRole("button", { name: "Stop outage" })).toBeVisible();
	await shop.reload();
	await expect(shop.getByText("Preparing secure payment")).toBeVisible();
	await shop.waitForTimeout(3300);
	await shop.goto("/demo/#/account");
	await expect(shop.getByText("We can't load your details")).toBeVisible();
	await shop.waitForTimeout(3300);
	await cockpit.getByRole("button", { name: "Stop outage" }).click();
	const latest = async () =>
		((await (await cockpit.request.get(`${api}/experiments`)).json()) as Array<Experiment>)[0];
	await expect.poll(async () => (await latest()).status, { timeout: 15_000 }).toBe("done");

	await cockpit.getByRole("link", { name: "Resilience" }).click();
	const map = cockpit.getByRole("region", { name: "Resilience map" });
	await expect(map.getByRole("link", { name: "Broken" })).toBeVisible();
	await expect(journeys.getByText(/1 of 2 services can stop it/)).toBeVisible();
	await expect(journeys.getByRole("cell", { name: /Unreachable, at .*checkout/ })).toBeVisible();
	await shoot(cockpit, "22-resilience");
	await cockpit.setViewportSize({ width: 390, height: 800 });
	await cockpit.emulateMedia({ colorScheme: "dark" });
	expect(
		await cockpit.evaluate(() => document.documentElement.scrollWidth - innerWidth),
		"the page itself doesn't scroll sideways",
	).toBe(0);
	await shoot(cockpit, "23-resilience-phone-dark");
	await map.getByRole("link", { name: "Broken" }).click();
	await expect(cockpit.getByRole("heading", { name: "Finished outages" })).toBeVisible();
});

test("a sweep tries what nobody has tested yet", async ({ browser, baseURL }) => {
	const server = baseURL!;
	const { cockpit, project, api, headers, overview } = await setUp(browser, server, "Sweep");
	const { token } = (await (
		await cockpit.request.post(`${api}/tokens`, { headers, data: { name: "e2e" } })
	).json()) as { token: string };
	const folder = "test-results/sweep";
	mkdirSync(folder, { recursive: true });
	const command = ["node_modules/.bin/playwright", "test", "--config"];
	writeFileSync(
		`${folder}/failstage.json`,
		JSON.stringify({ server, command: [...command, "e2e/ci/playwright.config.ts"] }),
	);
	const inherited = Object.entries(process.env).filter(
		([name]) => !/^(?:TEST_|PLAYWRIGHT_|PW|GITHUB_|FORCE_COLOR)/.test(name),
	);
	const env = {
		...Object.fromEntries(inherited),
		FAILSTAGE_TOKEN: token,
		SHOP_URL: server,
		SHOP_KEY: project.key,
	};
	const sweep = (...more: Array<string>) =>
		new Promise<{ code: number; output: string }>((resolve) => {
			const args = ["packages/playwright/dist/cli.js", "sweep", ...more];
			args.push("--config", `${folder}/failstage.json`);
			const child = execFile("node", args, { env }, (_, stdout, stderr) =>
				resolve({ code: child.exitCode ?? -1, output: stdout + stderr }),
			);
		});
	const first = await sweep("--fault", "down");
	expect(first.output).toContain("## Outage sweep");
	expect(first.output).toContain("`/demo/#/` broken");
	expect(first.code, "finding problems is not a failure").toBe(0);
	const { resilience } = await overview();
	expect(resilience[0].cells.down).toMatchObject({ severity: "broken", untested: [] });

	const second = await sweep("--fault", "down", "--no-baseline");
	expect(second.output).toContain("nothing left to try");
	expect((await sweep("--fault", "explode")).code).toBe(2);
});
