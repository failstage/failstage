import { countAction } from "./worker/counts.ts";
import { APP_PAGES } from "./shared/protocol.ts";
import type { Account, Project, PublicConfig, Workspace } from "./shared/protocol.ts";
import {
	hashToken,
	isAdminToken,
	isHttps,
	newToken,
	readSession,
	sessionCookie,
} from "./worker/auth.ts";
import { demoApi } from "./worker/demo-api.ts";
import { canSendEmail, inviteEmail, sendEmail, signInEmail } from "./worker/email.ts";
import {
	InvalidInput,
	parseCollected,
	parseEmail,
	parseFailures,
	parseLabel,
	parseLimits,
	parseNewWorkspaceName,
	parseProject,
	parseRole,
	parseSettings,
	parseStart,
	parseTokenName,
	parseWorkspaceName,
} from "./worker/validate.ts";

export { ProjectRoom } from "./worker/project-room.ts";
export { Registry } from "./worker/registry.ts";

/** The key in demo/index.html. It exists only outside production. */
const DEMO_KEY = "pk_demo";

interface Call {
	request: Request;
	url: URL;
	env: Env;
	ctx: ExecutionContext;
	access?: { actor: string; expires: number };
}

function fail(status: number, error: string): Response {
	return Response.json({ error }, { status });
}

/** For whoever runs the server. People are named by id, never by address. */
function logSecurity(event: string, details: Record<string, string | null> = {}): void {
	console.warn({ message: "Security event", event, ...details });
}

const notFound = () => fail(404, "Not found.");
const done = () => Response.json({ ok: true });

function upgradeRequired(request: Request): Response | null {
	return request.headers.get("upgrade") === "websocket" ? null : fail(426, "Expected a WebSocket.");
}

/**
 * Compares hosts and not whole origins. Behind a proxy that handles HTTPS, the
 * browser's origin starts with https:// while this request's URL doesn't.
 */
function isSameHost(request: Request, url: URL): boolean {
	const origin = request.headers.get("origin") ?? "";
	return URL.canParse(origin) && new URL(origin).host === url.host;
}

const registryOf = (ctx: ExecutionContext) => ctx.exports.Registry.getByName("main");
const roomOf = (ctx: ExecutionContext, id: string) => ctx.exports.ProjectRoom.getByName(id);

/** A page connects here with its public project key. */
async function connectSdk({ request, url, ctx }: Call): Promise<Response> {
	const found = await registryOf(ctx).connection(url.searchParams.get("key") ?? "");
	const origin = request.headers.get("origin") ?? "";
	// Listing origins keeps a copied script tag from working anywhere else,
	// such as in production.
	if (!found?.project.origins.includes(origin)) {
		return fail(403, "Unknown key or origin.");
	}
	const { limits, siblings, project } = found;
	if (limits.sessions !== null) {
		const online = await Promise.all(siblings.map((id) => roomOf(ctx, id).online()));
		if (online.reduce((sum, n) => sum + n, 0) >= limits.sessions) {
			return fail(429, "This workspace has reached its limit of online sessions.");
		}
	}
	const target = new URL(request.url);
	target.search = `?role=sdk${limits.events === null ? "" : `&events=${limits.events}`}`;
	return roomOf(ctx, project.id).fetch(new Request(target, request));
}

const MAX_COLLECTED = 500_000;
const MAX_BODY = 1_000_000;
class BodyTooLarge extends Error {}
async function limitedBody(request: Request, limit: number) {
	const reader = (request.body as ReadableStream<Uint8Array> | null)?.getReader();
	if (!reader) {
		return new Uint8Array();
	}
	const chunks: Array<Uint8Array> = [];
	let size = 0;
	while (true) {
		const next = await reader.read();
		if (next.done) {
			break;
		}
		size += next.value.byteLength;
		if (size > limit) {
			void reader.cancel();
			throw new BodyTooLarge();
		}
		chunks.push(next.value);
	}
	const result = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.length;
	}
	return result;
}

