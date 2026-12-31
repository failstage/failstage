import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import type { Project } from "../src/shared/protocol.ts";
import { code, safePicture } from "../src/shared/report.ts";
import { hashToken, isAdminToken, newToken } from "../src/worker/auth.ts";

const BASE = "https://cockpit.test";
const SITE = "https://staging.test";
let cookie = "";

function request(path: string, method = "GET", body?: unknown, headers: object = {}) {
	return exports.default.fetch(BASE + path, {
		method,
		headers: { origin: BASE, cookie, ...headers },
		...(body === undefined ? null : { body: JSON.stringify(body) }),
	});
}

const signIn = (token: string, address: string) =>
	request("/api/auth/admin", "POST", { token }, { "cf-connecting-ip": address });

async function newProject(name: string) {
	const response = await request("/api/workspaces/main/projects", "POST", {
		name,
		origins: [SITE],
	});
	return response.json<Project>();
}

beforeAll(async () => {
	const response = await signIn(env.ADMIN_TOKEN, "192.0.2.1");
	cookie = response.headers.get("set-cookie")!.split(";")[0]!;
});

describe("signing in as administrator", () => {
	it("refuses the example token from the documentation", async () => {
		const example = "replace-with-a-long-random-value";
		expect(await isAdminToken(example, example)).toBe(false);
	});
	it("stops guessing from one address without locking out others", async () => {
		for (let i = 0; i < 10; i++) {
			expect((await signIn(`guess-${i}`, "192.0.2.66")).status).toBe(401);
		}
		expect((await signIn(env.ADMIN_TOKEN, "192.0.2.66")).status).toBe(429);
		expect((await signIn(env.ADMIN_TOKEN, "192.0.2.2")).status).toBe(200);
	});
});

