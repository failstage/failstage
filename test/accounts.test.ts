import {
	createExecutionContext,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import worker, { Registry } from "../src/index.ts";
import type { Account, AdminOverview, Limits, Project, Team } from "../src/shared/protocol.ts";

const BASE = "https://failstage.test";
const SITE = "https://site.test";
let admin = "";

interface Sent {
	to: string;
	text: string;
}

/** Calls the API as someone. With `outbox`, the server can send email. */
async function as(
	cookie: string,
	path: string,
	method = "GET",
	body?: unknown,
	outbox?: Array<Sent>,
) {
	const ctx = Object.assign(createExecutionContext(), { exports });
	const EMAIL = {
		send: async (message: Sent) => {
			outbox?.push(message);
			return { messageId: "1" };
		},
	};
	const request = new Request(`${BASE}/api${path}`, {
		method,
		headers: { origin: BASE, cookie },
		...(body === undefined ? null : { body: JSON.stringify(body) }),
	});
	const response = await worker.fetch(
		request as Parameters<typeof worker.fetch>[0],
		(outbox ? { ...env, EMAIL, EMAIL_FROM: "hello@failstage.test" } : env) as Env,
		ctx,
	);
	await waitOnExecutionContext(ctx);
	return response;
}

const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0];
const tokenIn = (text: string) => /#(?:login|invite)=([0-9a-f]+)/.exec(text)![1];

/** Invites a customer, who accepts. */
async function join(email: string, workspaceName: string) {
	const invited = await as(admin, "/admin/invites", "POST", { email });
	const token = tokenIn((await invited.json<{ link: string }>()).link);
	const cookie = cookieOf(await as("", "/auth/accept", "POST", { token, workspaceName }));
	const account = await (await as(cookie, "/me")).json<Account>();
	return { cookie, token, account, workspace: account.workspaces[0] };
}

const createProject = async (cookie: string, workspaceId: string, name = "Site") =>
	as(cookie, `/workspaces/${workspaceId}/projects`, "POST", { name, origins: [SITE] });

async function setLimits(id: string, limits: Partial<Limits>, suspended = false) {
	const all = { projects: 3, members: 5, sessions: 200, events: 200_000, ...limits };
	expect(
		(await as(admin, `/admin/workspaces/${id}`, "PUT", { limits: all, suspended })).status,
	).toBe(200);
}

const connect = async (key: string) =>
	exports.default.fetch(`${BASE}/connect?key=${key}`, {
		headers: { upgrade: "websocket", origin: SITE },
	});

beforeAll(async () => {
	admin = cookieOf(await as("", "/auth/admin", "POST", { token: env.ADMIN_TOKEN }));
});

