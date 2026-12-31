import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { safePicture } from "../src/shared/report.ts";
import { TOKEN } from "../playwright.config.ts";
import type { Experiment, Project } from "../src/shared/protocol.ts";

const shots = process.env["SHOTS"];
const shoot = async (page: Page, name: string) => {
	if (shots) {
		await page.screenshot({ path: `${shots}/${name}.png`, animations: "disabled", fullPage: true });
	}
};

test("checks, suggestions, combined failures, recovery and issues", async ({
	browser,
	baseURL,
}) => {
	const server = baseURL!;
	const cockpit = await (await browser.newContext()).newPage();
	const headers = { origin: server };
	await cockpit.request.post("/api/auth/admin", { headers, data: { token: TOKEN } });
	const created = await cockpit.request.post("/api/workspaces/main/projects", {
		headers,
		data: { name: "Cockpit", origins: [server] },
	});
	const project = (await created.json()) as Project;
	const open = (page: string) => cockpit.goto(`/#/project/${project.id}/${page}`);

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
	await shop.getByRole("link", { name: "Check out" }).click();
	await expect(shop.getByRole("button", { name: "Pay now" })).toBeVisible();
	await shop.waitForTimeout(1200);

	// A check that only the team could know about.
	await open("checks");
	await cockpit.getByLabel("Page", { exact: true }).fill("/demo/#/checkout");
	await cockpit.getByRole("combobox", { name: /During an outage/ }).press("Enter");
	await cockpit.getByRole("option", { name: /Lets people use this element/ }).click();
	await cockpit.getByLabel("CSS selector").fill("#pay");
	await cockpit.getByRole("button", { name: "Add check" }).click();
	await expect(cockpit.getByRole("cell", { name: "#pay", exact: true })).toBeVisible();
	await shoot(cockpit, "10-checks");

	await open("setup");
	await cockpit.getByPlaceholder("GitHub Actions").fill("GitHub Actions");
	await cockpit.getByRole("button", { name: "Create token" }).click();
	await expect(cockpit.getByText(/^fs_[0-9a-f]{64}$/)).toBeVisible();
	await cockpit
		.getByLabel(/Path and page views/)
		.fill("Page,Views\n/demo/#/checkout, 900\n/demo/#/cart, 50\n/blog, 50");
	await cockpit.getByRole("button", { name: "Import", exact: true }).click();
	await expect(cockpit.getByText("Imported 3 pages. Skipped 1 line ")).toBeVisible();
	await expect(cockpit.getByText(/5% of that traffic is on pages/)).toBeVisible();
	await cockpit.getByLabel("Repository, on GitHub or GitLab").fill("https://github.com/acme/shop");
	await cockpit.getByRole("button", { name: "Save", exact: true }).click();
	await expect(cockpit.getByText("Saved.")).toBeVisible();
	await shoot(cockpit, "11-setup");

	// Checkout carries most of the imported traffic, so its endpoint comes first.
	await open("outages");
	const suggestions = cockpit.getByRole("region", { name: "Suggestions" });
	await expect(suggestions.locator(".suggestion").first()).toContainText("/payments/session");
	await shoot(cockpit, "12-suggestions");
	await suggestions.getByRole("button", { name: "Choose" }).first().click();
	await cockpit.getByRole("button", { name: "Add something that fails differently" }).click();
	await cockpit.getByRole("checkbox", { name: /profile/ }).check();
	await cockpit.getByRole("combobox", { name: /How it fails/ }).press("Enter");
	await cockpit.getByRole("option", { name: /Responds slowly/ }).click();
	await cockpit.locator(".sessions").getByRole("checkbox").check();
	await shoot(cockpit, "13-combined");
	await cockpit.getByRole("button", { name: /^Start outage/ }).click();
	await expect(cockpit.getByRole("button", { name: "Stop outage" })).toBeVisible();
	await shop.reload();
	await expect(shop.getByText("Preparing secure payment")).toBeVisible();
	await shop.waitForTimeout(3300);
	await cockpit.getByRole("button", { name: "Stop outage" }).click();

	const latest = async () => {
		const response = await cockpit.request.get(`/api/projects/${project.id}/experiments`);
		return ((await response.json()) as Array<Experiment>)[0];
	};
	await expect.poll(async () => (await latest())?.status, { timeout: 15_000 }).toBe("done");
	const experiment = await latest();
	expect(experiment.failures.map((f) => f.fault.type)).toEqual(["down", "latency"]);
	expect(experiment.result!.routes.find((r) => r.route === "/demo/#/checkout")).toMatchObject({
		severity: "broken",
		// The shop never tries again, so an open page stays broken.
		recovered: false,
		checks: expect.arrayContaining([{ label: "#pay can be used", ok: false }]),
	});

	await open(`history/${experiment.id}`);
	await expect(cockpit.getByText("Check failed: #pay can be used", { exact: true })).toBeVisible();
	const issue = cockpit.getByRole("link", { name: "Create issue" }).first();
	expect(await issue.getAttribute("href")).toContain("https://github.com/acme/shop/issues/new?");
	await shoot(cockpit, "14-history");
	await cockpit.getByRole("button", { name: "Save plan" }).click();
	await expect(cockpit.getByRole("heading", { name: "Saved plans" })).toBeVisible();
	await expect(cockpit.getByRole("button", { name: "Copy failstage.json" })).toBeVisible();
	await open("history/expired");
	await expect(cockpit.getByText("This outage has expired or does not exist.")).toBeVisible();
	await expect(cockpit.getByText("Check failed: #pay can be used", { exact: true })).toHaveCount(0);

	await open("services");
	const owner = cockpit.getByLabel(`Owner of ${server}`);
	await owner.fill("Payments team");
	await owner.press("Enter");
	await expect(cockpit.getByRole("img", { name: /Observed blast radius/ })).toBeVisible();
	await shoot(cockpit, "15-services");
	await cockpit.reload();
	await expect(owner).toHaveValue("Payments team");
});

test("the cockpit is protected against framing and hostile pictures", async ({ page, request }) => {
	const response = await request.get("/");
	const headers = response.headers();
	expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
	expect(headers["x-content-type-options"]).toBe("nosniff");
	const reached: Array<string> = [];
	await page.route("https://evil.test/**", (route) => {
		reached.push(route.request().url());
		return route.fulfill({ body: "x" });
	});
	await page.goto("/");
	// Frames made from text are allowed. Whatever they try to load is not.
	await page.evaluate((html) => {
		const frame = document.createElement("iframe");
		frame.setAttribute("sandbox", "");
		frame.srcdoc = html;
		document.body.append(frame);
	}, safePicture(`<style>body{background:url(https://evil.test/css)}</style><img src="https://evil.test/img"><meta http-equiv="refresh" content="0;url=https://evil.test/go"><p>Picture</p>`));
	await expect(page.frameLocator("iframe").getByText("Picture")).toBeVisible();
	await page.waitForTimeout(500);
	expect(reached).toEqual([]);
});
