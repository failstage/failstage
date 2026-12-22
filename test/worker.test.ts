import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import type { Experiment, Project, SdkCommand, TelemetryEvent } from "../src/shared/protocol.ts";

const BASE = "https://cockpit.test";
const SITE = "https://staging.test";
const PROJECTS = "/api/workspaces/main/projects";
let cookie = "";

function request(
	path: string,
	method = "GET",
	body?: unknown,
	headers: Record<string, string> = {},
) {
	return exports.default.fetch(BASE + path, {
		method,
		headers: { origin: BASE, cookie, ...headers },
		...(body === undefined ? null : { body: JSON.stringify(body) }),
	});
}

async function connect(key: string, origin = SITE) {
	const response = await exports.default.fetch(`${BASE}/connect?key=${key}`, {
		headers: { upgrade: "websocket", origin },
	});
	return { status: response.status, socket: response.webSocket };
}

/** Collects commands, and lets a test wait for the next one. */
function inbox(socket: WebSocket) {
	const waiting: Array<(command: SdkCommand) => void> = [];
	const received: Array<SdkCommand> = [];
	socket.accept();
	socket.addEventListener("message", ({ data }) => {
		const command = JSON.parse(String(data)) as SdkCommand;
		const next = waiting.shift();
		if (next) {
			next(command);
		} else {
			received.push(command);
		}
	});
	return () =>
		new Promise<SdkCommand>((resolve) => {
			const command = received.shift();
			if (command) {
				resolve(command);
			} else {
				waiting.push(resolve);
			}
		});
}

beforeAll(async () => {
	const response = await request("/api/auth/admin", "POST", { token: env.ADMIN_TOKEN });
	expect(response.status).toBe(200);
	cookie = response.headers.get("set-cookie")!.split(";")[0]!;
});

describe("access", () => {
	it("needs a valid sign-in", async () => {
		expect((await request("/api/me", "GET", undefined, { cookie: "" })).status).toBe(401);
		expect((await request("/api/me", "GET", undefined, { cookie: "failstage=00" })).status).toBe(
			401,
		);
		expect((await request("/api/auth/admin", "POST", { token: "wrong" })).status).toBe(401);
	});
	it("rejects changes from other sites", async () => {
		const response = await request(
			"/api/projects",
			"POST",
			{ name: "x", origins: [SITE] },
			{ origin: "https://evil.test" },
		);
		expect(response.status).toBe(403);
	});
	it("works behind a proxy that handles HTTPS", async () => {
		const response = await exports.default.fetch("http://cockpit.test/api/auth/admin", {
			method: "POST",
			headers: { origin: BASE, "x-forwarded-proto": "https" },
			body: JSON.stringify({ token: env.ADMIN_TOKEN }),
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("set-cookie")).toContain("; Secure");
	});
	it("accepts the script only on allowed origins", async () => {
		const project = await (
			await request(PROJECTS, "POST", { name: "Access", origins: [SITE] })
		).json<Project>();
		expect((await connect(project.key)).status).toBe(101);
		expect((await connect(project.key, "https://production.test")).status).toBe(403);
		expect((await connect("pk_unknown")).status).toBe(403);
	});
});

describe("outages", () => {
	it("learns, predicts, breaks only the chosen session, and stops", async () => {
		const project = await (
			await request(PROJECTS, "POST", { name: "Shop", origins: [SITE] })
		).json<Project>();
		const api = `/api/projects/${project.id}`;
		const target = { method: "GET", origin: "https://api.test", path: "/picks" };
		const one = (await connect(project.key)).socket!;
		const two = (await connect(project.key)).socket!;
		const nextOne = inbox(one);
		const nextTwo = inbox(two);
		const hello = { type: "hello", route: "/", browser: "Test", label: "" };
		one.send(JSON.stringify({ ...hello, sessionId: "session-one" }));
		two.send(JSON.stringify({ ...hello, sessionId: "session-two" }));
		expect(await nextOne()).toEqual({ type: "faults", active: [], reload: false });
		await nextTwo();

		const t = Date.now();
		const events: Array<TelemetryEvent> = [
			{ k: "visit", t, visit: "v1", route: "/", prev: null, exp: null },
			{
				k: "request",
				t,
				visit: "v1",
				route: "/",
				...target,
				status: 200,
				ms: 50,
				trigger: "load",
				faulted: false,
				exp: null,
			},
			{ k: "visit", t: t + 1, visit: "v2", route: "/about", prev: "/", exp: null },
		];
		one.send(JSON.stringify({ type: "events", route: "/", events }));
		one.send("not json");
		await expect
			.poll(
				async () =>
					(
						await (
							await request(`${api}/predict`, "POST", { targets: [target] })
						).json<{ score: number }>()
					).score,
			)
			.toBe(50);

		const start = {
			name: "Picks down",
			targets: [target],
			fault: { type: "down", status: 503, latencyMs: 0, probability: 1 },
			sessionIds: ["session-one"],
			durationSec: 60,
			reload: false,
		};
		const started = await request(`${api}/experiments`, "POST", start);
		expect(started.status).toBe(201);
		const experiment = await started.json<Experiment>();
		const command = await nextOne();
		expect(command).toMatchObject({ type: "faults", active: [{ experimentId: experiment.id }] });
		expect((await request(`${api}/experiments`, "POST", start)).status).toBe(409);

		one.send(
			JSON.stringify({
				type: "events",
				route: "/",
				events: [
					{ ...events[1], status: 0, faulted: true, exp: experiment.id },
					{
						k: "error",
						t,
						route: "/",
						name: "TypeError",
						message: "Failed to fetch",
						exp: experiment.id,
					},
				],
			}),
		);
		await expect
			.poll(async () => {
				const [latest] = await (await request(`${api}/experiments`)).json<Array<Experiment>>();
				return latest?.result?.routes[0];
			})
			.toMatchObject({ route: "/", severity: "broken", verdict: "as-predicted" });

		await request(`${api}/stop`, "POST", {});
		expect(await nextOne()).toEqual({ type: "faults", active: [], reload: false });
		// The other session must have heard nothing. Identify is its next message.
		await request(`${api}/identify`, "POST", { sessionId: "session-two" });
		expect(await nextTwo()).toMatchObject({ type: "identify" });
	});
	it("refuses sessions that aren't connected", async () => {
		const project = await (
			await request(PROJECTS, "POST", { name: "Empty", origins: [SITE] })
		).json<Project>();
		const response = await request(`/api/projects/${project.id}/experiments`, "POST", {
			name: "x",
			targets: [{ method: "GET", origin: SITE, path: "/" }],
			fault: { type: "down", status: 503, latencyMs: 0, probability: 1 },
			sessionIds: ["gone"],
			durationSec: 60,
			reload: false,
		});
		expect(response.status).toBe(409);
	});
});