describe("invitations", () => {
	it("create an account and a separate workspace, once", async () => {
		const { account, workspace, token } = await join("first@a.test", "Acme");
		expect(account).toMatchObject({ email: "first@a.test", isAdmin: false });
		expect(account.workspaces).toHaveLength(1);
		expect(workspace).toMatchObject({ name: "Acme", role: "owner", limits: { projects: 3 } });
		expect((await as("", "/auth/accept", "POST", { token })).status).toBe(409);
		expect((await as("", "/auth/inspect", "POST", { kind: "invite", token })).status).toBe(410);
	});

	it("can't sign anyone in to an existing account", async () => {
		const victim = await join("victim@b.test", "Victim");
		const attacker = await join("attacker@c.test", "Attacker");
		// Without email, the person who invites sees the link.
		const invited = await as(
			attacker.cookie,
			`/workspaces/${attacker.workspace.id}/invites`,
			"POST",
			{
				email: "victim@b.test",
			},
		);
		const token = tokenIn((await invited.json<{ link: string }>()).link);
		const stolen = await as(attacker.cookie, "/auth/accept", "POST", { token });
		expect(stolen.status).toBe(409);
		expect(stolen.headers.get("set-cookie")).toBeNull();
		// The person themselves can accept while signed in.
		expect((await as(victim.cookie, "/auth/accept", "POST", { token })).status).toBe(200);
		expect((await (await as(victim.cookie, "/me")).json<Account>()).workspaces).toHaveLength(2);
	});

	it("are emailed, without showing the link to a teammate's inviter", async () => {
		const owner = await join("owner@d.test", "Delta");
		const outbox: Array<Sent> = [];
		const response = await as(
			owner.cookie,
			`/workspaces/${owner.workspace.id}/invites`,
			"POST",
			{ email: "Mate@D.test" },
			outbox,
		);
		expect(await response.json()).toEqual({ emailed: true, link: null });
		expect(outbox[0]?.to).toBe("mate@d.test");
		const mate = cookieOf(await as("", "/auth/accept", "POST", { token: tokenIn(outbox[0].text) }));
		const [workspace] = (await (await as(mate, "/me")).json<Account>()).workspaces;
		expect(workspace).toMatchObject({ name: "Delta", role: "member" });
		// Members can't invite or remove people.
		const invites = `/workspaces/${owner.workspace.id}/invites`;
		expect((await as(mate, invites, "POST", { email: "x@d.test" })).status).toBe(403);
		const removeOwner = `/workspaces/${owner.workspace.id}/members/${owner.account.userId}`;
		expect((await as(mate, removeOwner, "DELETE")).status).toBe(403);
		expect((await as(owner.cookie, removeOwner, "DELETE")).status).toBe(409);
		// Members can change a project, but only an owner can delete it.
		const project = await (await createProject(owner.cookie, owner.workspace.id)).json<Project>();
		const path = `/projects/${project.id}`;
		const renamed = await as(mate, path, "PUT", { name: "Renamed", origins: [SITE] });
		expect(renamed.status).toBe(200);
		expect((await as(mate, path, "DELETE")).status).toBe(403);
		expect((await as(owner.cookie, `${path}/overview`)).status).toBe(200);
		// Owning another workspace doesn't help.
		const other = await join("other@d.test", "Other");
		expect((await as(other.cookie, path, "DELETE")).status).toBe(404);
		expect((await as(owner.cookie, path, "DELETE")).status).toBe(200);
		// Removing the member ends their access.
		const { members } = await (
			await as(owner.cookie, `/workspaces/${owner.workspace.id}/team`)
		).json<Team>();
		const { userId } = members.find((m) => m.role === "member")!;
		await as(owner.cookie, `/workspaces/${owner.workspace.id}/members/${userId}`, "DELETE");
		expect((await (await as(mate, "/me")).json<Account>()).workspaces).toEqual([]);
	});
});

describe("owners", () => {
	/** Adds a teammate to someone's workspace. */
	async function addMate(cookie: string, workspaceId: string, email: string) {
		const outbox: Array<Sent> = [];
		await as(cookie, `/workspaces/${workspaceId}/invites`, "POST", { email }, outbox);
		const token = tokenIn(outbox[0].text);
		const mate = cookieOf(await as("", "/auth/accept", "POST", { token }));
		const { userId } = await (await as(mate, "/me")).json<Account>();
		return { cookie: mate, userId };
	}
	const roleOf = async (cookie: string) =>
		(await (await as(cookie, "/me")).json<Account>()).workspaces[0]?.role;

	it("can make others owners, and hand a workspace over", async () => {
		const owner = await join("owner@o.test", "Oscar");
		const mate = await addMate(owner.cookie, owner.workspace.id, "mate@o.test");
		const base = `/workspaces/${owner.workspace.id}`;
		const mine = `${base}/members/${owner.account.userId}`;
		const theirs = `${base}/members/${mate.userId}`;

		expect((await as(mate.cookie, theirs, "PUT", { role: "owner" })).status).toBe(403);
		expect((await as(owner.cookie, theirs, "PUT", { role: "admin" })).status).toBe(400);
		const outsider = await join("outsider@o.test", "Elsewhere");
		expect((await as(outsider.cookie, theirs, "PUT", { role: "owner" })).status).toBe(404);
		const stranger = `${base}/members/${outsider.account.userId}`;
		expect((await as(owner.cookie, stranger, "PUT", { role: "owner" })).status).toBe(409);
		// There is always an owner.
		expect((await as(owner.cookie, mine, "PUT", { role: "member" })).status).toBe(409);
		expect(await roleOf(mate.cookie)).toBe("member");

		expect((await as(owner.cookie, theirs, "PUT", { role: "owner" })).status).toBe(200);
		expect(await roleOf(mate.cookie)).toBe("owner");
		expect((await as(mate.cookie, mine, "PUT", { role: "member" })).status).toBe(200);
		expect(await roleOf(owner.cookie)).toBe("member");
		expect((await as(owner.cookie, theirs, "DELETE")).status).toBe(403);
		expect((await as(mate.cookie, mine, "DELETE")).status).toBe(200);
	});

	it("can rename their workspace", async () => {
		const owner = await join("owner@r.test", "Before");
		const mate = await addMate(owner.cookie, owner.workspace.id, "mate@r.test");
		const path = `/workspaces/${owner.workspace.id}`;
		expect((await as(mate.cookie, path, "PUT", { name: "Mine" })).status).toBe(403);
		expect((await as(owner.cookie, path, "PUT", { name: "  " })).status).toBe(400);
		expect((await as(owner.cookie, path, "PUT", { name: "After" })).status).toBe(200);
		const { workspaces } = await (await as(mate.cookie, "/me")).json<Account>();
		expect(workspaces[0]?.name).toBe("After");
	});

	it("can be appointed by the administrator, whose own place is safe", async () => {
		const owner = await join("gone@p.test", "Papa");
		const mate = await addMate(owner.cookie, owner.workspace.id, "mate@p.test");
		const path = `/admin/workspaces/${owner.workspace.id}/owner`;
		const body = { userId: mate.userId };
		expect((await as(mate.cookie, path, "PUT", body)).status).toBe(404);
		expect((await as(admin, path, "PUT", body)).status).toBe(200);
		expect(await roleOf(mate.cookie)).toBe("owner");

		const helper = await addMate(admin, "main", "helper@p.test");
		await as(admin, `/workspaces/main/members/${helper.userId}`, "PUT", { role: "owner" });
		const { userId } = await (await as(admin, "/me")).json<Account>();
		const place = `/workspaces/main/members/${userId}`;
		expect((await as(helper.cookie, place, "PUT", { role: "member" })).status).toBe(409);
		expect((await as(helper.cookie, place, "DELETE")).status).toBe(409);
	});
});