describe("answers", () => {
	it("aren't stored by browsers, and links always use HTTPS on an HTTPS server", async () => {
		const response = await request(
			"/api/admin/invites",
			"POST",
			{ email: "new@example.com" },
			{ origin: "http://cockpit.test" },
		);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect((await response.json<{ link: string }>()).link).toMatch(/^https:\/\/cockpit\.test\/#/);
	});
	it("refuse oversized requests", async () => {
		const response = await request("/api/auth/link", "POST", {}, { "content-length": "2000000" });
		expect(response.status).toBe(413);
	});
});

describe("access tokens", () => {
	it("can't change settings", async () => {
		const project = await newProject("Settings");
		const { token } = await (
			await request(`/api/projects/${project.id}/tokens`, "POST", { name: "CI" })
		).json<{ token: string }>();
		const response = await request(
			"/api/projects/current/settings",
			"PUT",
			{ checks: [] },
			{ cookie: "", authorization: `Bearer ${token}` },
		);
		expect(response.status).toBe(404);
	});
	it("end when the person who made them leaves", async () => {
		const project = await newProject("Leaver");
		const registry = exports.Registry.getByName("main");
		const [invite, token, kept] = [newToken(), newToken(), newToken()];
		await registry.invite("leaver@example.com", "main", await hashToken(invite));
		const session = await hashToken(newToken());
		await registry.acceptInvite(await hashToken(invite), "", null, session);
		const { userId } = (await registry.account(session))!;
		await registry.createToken(project.id, "Theirs", await hashToken(token), userId);
		await registry.createToken(project.id, "Kept", await hashToken(kept), "admin");
		expect(await registry.projectOfToken(await hashToken(token))).not.toBeNull();
		await request(`/api/workspaces/main/members/${userId}`, "DELETE");
		expect(await registry.projectOfToken(await hashToken(token))).toBeNull();
		expect(await registry.projectOfToken(await hashToken(kept))).not.toBeNull();
	});
});

describe("a public project key", () => {
	it("can't replace the pictures that automated tests compare with", async () => {
		const project = await newProject("Baselines");
		const room = exports.ProjectRoom.getByName(project.id);
		const count = () =>
			runInDurableObject(
				room,
				(_, state) =>
					state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM baselines").one().n,
			);
		const send = async (label: string) => {
			const { webSocket } = await exports.default.fetch(`${BASE}/connect?key=${project.key}`, {
				headers: { upgrade: "websocket", origin: SITE },
			});
			webSocket!.accept();
			const answered = new Promise((resolve) => {
				webSocket!.addEventListener("message", resolve, { once: true });
			});
			const hello = { type: "hello", sessionId: label || "none", route: "/", browser: "", label };
			webSocket!.send(JSON.stringify(hello));
			await answered;
			const snapshot = { html: "", text: 1, nodes: 1, width: 1, height: 1 };
			webSocket!.send(
				JSON.stringify({
					type: "snapshot",
					experimentId: "",
					route: "/",
					phase: "baseline",
					snapshot,
				}),
			);
			await scheduler.wait(100);
			webSocket!.close();
		};
		await send("");
		await send("ci-guess");
		expect(await count()).toBe(0);
		await request(`/api/projects/${project.id}/baseline`, "POST", { label: "ci-real" });
		await send("ci-real");
		expect(await count()).toBe(1);
	});
});

describe("text and pictures from web pages", () => {
	it("always carry the policy, and never act on their own", () => {
		for (const start of ["", "<!doctype html>", "<!DOCTYPE HTML>", "<p>"]) {
			const html = safePicture(`${start}<meta http-equiv="refresh" content="0;url=//evil.test">`);
			expect(html).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy"/);
			expect(html).not.toContain("refresh");
		}
		expect(code("a` @everyone [x](y)\n\u001B[2J")).toBe("`a' @everyone [x](y)  [2J`");
	});
});

it("isolates concurrent baseline runs and removes orphaned pictures", async () => {
	const room = exports.ProjectRoom.getByName("baseline-isolation");
	await runInDurableObject(room, (_, state) => {
		const sql = state.storage.sql;
		for (const run of ["one", "two"]) {
			sql.exec("INSERT INTO baselines VALUES (?, '/cart', ?,50,1,1,1,?)", run, run, Date.now());
		}
		sql.exec("INSERT INTO snapshots VALUES ('gone','/cart','before','demo',1,1,1,1)");
	});
	for (const baselineId of ["one", "two", "empty"]) {
		const exp = await room.start({
			name: "Test",
			baselineId,
			label: "test-" + baselineId,
			sessionIds: [],
			context: null,
			durationSec: 60,
			reload: false,
			failures: [
				{
					targets: [{ origin: SITE, path: "/cart", method: "GET" }],
					fault: { type: "down", status: 503, latencyMs: 1, probability: 1 },
				},
			],
		});
		if ("error" in exp) {
			throw new Error(exp.error);
		}
		expect((await room.snapshot(exp.id, "/cart", "before"))?.html).toBe(
			baselineId === "empty" ? undefined : baselineId,
		);
	}
	await runInDurableObject(room, (instance) => instance.alarm());
	expect(await room.snapshot("gone", "/cart", "before")).toBeNull();
});

it("revokes existing streams when tokens rotate or origins change", async () => {
	const project = await newProject("Live access");
	const path = "/api/projects/" + project.id;
	const first = await (
		await request(path + "/tokens", "POST", { name: "CI", days: 1 })
	).json<{ id: string; token: string; expiresAt: number }>();
	expect(first.expiresAt).toBeGreaterThan(Date.now());
	const headers = { authorization: "Bearer " + first.token, upgrade: "websocket" };
	const live = (await request(path + "/live", "GET", undefined, headers)).webSocket!;
	const closed = (socket: WebSocket) =>
		new Promise<number>((resolve) => {
			socket.addEventListener("close", (e) => resolve(e.code));
			socket.accept();
		});
	const ended = closed(live);
	expect((await request(path + "/tokens", "POST", { name: "CI", rotate: first.id })).status).toBe(
		201,
	);
	expect(await ended).toBe(4001);
	expect((await request(path + "/live", "GET", undefined, headers)).status).toBe(401);
	const connect = () =>
		exports.default.fetch(BASE + "/connect?key=" + project.key, {
			headers: { origin: SITE, upgrade: "websocket" },
		});
	const sdk = closed((await connect()).webSocket!);
	await request(path, "PUT", { name: "Moved", origins: ["https://next.test"] });
	expect(await sdk).toBe(4001);
	expect((await connect()).status).toBe(403);
});

it("keeps older links accessible outside the first hundred filtered results", async () => {
	const room = exports.ProjectRoom.getByName("history-pages");
	await runInDurableObject(room, (_, state) => {
		for (let i = 0; i < 101; i++) {
			state.storage.sql.exec(
				"INSERT INTO experiments(id,name,targets,fault,session_ids,status,started_at,ends_at,prediction,context) VALUES (?, 'Example','[]','{}','[]','done',?,?,'{}',?)",
				String(i),
				i,
				i + 5000,
				JSON.stringify({ branch: "main", scenario: "Example", commit: "" }),
			);
		}
	});
	expect(await room.listExperiments("Example", "main")).toHaveLength(100);
	expect((await room.listExperiments("Example", "main", 100)).map((e) => e.id)).toEqual(["0"]);
	expect((await room.experiment("0"))?.name).toBe("Example");
	expect(await room.experiment("gone")).toBeNull();
});
