import { expect, test } from "@playwright/test";
import { TOKEN } from "../playwright.config.ts";

const shots = process.env["SHOTS"];

test("an invited customer gets a workspace of their own", async ({ browser }) => {
	const email = `sam-${Date.now()}@example.com`;
	const admin = await (await browser.newContext()).newPage();
	await admin.goto("/");
	if (shots) {
		await admin.getByLabel("Administrator access token").waitFor();
		await admin.screenshot({ path: `${shots}/0-sign-in.png`, animations: "disabled" });
	}
	await admin.getByLabel("Administrator access token").fill(TOKEN);
	await admin.getByRole("button", { name: "Sign in", exact: true }).click();
	await admin.getByRole("link", { name: "Admin" }).click();
	await admin.getByLabel("Email address to invite").fill(email);
	await admin.getByRole("button", { name: "Send invitation" }).click();
	const link = await admin.locator("pre code").innerText();

	const customer = await (await browser.newContext()).newPage();
	await customer.goto(link);
	await expect(customer.getByText(email)).toBeVisible();
	expect(customer.url()).not.toContain("invite");
	if (shots) {
		await customer.screenshot({ path: `${shots}/6-accept.png`, animations: "disabled" });
	}
	await customer.getByLabel("Workspace name").fill("Sam's shop");
	await customer.getByRole("button", { name: "Accept invitation" }).click();

	// The first thing to do is adding a site.
	await expect(customer.getByRole("heading", { name: "New project", level: 2 })).toBeVisible();
	await customer.getByLabel("Name", { exact: true }).fill("Staging");
	await customer.getByLabel(/Allowed origins/).fill("https://staging.example.com");
	await customer.getByRole("button", { name: "Create project" }).click();
	await expect(customer.getByText("Add one line to your page")).toBeVisible();
	await expect(customer.getByRole("link", { name: "Setup" })).toHaveAttribute(
		"aria-current",
		"page",
	);
	await customer.getByRole("button", { name: "Project: Staging" }).click();
	await expect(customer.locator(".pop a")).toHaveText(["Staging", "New project"]);
	await customer.keyboard.press("Escape");
	await expect(customer.locator(".pop")).toHaveCount(0);

	// Pages have addresses, so Back, reloading and the logo all work.
	await customer.getByRole("link", { name: "Usage" }).click();
	await customer.getByRole("link", { name: "History" }).click();
	await customer.goBack();
	await expect(customer.getByText("No page visits yet")).toBeVisible();
	await customer.reload();
	await expect(customer.getByText("No page visits yet")).toBeVisible();
	await customer.getByRole("link", { name: "Failstage, start page" }).click();
	await expect(customer.getByText("Add one line to your page")).toBeVisible();
	await expect(customer.getByRole("link", { name: "Admin" })).toHaveCount(0);
	await customer.getByRole("link", { name: "Team" }).click();
	await expect(customer.getByText("People in Sam's shop")).toBeVisible();
	await expect(
		customer
			.getByRole("region", { name: "Team members" })
			.getByRole("row")
			.filter({ hasText: email }),
	).toContainText("Owner");
	if (shots) {
		await customer.screenshot({ path: `${shots}/7-team.png`, animations: "disabled" });
	}

	// Teammates can change the project, but only its owner can delete it.
	await customer.getByLabel("Email address to invite").fill(`mate-${email}`);
	await customer.getByLabel("Email address to invite").press("Enter");
	const mate = await (await browser.newContext()).newPage();
	await mate.goto(await customer.locator("pre code").innerText());
	await mate.getByRole("button", { name: "Accept invitation" }).click();
	await mate.getByRole("link", { name: "Setup" }).click();
	await expect(mate.getByText("Only an owner can delete this project.")).toBeVisible();
	await expect(mate.getByRole("button", { name: "Save changes" })).toBeVisible();
	await expect(mate.getByRole("button", { name: "Delete project" })).toHaveCount(0);
	if (shots) {
		await mate.screenshot({ path: `${shots}/9-member.png`, fullPage: true });
	}
	await customer.reload();
	const mateRow = customer
		.getByRole("region", { name: "Team members" })
		.getByRole("row")
		.filter({ hasText: `mate-${email}` });
	await expect(mateRow).toContainText("Member");
	if (shots) {
		await customer.screenshot({ path: `${shots}/9-team.png` });
	}
	await mateRow.getByRole("button", { name: "Make owner" }).click();
	await customer.getByRole("dialog").getByRole("button", { name: "Make owner" }).click();
	await expect(mateRow).toContainText("Owner");
	await customer.getByLabel("Workspace name").fill("Sam's boutique");
	await customer.getByRole("button", { name: "Rename" }).click();
	await expect(customer.getByText("People in Sam's boutique")).toBeVisible();
	await mate.reload();
	await expect(mate.getByRole("button", { name: "Delete project" })).toBeVisible();
	await customer.getByRole("link", { name: "Setup" }).click();
	await expect(customer.getByRole("button", { name: "Delete project" })).toBeVisible();

	await admin.reload();
	await admin.getByRole("link", { name: "Admin" }).click();
	const row = admin
		.getByRole("row")
		.filter({ hasText: email })
		.filter({ has: admin.getByRole("button") });
	// The administrator sees that the customer uses the app, but isn't counted.
	const used = admin.getByRole("region", { name: "Usage" });
	const person = used.getByRole("row").filter({ hasText: email }).filter({ hasNotText: "mate-" });
	await expect(person).toContainText("Today");
	await expect(used.getByRole("row", { name: /^Usage/ })).toBeVisible();
	await expect(used.getByText("Administrator", { exact: true })).toHaveCount(0);
	await row.getByRole("button", { name: "Manage" }).click();
	if (shots) {
		await admin.screenshot({
			path: `${shots}/8-admin.png`,
			animations: "disabled",
			fullPage: true,
		});
	}
	await admin.getByRole("button", { name: `Create sign-in link for ${email}` }).click();
	const signIn = await admin.locator("pre code").innerText();
	await customer.getByRole("button", { name: "Account" }).click();
	await customer.getByRole("button", { name: "Sign out" }).click();
	await expect(customer.getByLabel("Administrator access token")).toBeVisible();
	await customer.goto(signIn);
	await customer.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(customer.getByText("Add one line to your page")).toBeVisible();

	await admin.getByRole("button", { name: "Delete workspace" }).click();
	await admin.getByRole("button", { name: "Cancel" }).click();
	await expect(row.first()).toBeVisible();
	await admin.getByRole("button", { name: "Delete workspace" }).click();
	await admin.getByRole("dialog").getByRole("button", { name: "Delete workspace" }).click();
	await expect(row).toHaveCount(0);
	await customer.reload();
	await expect(customer.getByLabel("Administrator access token")).toBeVisible();
});