describe("sign-in links", () => {
	it("work once, and only for people with an account", async () => {
		await join("signin@e.test", "Echo");
		const outbox: Array<Sent> = [];
		const unknown = await as("", "/auth/link", "POST", { email: "nobody@e.test" }, outbox);
		expect(outbox).toHaveLength(0);
		const known = await as("", "/auth/link", "POST", { email: "signin@e.test" }, outbox);
		expect([known.status, await known.text()]).toEqual([unknown.status, await unknown.text()]);
		const token = tokenIn(outbox[0].text);
		// Looking at a link doesn't use it up.
		expect(
			await (await as("", "/auth/inspect", "POST", { kind: "login", token })).json(),
		).toMatchObject({
			email: "signin@e.test",
		});
		const cookie = cookieOf(await as("", "/auth/login", "POST", { token }));
		expect((await as(cookie, "/me")).status).toBe(200);
		expect((await as("", "/auth/login", "POST", { token })).status).toBe(410);
		await as(cookie, "/auth/logout", "POST", {});
		expect((await as(cookie, "/me")).status).toBe(401);
	});

	it("are limited to 5 per hour", async () => {
		await join("many@f.test", "Foxtrot");
		const outbox: Array<Sent> = [];
		for (let i = 0; i < 7; i++) {
			await as("", "/auth/link", "POST", { email: "many@f.test" }, outbox);
		}
		expect(outbox).toHaveLength(5);
	});
});

describe("separation", () => {
	it("hides every project route from other customers", async () => {
		const one = await join("one@g.test", "Golf");
		const two = await join("two@h.test", "Hotel");
		const project = await (await createProject(one.cookie, one.workspace.id)).json<Project>();
		const body = {
			targets: [{ method: "GET", origin: SITE, path: "/" }],
			name: "x",
			origins: [SITE],
		};
		const routes = [
			["GET", "/overview"],
			["GET", "/experiments"],
			["GET", "/snapshot"],
			["GET", "/live"],
			["PUT", ""],
			["DELETE", ""],
			["POST", "/predict"],
			["POST", "/experiments"],
			["POST", "/stop"],
			["POST", "/identify"],
		] as const;
		for (const [method, path] of routes) {
			const response = await as(
				two.cookie,
				`/projects/${project.id}${path}`,
				method,
				method === "GET" ? undefined : body,
			);
			expect([method, path, response.status]).toEqual([method, path, 404]);
		}
		expect((await as(two.cookie, `/workspaces/${one.workspace.id}/team`)).status).toBe(404);
		expect((await createProject(two.cookie, one.workspace.id)).status).toBe(404);
		expect((await as(one.cookie, `/projects/${project.id}/overview`)).status).toBe(200);
	});

	it("keeps administration to the administrator", async () => {
		const { cookie, workspace } = await join("plain@i.test", "India");
		expect((await as(cookie, "/admin")).status).toBe(404);
		expect((await as(cookie, "/admin/invites", "POST", { email: "x@i.test" })).status).toBe(404);
		expect((await as(cookie, `/admin/workspaces/${workspace.id}`, "DELETE")).status).toBe(404);
	});
});

