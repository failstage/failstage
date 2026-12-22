import { expect, test } from "@playwright/test";
import { TOKEN } from "../playwright.config.ts";

const shots = process.env["SHOTS"];

test("an invited customer gets a workspace of their own", async ({ browser }) => {
	const email = `sam-${Date.now()}@example.com`;
	const admin = await (await browser.newContext()).newPage();
	await admin.goto("/");
	if (shots) {
		await admin.getByLabel("Administrator access token").waitFor();
		await admin.screenshot({ path: `${shots}/0-sign-in.png` });
	}
	await admin.getByLabel("Administrator access token").fill(TOKEN);
	await admin.getByRole("button", { name: "Sign in", exact: true }).click();
	await admin.getByRole("button", { name: "Admin" }).click();
	await admin.getByLabel("Email address to invite").fill(email);
	await admin.getByRole("button", { name: "Send invitation" }).click();
	const link = await admin.locator("pre code").innerText();

	const customer = await (await browser.newContext()).newPage();
	await customer.goto(link);
	await expect(customer.getByText(email)).toBeVisible();
	expect(customer.url()).not.toContain("invite");
	if (shots) {
		await customer.screenshot({ path: `${shots}/6-accept.png` });
	}
	await customer.getByLabel("Workspace name").fill("Sam's shop");
	await customer.getByRole("button", { name: "Accept invitation" }).click();

	// The first thing to do is adding a site.
	await expect(customer.getByRole("heading", { name: "New project" })).toBeVisible();
	await expect(customer.getByRole("button", { name: "Admin" })).toHaveCount(0);
	await customer.getByLabel("Name", { exact: true }).fill("Staging");
	await customer.getByLabel(/Allowed origins/).fill("https://staging.example.com");
	await customer.getByRole("button", { name: "Create project" }).click();
	await expect(customer.getByText("Add one line to your page")).toBeVisible();
	await expect(customer.getByRole("button", { name: "Setup" })).toHaveAttribute(
		"aria-current",
		"page",
	);
	await expect(customer.getByLabel("Project").getByRole("option")).toHaveText([
		"Staging",
		"New project…",
	]);
	await customer.getByRole("button", { name: "Team" }).click();
	await expect(customer.getByText("People in Sam's shop")).toBeVisible();
	await expect(customer.getByRole("row").filter({ hasText: email })).toContainText("Owner");
	if (shots) {
		await customer.screenshot({ path: `${shots}/7-team.png` });
	}

	await admin.reload();
	await admin.getByRole("button", { name: "Admin" }).click();
	const row = admin.getByRole("row").filter({ hasText: email });
	await row.getByRole("button", { name: "Manage" }).click();
	if (shots) {
		await admin.screenshot({ path: `${shots}/8-admin.png`, fullPage: true });
	}
	await admin.getByRole("button", { name: `Create sign-in link for ${email}` }).click();
	const signIn = await admin.locator("pre code").innerText();
	await customer.getByRole("button", { name: "Sign out" }).click();
	await expect(customer.getByLabel("Administrator access token")).toBeVisible();
	await customer.goto(signIn);
	await customer.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(customer.getByText("Add one line to your page")).toBeVisible();

	admin.on("dialog", (dialog) => void dialog.accept());
	await admin.getByRole("button", { name: "Delete workspace" }).click();
	await expect(row).toHaveCount(0);
	await customer.reload();
	await expect(customer.getByLabel("Administrator access token")).toBeVisible();
});