/** A customer's server reports the requests it made for a session here. */
async function collect({ request, url, ctx }: Call): Promise<Response> {
	if (request.method !== "POST") {
		return fail(405, "Expected a POST request.");
	}
	const found = await registryOf(ctx).connection(url.searchParams.get("key") ?? "");
	if (!found?.project.origins.includes(request.headers.get("origin") ?? "")) {
		return fail(403, "Unknown key or origin.");
	}
	if (Number(request.headers.get("content-length") ?? 0) > MAX_COLLECTED) {
		return fail(413, "Send fewer events at once.");
	}
	if (url.pathname === "/assignment") {
		const raw = new TextDecoder().decode(await limitedBody(request, 2048));
		const body = JSON.parse(raw) as {
			sessionId?: unknown;
			experimentId?: unknown;
			label?: unknown;
		};
		if (
			typeof body?.sessionId !== "string" ||
			body.sessionId.length > 40 ||
			typeof body.experimentId !== "string"
		) {
			return fail(400, "Invalid assignment.");
		}
		const plan = await roomOf(ctx, found.project.id).assignment(
			body.sessionId,
			request.headers.get("origin")!,
			body.experimentId,
			typeof body.label === "string" ? body.label : "",
		);
		return Response.json(plan, { headers: { "cache-control": "no-store" } });
	}
	const { sessionId, events } = parseCollected(
		new TextDecoder().decode(await limitedBody(request, MAX_COLLECTED)),
		Date.now(),
	);
	await roomOf(ctx, found.project.id).collect(sessionId, events, found.limits.events);
	return done();
}

/** Links carry their token after `#`, which browsers never send to a server. */
function linkTo({ request, url, env }: Call, kind: "login" | "invite", token: string): string {
	if (env.PUBLIC_ORIGIN) {
		return env.PUBLIC_ORIGIN + "/#" + kind + "=" + token;
	}
	// Programs can put anything in the Origin header, so only its host was checked.
	const https = isHttps(request) || request.headers.get("origin")?.startsWith("https:");
	return `${https ? "https" : "http"}://${url.host}/#${kind}=${token}`;
}

/** Everything that works without being signed in. */
async function publicApi(call: Call, route: string): Promise<Response | null> {
	const { request, env, ctx } = call;
	const registry = registryOf(ctx);
	const signedIn = (token: string) =>
		Response.json({ ok: true }, { headers: { "set-cookie": sessionCookie(request, token) } });
	switch (route) {
		case "GET /config":
			return Response.json({
				email: canSendEmail(env),
				termsUrl: env.TERMS_URL ?? null,
				privacyUrl: env.PRIVACY_URL ?? null,
			} satisfies PublicConfig);
		case "POST /auth/admin": {
			const { token } = await request.json<{ token?: unknown }>();
			// Our HTTPS proxy overwrites this header. Direct local installs share a counter.
			const address = request.headers.get("cf-connecting-ip") ?? "self-hosted";
			if (address && (await registry.isBlocked(address))) {
				return fail(429, "Too many wrong tokens. Try again in 15 minutes.");
			}
			if (!(await isAdminToken(String(token ?? ""), env.ADMIN_TOKEN))) {
				logSecurity("admin-sign-in-failed");
				if (address) {
					await registry.recordFailure(address);
				}
				return fail(401, "That access token isn't right.");
			}
			const session = newToken();
			await registry.signInAdmin(await hashToken(session));
			logSecurity("admin-signed-in");
			return signedIn(session);
		}
		case "POST /auth/link": {
			const email = parseEmail((await request.json<{ email?: unknown }>()).email);
			// Runs after the response, so neither its text nor its timing reveals
			// whether the address has an account.
			ctx.waitUntil(
				(async () => {
					const token = newToken();
					if (canSendEmail(env) && (await registry.startLogin(email, await hashToken(token)))) {
						await sendEmail(env, email, signInEmail(linkTo(call, "login", token)));
					}
				})(),
			);
			return done();
		}
		case "POST /auth/inspect": {
			const { kind, token } = await request.json<{ kind?: unknown; token?: unknown }>();
			const hash = await hashToken(String(token ?? ""));
			const info =
				kind === "login" ? await registry.inspectLogin(hash) : await registry.inspectInvite(hash);
			return info ? Response.json(info) : fail(410, "This link has expired or was already used.");
		}
		case "POST /auth/login": {
			const { token } = await request.json<{ token?: unknown }>();
			const session = newToken();
			const ok = await registry.confirmLogin(
				await hashToken(String(token ?? "")),
				await hashToken(session),
			);
			return ok ? signedIn(session) : fail(410, "This link has expired or was already used.");
		}
		case "POST /auth/accept": {
			const body = await request.json<{ token?: unknown; workspaceName?: unknown }>();
			const current = await readSession(request);
			const account = current ? await registry.account(current) : null;
			const session = newToken();
			const result = await registry.acceptInvite(
				await hashToken(String(body.token ?? "")),
				parseWorkspaceName(body.workspaceName),
				account?.userId ?? null,
				await hashToken(session),
			);
			if ("error" in result) {
				return fail(409, result.error);
			}
			if (result.newSession) {
				countAction(request, env.APP_COUNTS, ctx, "signup");
			}
			return result.newSession ? signedIn(session) : done();
		}
		case "POST /auth/logout": {
			const current = await readSession(request);
			if (current) {
				const account = await registry.account(current);
				await registry.signOut(current);
				// Open cockpits must prove again that they are signed in.
				const projects = account?.workspaces.flatMap((w) => w.projects) ?? [];
				await Promise.all(projects.map((p) => roomOf(ctx, p.id).closeCockpits()));
			}
			return signedIn("");
		}
		default:
			return null;
	}
}