describe("limits", () => {
	it("apply to projects, people and sessions", async () => {
		const { cookie, workspace } = await join("limits@j.test", "Juliet");
		await setLimits(workspace.id, { projects: 1, members: 2, sessions: 1 });
		const project = await (await createProject(cookie, workspace.id)).json<Project>();
		expect((await createProject(cookie, workspace.id)).status).toBe(409);
		const invites = `/workspaces/${workspace.id}/invites`;
		expect((await as(cookie, invites, "POST", { email: "a@j.test" })).status).toBe(201);
		expect((await as(cookie, invites, "POST", { email: "b@j.test" })).status).toBe(409);

		const first = await connect(project.key);
		const socket = first.webSocket!;
		const greeted = new Promise((resolve) => {
			socket.addEventListener("message", resolve, { once: true });
		});
		socket.accept();
		socket.send(
			JSON.stringify({ type: "hello", sessionId: "s1", route: "/", browser: "", label: "" }),
		);
		await greeted;
		expect((await connect(project.key)).status).toBe(429);
	});

	it("stop recording at the daily number of events", async () => {
		const { cookie, workspace } = await join("events@k.test", "Kilo");
		await setLimits(workspace.id, { events: 2 });
		const project = await (await createProject(cookie, workspace.id)).json<Project>();
		const socket = (await connect(project.key)).webSocket!;
		socket.accept();
		socket.send(
			JSON.stringify({ type: "hello", sessionId: "s1", route: "/", browser: "", label: "" }),
		);
		const visit = (id: string) => ({
			k: "visit",
			t: Date.now(),
			visit: id,
			route: "/",
			prev: null,
			exp: null,
		});
		socket.send(JSON.stringify({ type: "events", route: "/", events: [visit("a"), visit("b")] }));
		socket.send(JSON.stringify({ type: "events", route: "/", events: [visit("c")] }));
		await expect
			.poll(async () => (await as(cookie, `/projects/${project.id}/overview`)).json())
			.toMatchObject({ visits: 2, dropped: 1 });

		// More dropped events are counted, but not written each time.
		for (let i = 0; i < 50; i++) {
			socket.send(JSON.stringify({ type: "events", route: "/", events: [visit(`d${i}`)] }));
		}
		await expect
			.poll(async () => (await as(cookie, `/projects/${project.id}/overview`)).json())
			.toMatchObject({ visits: 2, dropped: 51 });
		const saved = await runInDurableObject(
			exports.ProjectRoom.getByName(project.id),
			(_, state) =>
				state.storage.sql.exec<{ dropped: number }>("SELECT dropped FROM usage").one().dropped,
		);
		// Saved at 1, 2, 4 and so on, so that most of it survives when the server sleeps.
		expect(saved).toBe(32);
	});

	it("disconnect a session that floods the server, and no other", async () => {
		const { cookie, workspace } = await join("flood@n.test", "November");
		const project = await (await createProject(cookie, workspace.id)).json<Project>();
		const [flood, calm] = [
			(await connect(project.key)).webSocket!,
			(await connect(project.key)).webSocket!,
		];
		const closed = new Promise<CloseEvent>((resolve) => {
			flood.addEventListener("close", resolve, { once: true });
		});
		let isCalmClosed = false;
		calm.addEventListener("close", () => {
			isCalmClosed = true;
		});
		flood.accept();
		calm.accept();
		const hello = { type: "hello", sessionId: "s1", route: "/", browser: "", label: "" };
		for (let i = 0; i < 100; i++) {
			calm.send(JSON.stringify({ ...hello, sessionId: "calm" }));
		}
		for (let i = 0; i < 150; i++) {
			flood.send(JSON.stringify(hello));
		}
		expect((await closed).code).toBe(1008);
		expect(isCalmClosed).toBe(false);
		await expect.poll(() => exports.ProjectRoom.getByName(project.id).online()).toBe(1);
	});
});

