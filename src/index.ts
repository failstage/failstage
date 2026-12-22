import { isSignedIn, signIn } from "./worker/auth.ts";
import { demoApi } from "./worker/demo-api.ts";
import { InvalidInput, parseProject, parseStart, parseTargets } from "./worker/validate.ts";

export { ProjectRoom } from "./worker/project-room.ts";
export { Registry } from "./worker/registry.ts";

/** The key in web/demo/index.html. It exists only outside production. */
const DEMO_KEY = "pk_demo";

function fail(status: number, error: string): Response {
	return Response.json({ error }, { status });
}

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

/** A page connects here with its public project key. */
async function connectSdk(
	request: Request,
	url: URL,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	const key = url.searchParams.get("key") ?? "";
	const project = await ctx.exports.Registry.getByName("main").byKey(key);
	const origin = request.headers.get("origin") ?? "";
	// Listing origins keeps a copied script tag from working anywhere else,
	// such as in production.
	if (!project?.origins.includes(origin)) {
		return fail(403, "Unknown key or origin.");
	}
	const target = new URL(request.url);
	target.search = "?role=sdk";
	return ctx.exports.ProjectRoom.getByName(project.id).fetch(new Request(target, request));
}

async function api(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const { method } = request;
	const route = `${method} ${url.pathname.slice("/api".length)}`;
	const changes = method !== "GET" || request.headers.has("upgrade");
	if (changes && !isSameHost(request, url)) {
		return fail(403, "Wrong origin.");
	}

	if (route === "POST /login") {
		const { token } = await request.json<{ token?: unknown }>();
		const cookie = await signIn(request, String(token ?? ""), env.ADMIN_TOKEN);
		if (!cookie) {
			return fail(401, "That access token isn't right.");
		}
		return Response.json({ ok: true }, { headers: { "set-cookie": cookie } });
	}
	if (!(await isSignedIn(request, env.ADMIN_TOKEN))) {
		return fail(401, "Sign in first.");
	}

	const registry = ctx.exports.Registry.getByName("main");
	if (route === "GET /projects") {
		if (env.DEMO === "on") {
			await registry.create("Demo shop", [url.origin], DEMO_KEY);
		}
		return Response.json(await registry.list());
	}
	if (route === "POST /projects") {
		const { name, origins } = parseProject(await request.json());
		return Response.json(await registry.create(name, origins), { status: 201 });
	}

	const [, , , projectId = "", ...rest] = url.pathname.split("/");
	if (!url.pathname.startsWith("/api/projects/")) {
		return fail(404, "Not found.");
	}
	const project = await registry.byId(projectId);
	if (!project) {
		return fail(404, "No such project.");
	}
	const room = ctx.exports.ProjectRoom.getByName(project.id);
	switch (`${method} ${rest.join("/")}`) {
		case "PUT ": {
			const { name, origins } = parseProject(await request.json());
			return Response.json(await registry.update(project.id, name, origins));
		}
		case "GET live": {
			const target = new URL(request.url);
			target.search = "?role=cockpit";
			return upgradeRequired(request) ?? room.fetch(new Request(target, request));
		}
		case "GET overview":
			return Response.json(await room.overview());
		case "POST predict": {
			const { targets } = await request.json<{ targets?: unknown }>();
			return Response.json(await room.predict(parseTargets(targets)));
		}
		case "GET experiments":
			return Response.json(await room.listExperiments());
		case "POST experiments": {
			const started = await room.start(parseStart(await request.json()));
			return Response.json(started, { status: "error" in started ? 409 : 201 });
		}
		case "POST stop": {
			const { id } = await request.json<{ id?: unknown }>();
			await room.stop(typeof id === "string" ? id : null);
			return Response.json({ ok: true });
		}
		case "POST identify": {
			const { sessionId } = await request.json<{ sessionId?: unknown }>();
			await room.identify(String(sessionId));
			return Response.json({ ok: true });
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
			return fail(404, "Not found.");
	}
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const url = new URL(request.url);
		try {
			if (url.pathname === "/connect") {
				return upgradeRequired(request) ?? (await connectSdk(request, url, env, ctx));
			}
			if (url.pathname.startsWith("/demo-api/")) {
				if (env.DEMO !== "on") {
					return fail(404, "Not found.");
				}
				return await demoApi(url.pathname.slice("/demo-api".length));
			}
			if (url.pathname.startsWith("/api/")) {
				return await api(request, url, env, ctx);
			}
			return fail(404, "Not found.");
		} catch (error) {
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
