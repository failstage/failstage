import { expect, test } from "../../packages/playwright/dist/index.js";

test.beforeEach(async ({ context }) => {
	// The demo shop, but in the project that this run made for itself.
	await context.route("**/sdk.js", async (route) => {
		const response = await route.fetch();
		const key = JSON.stringify(process.env["SHOP_KEY"]);
		const body = `document.currentScript.dataset.key = ${key};\n${await response.text()}`;
		await route.fulfill({ response, body });
	});
});

test("home", async ({ page }) => {
	await page.goto("/demo/#/");
	await expect(page.getByText(/Picked for you|Loading…/).first()).toBeVisible();
	if (!process.env["FAILSTAGE_RUN"]?.includes("experimentId")) {
		await expect(page.getByText("Picked for you")).toBeVisible();
	}
});

test("account", async ({ page }) => {
	await page.goto("/demo/#/account");
	await expect(page.getByRole("heading", { name: /Hello|Your account/ })).toBeVisible();
});