describe("suspending and deleting", () => {
	it("cut off the script and the people", async () => {
		const { cookie, workspace } = await join("gone@l.test", "Lima");
		const project = await (await createProject(cookie, workspace.id)).json<Project>();
		await setLimits(workspace.id, {}, true);
		expect((await connect(project.key)).status).toBe(403);
		expect((await as(cookie, `/projects/${project.id}/overview`)).status).toBe(404);
		await setLimits(workspace.id, {});
		expect((await connect(project.key)).status).toBe(101);

		expect((await as(admin, `/admin/workspaces/${workspace.id}`, "DELETE")).status).toBe(200);
		expect((await connect(project.key)).status).toBe(403);
		expect((await as(cookie, "/me")).status).toBe(401);
		const { workspaces } = await (await as(admin, "/admin")).json<AdminOverview>();
		expect(workspaces.some((w) => w.id === workspace.id)).toBe(false);
		expect((await as(admin, "/admin/workspaces/main", "DELETE")).status).toBe(409);
	});

	it("remove a project with its history", async () => {
		const { cookie, workspace } = await join("project@m.test", "Mike");
		const project = await (await createProject(cookie, workspace.id)).json<Project>();
		expect((await as(cookie, `/projects/${project.id}`, "DELETE")).status).toBe(200);
		expect((await connect(project.key)).status).toBe(403);
		expect((await as(cookie, `/projects/${project.id}/overview`)).status).toBe(404);
	});
});

describe("cleaning up", () => {
	it("deletes email addresses that are no longer needed", async () => {
		const registry = exports.Registry.getByName("cleanup");
		await runInDurableObject(registry, async (instance: Registry, state) => {
			const later = Date.now() + 8 * 86_400_000;
			instance.invite("expired@n.test", null, "a");
			instance.invite("joined@n.test", null, "b");
			instance.acceptInvite("b", "November", null, "session");
			const count = (table: string) =>
				state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
			instance.cleanUp(Date.now());
			expect([count("invites"), count("users")]).toEqual([2, 2]);
			instance.cleanUp(later);
			expect([count("invites"), count("users")]).toEqual([0, 2]);
			const { workspaces } = instance.account("session")!;
			// Someone who is in no workspace any more is forgotten.
			state.storage.sql.exec("DELETE FROM members WHERE workspace_id = ?", workspaces[0].id);
			instance.cleanUp(later);
			expect([count("users"), count("sessions")]).toEqual([1, 0]);
			expect(await state.storage.getAlarm()).not.toBeNull();
		});
	});
});

describe("upgrading", () => {
	it("gives projects from before accounts existed to the administrator", async () => {
		const registry = exports.Registry.getByName("upgrade");
		await runInDurableObject(registry, (_, state) => {
			const { sql } = state.storage;
			for (const table of [
				"projects",
				"users",
				"workspaces",
				"members",
				"invites",
				"logins",
				"sessions",
			]) {
				sql.exec(`DROP TABLE ${table}`);
			}
			sql.exec(`CREATE TABLE projects (
				id TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE,
				origins TEXT NOT NULL, created_at INTEGER NOT NULL
			)`);
			sql.exec("INSERT INTO projects VALUES ('p1', 'Old', 'pk_old', ?, 1)", JSON.stringify([SITE]));
			// Starting twice must be safe, because every restart runs this again.
			const first = new Registry(state, env);
			expect(first.projectsOf("main")).toHaveLength(1);
			const upgraded = new Registry(state, env);
			upgraded.signInAdmin("hash");
			expect(upgraded.account("hash")?.workspaces).toMatchObject([
				{ id: "main", limits: { projects: null }, projects: [{ id: "p1", key: "pk_old" }] },
			]);
			expect(upgraded.connection("pk_old")?.project.id).toBe("p1");
		});
	});
});

it("keeps viewer invitations read-only and restricts audit history to owners", async () => {
	const { workspace, cookie } = await join("owner@view.test", "View");
	const project = await (await createProject(cookie, workspace.id)).json<Project>();
	const base = "/workspaces/" + workspace.id;
	const invite = await (
		await as(cookie, base + "/invites", "POST", { email: "read@view.test", viewer: true })
	).json<{ link: string }>();
	const viewer = cookieOf(await as("", "/auth/accept", "POST", { token: tokenIn(invite.link) }));
	expect((await (await as(viewer, "/me")).json<Account>()).workspaces[0].role).toBe("viewer");
	const path = "/projects/" + project.id;
	expect((await as(viewer, path + "/overview")).status).toBe(200);
	expect((await as(viewer, path + "/stop", "POST", {})).status).toBe(403);
	expect((await as(viewer, path + "/tokens", "POST", { name: "CI" })).status).toBe(403);
	expect((await as(viewer, base + "/audit")).status).toBe(404);
	expect(await (await as(cookie, base + "/audit")).json()).toMatchObject([
		{ action: "POST invites" },
		{ action: "POST projects" },
	]);
});