/**
 * Creates and emails an invitation. The link is returned only if `showLink` is
 * set or no email could be sent, so that someone can pass it on.
 */
async function invite(
	call: Call,
	workspaceId: string | null,
	showLink: boolean,
): Promise<Response> {
	const { request, env, ctx } = call;
	const body = await request.json<{ email?: unknown; viewer?: boolean }>();
	const email = parseEmail(body.email);
	const token = newToken();
	const result = await registryOf(ctx).invite(
		email,
		workspaceId,
		await hashToken(token),
		body.viewer === true,
	);
	if ("error" in result) {
		return fail(409, result.error);
	}
	const link = linkTo(call, "invite", token);
	const emailed = await sendEmail(env, email, inviteEmail(link));
	if (!emailed && !showLink && canSendEmail(env)) {
		await registryOf(ctx).revokeInvite(result.id, workspaceId);
		return fail(502, "The invitation couldn't be emailed. Check the address and try again.");
	}
	return Response.json({ emailed, link: showLink || !emailed ? link : null }, { status: 201 });
}

async function adminApi(call: Call, route: string): Promise<Response> {
	const { request, ctx } = call;
	const registry = registryOf(ctx);
	const [, , section = "", id = "", action = ""] = route.split(" ")[1].split("/");
	const closeAll = async () => {
		const projects = await registry.projectsOf(id);
		await Promise.all(projects.map((p) => roomOf(ctx, p.id).closeAll()));
	};
	if (request.method !== "GET") {
		logSecurity("admin-change", { action: `${request.method} ${section}`, id: id || null });
	}
	switch (`${request.method} ${section}${id ? "/:id" : ""}${action ? `/${action}` : ""}`) {
		case "GET ":
			return Response.json(await registry.adminOverview());
		case "POST invites":
			return invite(call, null, true);
		case "DELETE invites/:id":
			await registry.revokeInvite(id, null);
			return done();
		case "PUT workspaces/:id": {
			const body = await request.json<{ limits?: unknown; suspended?: unknown }>();
			const failure = await registry.updateWorkspace(
				id,
				parseLimits(body.limits),
				body.suspended === true,
			);
			if (failure) {
				return fail(409, failure.error);
			}
			// Everyone reconnects, which applies the new limits.
			await closeAll();
			return done();
		}
		case "PUT workspaces/:id/owner": {
			// For when the only owner has left the customer's company.
			const { userId } = await request.json<{ userId?: unknown }>();
			const failure = await registry.setRole(id, String(userId), "owner");
			return failure ? fail(409, failure.error) : done();
		}
		case "DELETE workspaces/:id": {
			const projects = await registry.projectsOf(id);
			const failure = await registry.deleteWorkspace(id);
			if (failure) {
				return fail(409, failure.error);
			}
			await Promise.all(projects.map((p) => roomOf(ctx, p.id).destroy()));
			return done();
		}
		case "POST users/:id/link": {
			// For servers that can't send email.
			const email = await registry.emailOf(id);
			const token = newToken();
			if (!email || !(await registry.startLogin(email, await hashToken(token)))) {
				return fail(409, "No link was created. A person can have 5 links per hour.");
			}
			return Response.json({ link: linkTo(call, "login", token) });
		}
		default:
			return notFound();
	}
}

