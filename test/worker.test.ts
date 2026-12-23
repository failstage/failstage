import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import type {
	Experiment,
	Overview,
	Prediction,
	Project,
	SdkCommand,
	TelemetryEvent,
} from "../src/shared/protocol.ts";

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

describe("automation", () => {
	const target = { method: "GET", origin: "https://api.test", path: "/picks" };
	const down = { type: "down", status: 503, latencyMs: 0, probability: 1 };
	const hello = { type: "hello", route: "/", browser: "Test" };

	async function setUp(name: string) {
		const project = await (
			await request(PROJECTS, "POST", { name, origins: [SITE] })
		).json<Project>();
		const api = `/api/projects/${project.id}`;
		const { token } = await (
			await request(`${api}/tokens`, "POST", { name: "CI" })
		).json<{ token: string }>();
		const withToken = (path: string, method = "GET", body?: unknown) =>
			request(`/api/projects/${path}`, method, body, {
				cookie: "",
				origin: "",
				authorization: `Bearer ${token}`,
			});
		return { project, api, token, withToken };
	}

	it("gives a token its own project and nothing else", async () => {
		const mine = await setUp("Mine");
		const other = await setUp("Other");
		expect(await (await mine.withToken("current")).json()).toMatchObject({ id: mine.project.id });
		expect((await mine.withToken(other.project.id)).status).toBe(404);
		expect((await mine.withToken("current", "DELETE")).status).toBe(404);
		expect((await mine.withToken("current/tokens")).status).toBe(404);
		expect((await mine.withToken("current/tokens", "POST", { name: "x" })).status).toBe(404);
		const me = await request("/api/me", "GET", undefined, {
			authorization: `Bearer ${mine.token}`,
		});
		expect(me.status).toBe(404);
		const [saved] = await (await request(`${mine.api}/tokens`)).json<Array<{ id: string }>>();
		expect(JSON.stringify(saved)).not.toContain(mine.token);
		await request(`${mine.api}/tokens/${saved.id}`, "DELETE");
		expect((await mine.withToken("current")).status).toBe(401);
	});

	it("lets sessions join by label, with their checks, and remembers each failure apart", async () => {
		const { project, api, withToken } = await setUp("Labels");
		const check = { id: "c1", route: "/", kind: "text", value: "Try again" };
		expect((await request(`${api}/settings`, "PUT", { checks: [check] })).status).toBe(200);

		const learner = (await connect(project.key)).socket!;
		const nextLearner = inbox(learner);
		learner.send(JSON.stringify({ ...hello, sessionId: "learner", label: "" }));
		expect(await nextLearner()).toEqual({ type: "checks", checks: [check] });
		const visit = { k: "visit", t: Date.now(), visit: "v1", route: "/", prev: null, exp: null };
		const call = {
			k: "request",
			t: Date.now(),
			visit: "v1",
			route: "/",
			...target,
			status: 200,
			ms: 5,
			trigger: "load",
			faulted: false,
			exp: null,
		};
		learner.send(JSON.stringify({ type: "events", route: "/", events: [visit, call] }));
		await expect
			.poll(async () => (await (await withToken("current/overview")).json<Overview>()).visits)
			.toBe(1);

		const started = await withToken("current/experiments", "POST", {
			name: "Picks down",
			failures: [{ targets: [target], fault: down }],
			label: "ci-1",
			durationSec: 60,
			context: { scenario: "Picks", branch: "main", commit: "abc" },
		});
		expect(started.status).toBe(201);
		const { id } = await started.json<Experiment>();
		const { socket } = await connect(project.key);
		const next = inbox(socket!);
		socket!.send(JSON.stringify({ ...hello, sessionId: "tester", label: "ci-1" }));
		await next();
		expect(await next()).toMatchObject({ type: "faults", active: [{ experimentId: id }] });
		const during = { t: Date.now(), route: "/", exp: id };
		socket!.send(
			JSON.stringify({
				type: "events",
				route: "/",
				events: [
					{ ...visit, ...during, visit: "v2" },
					{ ...call, ...during, visit: "v2", status: 0, faulted: true },
					{ k: "check", ...during, check: "c1", phase: "during", ok: false },
				],
			}),
		);
		await expect
			.poll(async () => {
				const e = await (await withToken(`current/experiments/${id}`)).json<Experiment>();
				return e.result?.routes[0];
			})
			.toMatchObject({ severity: "broken", checks: [{ label: "Shows “Try again”", ok: false }] });
		socket!.close();
		learner.close();
		await withToken("current/stop", "POST", { id });
		await expect
			.poll(
				async () =>
					(await (await withToken(`current/experiments/${id}`)).json<Experiment>()).status,
				{ timeout: 12_000 },
			)
			.toBe("done");

		const known = async (type: string) => {
			const failures = [{ targets: [target], fault: { ...down, type } }];
			const response = await withToken("current/predict", "POST", { failures });
			return (await response.json<Prediction>()).routes[0]?.known;
		};
		expect(await known("down")).toBe("broken");
		// Nobody has seen what happens when the same endpoint hangs.
		expect(await known("hang")).toBeNull();
		const list = async (query: string) =>
			(await (await withToken(`current/experiments?${query}`)).json<Array<Experiment>>()).length;
		expect(await list("scenario=Picks&branch=main")).toBe(1);
		expect(await list("scenario=Picks&branch=other")).toBe(0);
	}, 20_000);

	it("maps resilience, critical journeys and shared failures", async () => {
		const { project, api, withToken } = await setUp("Resilience");
		const other = { ...target, origin: "https://pay.test", path: "/session" };
		const { socket } = await connect(project.key);
		const next = inbox(socket!);
		socket!.send(JSON.stringify({ ...hello, sessionId: "buyer", label: "" }));
		await next();
		const t = Date.now();
		const visit = { k: "visit", t, visit: "v1", route: "/", prev: null, exp: null };
		const call = {
			k: "request",
			t,
			status: 200,
			ms: 5,
			trigger: "load",
			faulted: false,
			exp: null,
		};
		socket!.send(
			JSON.stringify({
				type: "events",
				route: "/",
				events: [
					visit,
					{ ...visit, visit: "v2", route: "/pay", prev: "/" },
					{ ...call, visit: "v1", route: "/", ...target },
					{ ...call, visit: "v2", route: "/pay", ...other },
				],
			}),
		);
		const overview = async () => (await withToken("current/overview")).json<Overview>();
		await expect.poll(async () => (await overview()).visits).toBe(2);

		const put = (body: object) => request(`${api}/settings`, "PUT", body);
		expect((await put({ groups: [{ name: "One", origins: [target.origin] }] })).status).toBe(400);
		expect((await put({ journeys: [{ name: "Empty", steps: [" "] }] })).status).toBe(400);
		const saved = await put({
			groups: [{ name: "Region", origins: [target.origin, other.origin] }],
			journeys: [{ name: "Buy", steps: ["/", "/pay"] }],
		});
		expect(saved.status).toBe(200);
		const before = await overview();
		// Each service alone puts half of the visits at risk, and together all of them.
		expect(before.resilience.map((s) => s.atRisk)).toEqual([50, 50]);
		expect(before.groups).toMatchObject([{ name: "Region", score: 100, lastTest: null }]);
		expect(before.journeyRisks[0]?.services).toHaveLength(2);

		const start = (failures: Array<object>) =>
			withToken("current/experiments", "POST", {
				name: "x",
				failures,
				sessionIds: ["buyer"],
				durationSec: 10,
			});
		expect((await start([{ targets: [target], fault: down, from: 10 }])).status).toBe(400);
		expect((await start([{ targets: [target], fault: down, from: 5, to: 5 }])).status).toBe(400);
		const response = await start([
			{ targets: [target], fault: { ...down, type: "hang" }, from: 0, to: 4 },
			{ targets: [target], fault: down, from: 4 },
		]);
		expect(response.status).toBe(201);
		const { id, prediction } = await response.json<Experiment>();
		expect(prediction).toMatchObject({ score: 50 });
		expect(prediction.journeys[0]).toMatchObject({ name: "Buy", firstHit: 0 });
		const command = await next();
		const [first, second] = command.type === "faults" ? command.active : [];
		expect(first).toMatchObject({ fault: { type: "hang" }, to: 4 });
		expect(first.remainingMs).toBeLessThanOrEqual(4000);
		expect(second.startsInMs).toBeGreaterThan(2000);
		expect(second.remainingMs).toBeGreaterThan(8000);

		// A milder picture from a later stage doesn't replace the worst one.
		const picture = { html: "<p>x</p>", nodes: 1, width: 1, height: 1 };
		for (const text of [10, 900]) {
			socket!.send(
				JSON.stringify({
					type: "snapshot",
					experimentId: id,
					route: "/",
					phase: "during",
					snapshot: { ...picture, text },
				}),
			);
		}
		// Messages are handled in order, so the pictures are saved once this arrives.
		socket!.send(
			JSON.stringify({ type: "events", route: "/", events: [{ ...visit, visit: "v3" }] }),
		);
		await expect.poll(async () => (await overview()).visits).toBe(3);
		const query = new URLSearchParams({ experiment: id, route: "/", phase: "during" });
		expect(await (await withToken(`current/snapshot?${query}`)).json()).toMatchObject({ text: 10 });
		await withToken("current/stop", "POST", { id });
		socket!.close();
	});

	it("weighs pages by production traffic", async () => {
		const { api, withToken } = await setUp("Traffic");
		const traffic = { "/orders/1": 30, "/orders/2": 20, "/": 50 };
		await request(`${api}/settings`, "PUT", { traffic });
		const overview = await (await withToken("current/overview")).json<Overview>();
		expect(overview.settings.traffic).toEqual({ "/orders/:id": 50, "/": 50 });
		expect(overview.unseenTraffic).toBe(1);
		const bad = { repository: "javascript:alert(1)" };
		expect((await request(`${api}/settings`, "PUT", bad)).status).toBe(400);
	});

	it("collects a server's requests only for allowed origins", async () => {
		const { project, withToken } = await setUp("Server");
		const event = {
			k: "request",
			t: Date.now(),
			visit: "s1",
			route: "/",
			...target,
			status: 200,
			ms: 5,
			trigger: "load",
			faulted: false,
			exp: null,
		};
		const body = JSON.stringify({ sessionId: "s", events: [event] });
		const send = (origin: string) =>
			exports.default.fetch(`${BASE}/collect?key=${project.key}`, {
				method: "POST",
				headers: { origin, "content-length": String(body.length) },
				body,
			});
		expect((await send("https://production.test")).status).toBe(403);
		expect((await send(SITE)).status).toBe(200);
		const overview = await (await withToken("current/overview")).json<Overview>();
		expect(overview.endpoints[0]).toMatchObject({ path: "/picks", calls: 1 });
	});
});
