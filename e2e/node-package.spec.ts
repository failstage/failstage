import type { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { install } from "../packages/node/dist/index.js";
import type { TelemetryEvent } from "../src/shared/protocol.ts";
import { encodeSession } from "../web/sdk/server-cookie.ts";

async function listen(handler: RequestListener) {
	const server = createServer(handler);
	await new Promise<void>((done) => {
		server.listen(0, "127.0.0.1", done);
	});
	const close = () => {
		server.close();
		server.closeAllConnections();
	};
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
}

/** Loads stand-ins from the places where Next.js keeps its own storages. */
function loadStorages() {
	const folder = resolve(
		`test-results/fake-${process.pid}/node_modules/next/dist/server/app-render`,
	);
	mkdirSync(folder, { recursive: true });
	writeFileSync(`${folder}/package.json`, `{ "type": "commonjs" }`);
	const load = (file: string, name: string) => {
		writeFileSync(
			`${folder}/${file}`,
			`exports.${name} = new (require("node:async_hooks").AsyncLocalStorage)();`,
		);
		const loaded = createRequire(import.meta.url)(`${folder}/${file}`) as Record<
			string,
			AsyncLocalStorage<object>
		>;
		return loaded[name];
	};
	return {
		page: load("work-async-storage.external.js", "workAsyncStorage"),
		unit: load("work-unit-async-storage.external.js", "workUnitAsyncStorage"),
	};
}

test("server outages stay out of shared caches, and belong to the right page", async () => {
	const { page, unit } = loadStorages();
	const events: Array<TelemetryEvent> = [];
	const api = await listen((_, response) => response.end("{}"));
	const collector = await listen((request, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => {
			body += chunk.toString();
		});
		request.on("end", () => {
			if (request.url?.startsWith("/assignment?")) {
				const { experimentId } = JSON.parse(body) as { experimentId: string };
				response.end(
					JSON.stringify(
						experimentId === "x"
							? [
									{
										experimentId,
										remainingMs: 60_000,
										targets: [{ method: "GET", origin: api.url, path: "/item" }],
										fault: { type: "http", status: 503, latencyMs: 0, probability: 1 },
									},
								]
							: [],
					),
				);
				return;
			}
			events.push(...(JSON.parse(body) as { events: Array<TelemetryEvent> }).events);
			response.end();
		});
	});
	// Next.js adds `next` to every request, also to those that it doesn't cache.
	const call = (next: object = {}) => fetch(`${api.url}/item`, { next } as RequestInit);
	const ways: Record<string, () => Promise<Response>> = {
		"/plain": () => fetch(`${api.url}/item`),
		"/uncached": () => call(),
		"/never-cached": () => call({ revalidate: 0 }),
		"/for-one-person": () => unit.run({ type: "request" }, call),
		"/cached-request": () => call({ revalidate: 60 }),
		"/cached-forever": () =>
			fetch(`${api.url}/item`, { cache: "force-cache", next: {} } as RequestInit),
		"/cached-by-default": () => page.run({ fetchCache: "default-cache" }, call),
		"/static-page": () => page.run({ isStaticGeneration: true }, call),
		"/use-cache": () => unit.run({ type: "cache" }, call),
	};
	const site = await listen((request, response) => {
		void ways[request.url ?? ""]().then((reply) => {
			response.writeHead(reply.status).end();
		});
	});
	const original = globalThis.fetch;
	const uninstall = install({ url: collector.url, key: "pk_test", enabled: true });
	const cookie = `failstage_session=${encodeSession({
		s: "one",
		experimentId: "x",
	})}`;
	const visit = async (path: string, headers: Record<string, string> = {}) =>
		(await original(site.url + path, { headers: { cookie, ...headers } })).status;
	try {
		for (const path of ["/plain", "/uncached", "/never-cached", "/for-one-person"]) {
			expect(await visit(path), path).toBe(503);
		}
		for (const path of [
			"/cached-request",
			"/cached-forever",
			"/cached-by-default",
			"/static-page",
			"/use-cache",
		]) {
			expect(await visit(path), path).toBe(200);
		}

		// A page's own request belongs to it. Next.js opens the next page with `rsc`.
		await expect.poll(() => events.length).toBe(9);
		events.length = 0;
		const headers = { referer: `${site.url}/home`, "sec-fetch-dest": "empty" };
		await visit("/plain", headers);
		await expect.poll(() => events.map((e) => e.route)).toEqual(["/home"]);
		await visit("/plain", { ...headers, rsc: "1" });
		await expect.poll(() => events.map((e) => e.route)).toEqual(["/home", "/plain"]);

		// The Next.js dev server puts the original back after each edit.
		globalThis.fetch = original;
		expect(await visit("/plain")).toBe(503);
		expect(
			await visit("/plain", {
				cookie: "failstage_session=" + encodeSession({ s: "one", experimentId: "stopped" }),
			}),
		).toBe(200);
	} finally {
		uninstall();
		site.close();
		api.close();
		collector.close();
	}
	expect(globalThis.fetch).toBe(original);
});

test("the package loads without Node.js modules in Edge runtimes", () => {
	const script = `
		const { install } = await import("@failstage/node");
		install({ url: "https://x.test", key: "pk_1", enabled: true })();
		console.log(import.meta.resolve("@failstage/node"));`;
	const args = ["--conditions", "edge-light", "--input-type", "module", "--eval", script];
	const path = execFileSync("node", args, { cwd: "packages/node", encoding: "utf8" }).trim();
	expect(path).toMatch(/dist\/edge\.js$/);
	expect(readFileSync(new URL(path), "utf8")).not.toMatch(/import|require/);
});