async function workspaceApi(
	call: Call,
	workspace: Workspace,
	rest: Array<string>,
): Promise<Response> {
	const { request, ctx } = call;
	const registry = registryOf(ctx);
	const [section = "", id = ""] = rest;
	const isOwner = workspace.role === "owner";
	if (workspace.role === "viewer" && request.method !== "GET") {
		return fail(403, "Viewers have read-only access.");
	}
	switch (`${request.method} ${section}${id ? "/:id" : ""}`) {
		case "POST projects": {
			const { name, origins } = parseProject(await request.json());
			const result = await registry.createProject(workspace.id, name, origins);
			if (!("error" in result)) {
				countAction(request, call.env.APP_COUNTS, ctx, "project_created");
			}
			return Response.json(result, { status: "error" in result ? 409 : 201 });
		}
		case "PUT ":
			if (!isOwner) {
				return fail(403, "Only an owner can rename a workspace.");
			}
			await registry.renameWorkspace(workspace.id, parseNewWorkspaceName(await request.json()));
			return done();
		case "GET audit":
			return isOwner ? Response.json(await registry.audit(workspace.id)) : notFound();
		case "GET team":
			return Response.json(await registry.team(workspace.id));
		case "POST invites":
			return isOwner
				? invite(call, workspace.id, false)
				: fail(403, "Only an owner can invite people.");
		case "DELETE invites/:id":
			if (!isOwner) {
				return fail(403, "Only an owner can cancel invitations.");
			}
			await registry.revokeInvite(id, workspace.id);
			return done();
		case "PUT members/:id": {
			if (!isOwner) {
				return fail(403, "Only an owner can change what others may do.");
			}
			const role = parseRole(await request.json());
			const failure = await registry.setRole(workspace.id, id, role);
			if (failure) {
				return fail(409, failure.error);
			}
			await Promise.all(workspace.projects.map((p) => roomOf(ctx, p.id).closeCockpits()));
			logSecurity("role-changed", { workspace: workspace.id, user: id, role });
			return done();
		}
		case "DELETE members/:id": {
			if (!isOwner) {
				return fail(403, "Only an owner can remove people.");
			}
			const failure = await registry.removeMember(workspace.id, id);
			if (failure) {
				return fail(409, failure.error);
			}
			logSecurity("member-removed", { workspace: workspace.id, user: id });
			await Promise.all(workspace.projects.map((p) => roomOf(ctx, p.id).closeCockpits()));
			return done();
		}
		default:
			return notFound();
	}
}

/** What only a person may do, and not a program with an access token. */
async function projectAdminApi(
	call: Call,
	project: Project,
	rest: Array<string>,
	{ userId, isOwner }: { userId: string; isOwner: boolean },
): Promise<Response | null> {
	const { request, ctx } = call;
	const registry = registryOf(ctx);
	const room = roomOf(ctx, project.id);
	const [section = "", id = ""] = rest;
	if (section === "tokens" && !isOwner) {
		return fail(403, "Only owners can manage access tokens.");
	}
	switch (`${request.method} ${section}${id ? "/:id" : ""}`) {
		case "PUT ": {
			const { name, origins } = parseProject(await request.json());
			const changed = JSON.stringify(origins) !== JSON.stringify(project.origins);
			if (changed && !isOwner) {
				return fail(403, "Only owners can change allowed origins.");
			}
			const updated = await registry.updateProject(project.id, name, origins);
			if (changed) {
				await room.limitOrigins(origins);
			}
			return Response.json(updated);
		}
		case "DELETE ":
			if (!isOwner) {
				return fail(403, "Only an owner can delete a project.");
			}
			await registry.deleteProject(project.id);
			logSecurity("project-deleted", { project: project.id, user: userId });
			await room.destroy();
			return done();
		case "DELETE pictures":
			if (!isOwner) {
				return fail(403, "Only owners can clear pictures.");
			}
			await room.clearPictures();
			return done();
		case "PUT settings":
			return Response.json(await room.updateSettings(parseSettings(await request.json())));
		case "GET tokens":
			return Response.json(await registry.tokens(project.id));
		case "POST tokens": {
			const body = await request.json<{ days?: number; rotate?: string }>();
			const name = parseTokenName(body);
			const token = `fs_${newToken()}`;
			const created = await registry.createToken(
				project.id,
				name,
				await hashToken(token),
				userId,
				body.days,
				body.rotate,
			);
			if ("error" in created) {
				return fail(409, created.error);
			}
			if (body.rotate) {
				await room.closeCockpits("token " + body.rotate);
			}
			logSecurity("token-created", { project: project.id, user: userId, token: created.id });
			return Response.json({ ...created, token }, { status: 201 });
		}
		case "DELETE tokens/:id":
			await registry.deleteToken(project.id, id);
			await room.closeCockpits("token " + id);
			logSecurity("token-deleted", { project: project.id, user: userId, token: id });
			return done();
		default:
			return null;
	}
}

