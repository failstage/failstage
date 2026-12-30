import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import type { APIRequestContext } from "@playwright/test";
import { install } from "../packages/node/dist/index.js";
import { TOKEN } from "../playwright.config.ts";
import type { Experiment, Overview, Project } from "../src/shared/protocol.ts";

/** Makes a project of its own, so that tests don't see each other's outages. */
async function newProject(request: APIRequestContext, server: string, name: string, site: string) {
	const headers = { origin: server };
	await request.post("/api/auth/admin", { headers, data: { token: TOKEN } });
	const created = await request.post("/api/workspaces/main/projects", {
		headers,
		data: { name, origins: [site] },
	});
	const project = (await created.json()) as Project;
	const api = `/api/projects/${project.id}`;
	const { token } = (await (
		await request.post(`${api}/tokens`, { headers, data: { name: "e2e" } })
	).json()) as { token: string };
	return { project, api, token, headers };
}

test("the CLI runs tests during outages and fails the build for broken pages", async ({
	request,
	baseURL,
}) => {
	const server = baseURL!;
	const { project, token, api } = await newProject(request, server, "CLI", server);
	const folder = "test-results/cli";
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		`${folder}/failstage.json`,
		JSON.stringify({
			server,
			command: ["node_modules/.bin/playwright", "test", "--config", "e2e/ci/playwright.config.ts"],
			scenarios: [
				{
					name: "Profile down",
					targets: [`GET ${server}/demo-api/profile`],
					mustPass: true,
					pages: { "/demo/#/account": "resilient" },
				},
				{
					name: "Recommendations down",
					targets: [`GET ${server}/demo-api/recommendations`],
					pages: { "/demo/#/": "degraded" },
				},
			],
		}),
	);
	// This test runner's own variables would confuse the one that the CLI starts.
	const inherited = Object.entries(process.env).filter(
		([name]) => !/^(?:TEST_|PLAYWRIGHT_|PW|GITHUB_|FORCE_COLOR)/.test(name),
	);
	const args = ["packages/playwright/dist/cli.js", "run", "--base", "main"];
	args.push("--config", `${folder}/failstage.json`, "--report", `${folder}/report`);
	const { code, output } = await new Promise<{ code: number; output: string }>((resolve) => {
		const env = {
			...Object.fromEntries(inherited),
			FAILSTAGE_TOKEN: token,
			SHOP_URL: server,
			SHOP_KEY: project.key,
		};
		const child = execFile("node", args, { env }, (_, stdout, stderr) =>
			resolve({ code: child.exitCode ?? -1, output: stdout + stderr }),
		);
	});
	expect(output).toContain("✅ Profile down");
	expect(output).toContain("❌ Recommendations down");
	expect(output).toContain("`/demo/#/` is broken, and may be degraded at worst.");
	expect(code).toBe(1);
	const report = readFileSync(`${folder}/report/index.html`, "utf8");
	expect(report.match(/srcdoc="&lt;/g)?.length, "pictures in the report").toBeGreaterThanOrEqual(4);

	const experiments = (await (await request.get(`${api}/experiments`)).json()) as Array<Experiment>;
	expect(experiments).toHaveLength(2);
	const home = experiments[0].result!.routes.find((r) => r.route === "/demo/#/");
	// The picture from before comes from the first run, in another browser.
	expect(home).toMatchObject({ hasBefore: true, hasDuring: true });
	expect(home!.contentLoss).toBeGreaterThan(0.5);
});

test("an outage reaches requests that the site's server makes", async ({
	page,
	request,
	baseURL,
}) => {
	const failstage = baseURL!;
	let key = "";
	const site = createServer((_, response) => {
		void (async () => {
			let price = "Price unavailable";
			try {
				const reply = await fetch(`${failstage}/demo-api/products/1`);
				price = `$${((await reply.json()) as { price: number }).price}`;
			} catch {
				// The page says so instead.
			}
			response.writeHead(200, { "content-type": "text/html", "cache-control": "max-age=60" });
			response.end(
				`<!doctype html><script src="${failstage}/sdk.js" data-key="${key}" data-server></script><h1>Jacket</h1><p>${price}</p>`,
			);
		})();
	});
	await new Promise<void>((resolve) => {
		site.listen(0, "127.0.0.1", resolve);
	});
	const address = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
	const { project, api, headers } = await newProject(request, failstage, "Server", address);
	({ key } = project);
	const uninstall = install({ url: failstage, key, enabled: true });
	try {
		await page.goto(`${address}/product`);
		await page.reload();
		await expect(page.getByText("$189")).toBeVisible();
		const overview = async () => (await (await request.get(`${api}/overview`)).json()) as Overview;
		await expect
			.poll(async () => (await overview()).endpoints.map((e) => e.path), { timeout: 10_000 })
			.toContain("/demo-api/products/:id");

		const sessionId = await page.evaluate(() => sessionStorage.getItem("failstage:session"));
		const target = { method: "GET", origin: failstage, path: "/demo-api/products/:id" };
		const started = await request.post(`${api}/experiments`, {
			headers,
			data: {
				name: "Products down",
				failures: [
					{ targets: [target], fault: { type: "down", status: 503, latencyMs: 0, probability: 1 } },
				],
				sessionIds: [sessionId],
				durationSec: 60,
			},
		});
		expect(started.status()).toBe(201);
		await expect
			.poll(() => page.evaluate(() => document.cookie), { timeout: 5000 })
			.toContain("experimentId");
		const response = await page.reload();
		await expect(page.getByText("Price unavailable")).toBeVisible();
		expect(response!.headers()["cache-control"]).toBe("private, no-store");
		// Someone else gets the working page.
		expect(await (await request.get(`${address}/product`)).text()).toContain("$189");
		await expect
			.poll(
				async () => {
					const all = (await (await request.get(`${api}/experiments`)).json()) as Array<Experiment>;
					return all[0]?.result?.routes[0];
				},
				{ timeout: 10_000 },
			)
			.toMatchObject({ route: "/product", faultedRequests: 1, hasDuring: true });
		const cookie = await page.evaluate(() => document.cookie);
		const other = await page.context().newPage();
		await other.goto(address + "/product");
		await expect(other.getByText("Price unavailable")).toBeVisible();
		await page.close();
		await expect
			.poll(async () => (await request.get(address + "/product", { headers: { cookie } })).text(), {
				timeout: 10_000,
			})
			.toContain("$189");
		await other.close();
		await request.post(api + "/stop", { headers, data: {} });
		expect(
			await (await request.get(address + "/product", { headers: { cookie } })).text(),
		).toContain("$189");
	} finally {
		uninstall();
		site.close();
		site.closeAllConnections();
	}
});

test("live connections fail, and come back after the outage", async ({
	browser,
	request,
	baseURL,
}) => {
	const server = baseURL!;
	// The demo shop's own policy would block a stream from another server.
	const context = await browser.newContext({ baseURL: server, bypassCSP: true });
	const page = await context.newPage();
	const { project } = await newProject(request, server, "Live", server);
	const stream = createServer((_, response) => {
		response.writeHead(200, {
			"content-type": "text/event-stream",
			"access-control-allow-origin": "*",
		});
		response.write("event: price\ndata: 42\n\n");
	});
	await new Promise<void>((resolve) => {
		stream.listen(0, "127.0.0.1", resolve);
	});
	const feed = `http://127.0.0.1:${(stream.address() as AddressInfo).port}`;
	// The page itself is in the demo project, which would end these outages.
	await page.routeWebSocket(/key=pk_demo/, () => {});
	const run = async (type: string, lastsMs: number) => {
		await page.goto("/demo/#/cart");
		await page.evaluate(
			([t, ms, origin]) => {
				const fault = { type: t, status: 503, latencyMs: 500, probability: 1 };
				const targets = [location.origin, origin].map((o) => ({
					method: "*",
					origin: o,
					path: "*",
				}));
				const until = Date.now() + ms;
				sessionStorage.setItem(
					"failstage:faults",
					JSON.stringify([{ experimentId: "x", targets, fault, until }]),
				);
			},
			[type, lastsMs, feed] as const,
		);
		await page.reload();
		return page.evaluate(
			async ([origin, key]) => {
				const started = performance.now();
				const socket = new WebSocket(`/connect?key=${key}`);
				const source = new EventSource(origin);
				const isReal = socket instanceof WebSocket && source instanceof EventSource;
				const [ws, price] = await Promise.all([
					new Promise<string>((resolve) => {
						socket.onopen = () => resolve(`open ${socket.readyState}`);
						socket.addEventListener("close", (event) => resolve(`closed ${event.code}`));
					}),
					new Promise<string>((resolve) => {
						source.addEventListener("price", (event) => resolve(event.data as string));
					}),
				]);
				socket.close();
				source.close();
				return { ws, price, isReal, ms: performance.now() - started };
			},
			[feed, project.key] as const,
		);
	};
	try {
		const slow = await run("latency", 60_000);
		expect(slow).toMatchObject({ ws: "open 1", price: "42", isReal: true });
		expect(slow.ms).toBeGreaterThan(450);
		// The stream reconnects by itself once the outage is over.
		expect(await run("down", 2500)).toMatchObject({ ws: "closed 1006", price: "42", isReal: true });
		expect(await run("hang", 2500)).toMatchObject({ ws: "closed 1006", price: "42" });
	} finally {
		await context.close();
		stream.close();
		stream.closeAllConnections();
	}
});