describe("use of the app", () => {
	const DAY = 86_400_000;
	const usage = async () => (await (await as(admin, "/admin")).json<AdminOverview>()).usage;
	const see = async (cookie: string, workspace: string, page: string) =>
		(await as(cookie, "/seen", "POST", { workspace, page })).status;

	it("shows the administrator who was active, and page totals", async () => {
		const { cookie, account, workspace } = await join("active@u.test", "Uniform");
		const idle = await join("idle@u.test", "Idle");
		const before = await usage();
		const views = (u: typeof before, page: string) =>
			u.pages.find((p) => p.page === page)?.views ?? 0;
		expect(await see(cookie, workspace.id, "outages")).toBe(200);
		expect(await see(cookie, workspace.id, "outages")).toBe(200);
		expect(await see(cookie, workspace.id, "team")).toBe(200);
		const after = await usage();
		expect(after.active.day).toBe(before.active.day + 1);
		expect(views(after, "outages")).toBe(views(before, "outages") + 2);
		expect(views(after, "team")).toBe(views(before, "team") + 1);
		const person = (id: string) => after.people.find((p) => p.userId === id);
		expect(person(account.userId)).toMatchObject({
			email: "active@u.test",
			workspace: "Uniform",
			lastDay: after.today,
			days: 1,
		});
		expect(person(idle.account.userId)).toMatchObject({ lastDay: null, days: 0 });
	});

	it("isn't counted for the administrator, other workspaces or unknown pages", async () => {
		const [mine, other] = [await join("mine@u.test", "Mine"), await join("other@u.test", "Other")];
		const before = await usage();
		expect(await see(admin, "main", "outages")).toBe(200);
		expect(await see(mine.cookie, other.workspace.id, "outages")).toBe(400);
		expect(await see(mine.cookie, mine.workspace.id, "<script>")).toBe(400);
		expect(await see("", mine.workspace.id, "outages")).toBe(401);
		expect(await usage()).toEqual(before);
		// Only the administrator can read it.
		expect((await as(mine.cookie, "/admin")).status).toBe(404);
	});

	it("counts each person once, and forgets them after 30 days or when they leave", async () => {
		await runInDurableObject(
			exports.Registry.getByName("usage"),
			async (instance: Registry, state) => {
				const now = Date.now();
				for (const name of ["a", "b"]) {
					instance.invite(`${name}@u.test`, null, `invite-${name}`);
					instance.acceptInvite(`invite-${name}`, name, null, `session-${name}`);
				}
				const [a, b] = ["session-a", "session-b"].map((s) => instance.account(s)!);
				const space = a.workspaces[0].id;
				instance.seen(a.userId, space, "outages", now);
				instance.seen(a.userId, space, "outages", now - 6 * DAY);
				instance.seen(a.userId, space, "usage", now - 7 * DAY);
				instance.seen(b.userId, b.workspaces[0].id, "outages", now - 29 * DAY);
				instance.seen(b.userId, b.workspaces[0].id, "outages", now - 30 * DAY);
				const { active, days, people, pages, today } = instance.usage(now);
				expect(active).toEqual({ day: 1, week: 1, month: 2 });
				expect(days.map((d) => today - d.day)).toEqual([29, 7, 6, 0]);
				expect(people.map((p) => [p.email, today - p.lastDay!, p.days])).toEqual([
					["a@u.test", 0, 3],
					["b@u.test", 29, 1],
				]);
				expect(pages).toEqual([
					{ page: "outages", views: 3 },
					{ page: "usage", views: 1 },
				]);

				const count = (table: string) =>
					state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
				instance.cleanUp(now);
				expect([count("activity"), count("page_views")]).toEqual([4, 4]);
				instance.deleteWorkspace(space);
				expect(count("activity")).toBe(1);
				instance.cleanUp(now + 30 * DAY);
				expect([count("activity"), count("page_views")]).toEqual([0, 0]);
			},
		);
	});
});