async function projectApi(call: Call, project: Project, rest: Array<string>): Promise<Response> {
	const { request, url, ctx } = call;
	const room = roomOf(ctx, project.id);
	const [section, id] = rest;
	if (request.method === "GET" && section === "experiments" && id) {
		const experiment = await room.experiment(id);
		return experiment ? Response.json(experiment) : notFound();
	}
	switch (`${request.method} ${rest.join("/")}`) {
		case "GET ":
			return Response.json(project);
		case "GET settings":
			return Response.json(await room.settings());
		case "POST baseline": {
			const { label } = await request.json<{ label?: unknown }>();
			await room.expectBaseline(parseLabel(label));
			return done();
		}
		case "GET live": {
			const target = new URL(request.url);
			target.search = new URLSearchParams({
				role: "cockpit",
				actor: call.access!.actor,
				expires: String(call.access!.expires),
			}).toString();
			return upgradeRequired(request) ?? room.fetch(new Request(target, request));
		}
		case "GET overview":
			return Response.json(await room.overview());
		case "POST predict": {
			return Response.json(await room.predict(parseFailures(await request.json())));
		}
		case "GET experiments":
			return Response.json(
				await room.listExperiments(
					url.searchParams.get("scenario"),
					url.searchParams.get("branch"),
					Math.min(
						1_000_000,
						Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0),
					),
				),
			);
		case "POST experiments": {
			const started = await room.start(parseStart(await request.json()));
			return Response.json(started, { status: "error" in started ? 409 : 201 });
		}
		case "POST stop": {
			const { id } = await request.json<{ id?: unknown }>();
			await room.stop(typeof id === "string" ? id : null);
			return done();
		}
		case "POST identify": {
			const { sessionId } = await request.json<{ sessionId?: unknown }>();
			await room.identify(String(sessionId));
			return done();
		}
		case "GET snapshot": {
			const { searchParams: q } = url;
			const found = await room.snapshot(
				q.get("experiment") ?? "",
				q.get("route") ?? "",
				q.get("phase") ?? "",
			);
			return found ? Response.json(found) : fail(404, "No picture was captured.");
		}
		default:
			return notFound();
	}
}

async function audited(
	call: Call,
	workspace: string,
	action: string,
	detail: string,
	response: Response,
) {
	if (response.ok && call.request.method !== "GET" && action !== "predict") {
		await registryOf(call.ctx).record(
			workspace,
			call.access!.actor,
			call.request.method + " " + action,
			detail,
		);
	}
	return response;
}
async function signedInApi(call: Call, account: Account, route: string): Promise<Response> {
	if (route === "GET /me") {
		return Response.json(account);
	}
	if (route === "POST /seen") {
		const body = await call.request.json<{ workspace?: unknown; page?: unknown }>();
		const workspace = account.workspaces.find((w) => w.id === body.workspace && !w.suspended);
		const page = APP_PAGES.find((p) => p === body.page);
		if (!workspace || !page) {
			return fail(400, "Unknown workspace or page.");
		}
		// The administrator runs the server, and would only blur how customers use it.
		if (!account.isAdmin) {
			await registryOf(call.ctx).seen(account.userId, workspace.id, page);
		}
		return done();
	}
	const [, section, id = "", ...rest] = route.split(" ")[1].split("/");
	if (section === "admin") {
		return account.isAdmin ? adminApi(call, route) : notFound();
	}
	// Anything outside the account's own workspaces looks as if it didn't exist.
	const workspaces = account.workspaces.filter((w) => !w.suspended);
	if (section === "workspaces") {
		const workspace = workspaces.find((w) => w.id === id);
		return workspace
			? audited(
					call,
					id,
					rest[0] || "workspace",
					rest[1] ?? "",
					await workspaceApi(call, workspace, rest),
				)
			: notFound();
	}
	if (section === "projects") {
		const workspace = workspaces.find((w) => w.projects.some((p) => p.id === id));
		const project = workspace?.projects.find((p) => p.id === id);
		if (!workspace || !project) {
			return notFound();
		}
		if (
			workspace.role === "viewer" &&
			call.request.method !== "GET" &&
			route !== "POST /projects/" + project.id + "/predict"
		) {
			return fail(403, "Viewers have read-only access.");
		}
		const person = { userId: account.userId, isOwner: workspace.role === "owner" };
		return audited(
			call,
			workspace.id,
			rest[0] || "project",
			project.name + " " + (rest[1] ?? ""),
			(await projectAdminApi(call, project, rest, person)) ??
				(await projectApi(call, project, rest)),
		);
	}
	return notFound();
}

/** For programs, such as CI. A token reaches its own project only. */
async function tokenApi(call: Call, token: string): Promise<Response> {
	const access = await registryOf(call.ctx).tokenAccess(await hashToken(token));
	if (!access) {
		logSecurity("token-rejected");
		return fail(401, "That access token isn't valid.");
	}
	const { project } = access;
	call.access = { actor: "token " + access.id, expires: access.expires ?? Number.MAX_SAFE_INTEGER };
	const [, section, id, ...rest] = call.url.pathname.slice("/api".length).split("/");
	return section === "projects" && (id === "current" || id === project.id)
		? audited(
				call,
				access.workspace,
				rest[0] || "project",
				project.name,
				await projectApi(call, project, rest),
			)
		: notFound();
}

async function api(call: Call): Promise<Response> {
	const { request, url, env, ctx } = call;
	const route = `${request.method} ${url.pathname.slice("/api".length)}`;
	// Browsers never add this header by themselves, so other sites can't misuse it.
	const bearer = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
	if (bearer) {
		return tokenApi(call, bearer);
	}
	const changes = request.method !== "GET" || request.headers.has("upgrade");
	if (
		changes &&
		(env.PUBLIC_ORIGIN
			? request.headers.get("origin") !== env.PUBLIC_ORIGIN
			: !isSameHost(request, url))
	) {
		return fail(403, "Wrong origin.");
	}
	const response = await publicApi(call, route);
	if (response) {
		return response;
	}
	const session = await readSession(request);
	if (session && env.DEMO === "on" && route === "GET /me") {
		await registryOf(ctx).ensureDemo(DEMO_KEY, url.origin);
	}
	const account = session ? await registryOf(ctx).account(session) : null;
	if (account && session) {
		call.access = {
			actor: account.userId,
			expires: request.headers.has("upgrade") ? await registryOf(ctx).sessionExpiry(session) : 0,
		};
	}
	return account ? signedInApi(call, account, route) : fail(401, "Sign in first.");
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const url = new URL(request.url);
		const call: Call = { request, url, env, ctx };
		if (env.PUBLIC_ORIGIN && url.host !== new URL(env.PUBLIC_ORIGIN).host) {
			return fail(403, "Wrong host.");
		}
		try {
			if (
				(url.pathname === "/connect" ||
					url.pathname === "/collect" ||
					url.pathname === "/assignment") &&
				!(await registryOf(ctx).allowIngestion(request.headers.get("cf-connecting-ip") || "local"))
			) {
				return fail(429, "Too many requests. Retry in a minute.");
			}
			if (url.pathname === "/connect") {
				return upgradeRequired(request) ?? (await connectSdk(call));
			}
			if (url.pathname === "/collect" || url.pathname === "/assignment") {
				return await collect(call);
			}
			if (url.pathname.startsWith("/demo-api/")) {
				return env.DEMO === "on"
					? await demoApi(url.pathname.slice("/demo-api".length))
					: notFound();
			}
			if (!url.pathname.startsWith("/api/")) {
				return notFound();
			}
			if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) {
				return fail(413, "That is too much data for one request.");
			}
			if (request.body) {
				call.request = new Request(request.url, {
					method: request.method,
					headers: request.headers,
					body: await limitedBody(request, MAX_BODY),
				});
			}
			const response = await api(call);
			if (response.status !== 101) {
				// Answers can contain sign-in links and tokens.
				response.headers.set("cache-control", "no-store");
				response.headers.set("x-content-type-options", "nosniff");
			}
			return response;
		} catch (error) {
			if (error instanceof BodyTooLarge) {
				return fail(413, "Request too large.");
			}
			if (error instanceof InvalidInput) {
				return fail(400, error.message);
			}
			if (error instanceof SyntaxError) {
				return fail(400, "The request isn't valid JSON.");
			}
			console.error({ message: "Request failed", path: url.pathname, error: String(error) });
			return fail(500, "Something went wrong on the server.");
		}
	},
} satisfies ExportedHandler<Env>;
