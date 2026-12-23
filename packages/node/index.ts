// SPDX-License-Identifier: MIT
import { AsyncLocalStorage } from "node:async_hooks";
import { Server as HttpServer } from "node:http";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { Server as HttpsServer } from "node:https";
import { graphqlOperation } from "../../src/shared/graphql.ts";
import { matchesTarget, normalizePath } from "../../src/shared/paths.ts";
import { FAULT_TYPES } from "../../src/shared/protocol.ts";
import type { Fault, Target, TelemetryEvent } from "../../src/shared/protocol.ts";
import { OPTIONAL_HEADER, strip, syntheticReply } from "../../web/sdk/faults.ts";
import { SERVER_COOKIE } from "../../web/sdk/server-cookie.ts";
import type { HeldFault, ServerSession } from "../../web/sdk/server-cookie.ts";
import { fillsSharedCache } from "./next.ts";
import type { InstallOptions } from "./types.d.ts";

/** Waiting requests use up a server's resources, so they never wait for longer. */
const MAX_WAIT = 60_000;
const MAX_FAULTS = 20;
const MAX_EVENTS = 200;

interface Visit {
	sessionId: string;
	faults: Array<HeldFault>;
	id: string;
	route: string;
	events: Array<TelemetryEvent>;
}

function isFault(value: unknown): value is HeldFault {
	const { targets, fault, since, until, experimentId } = value as Partial<HeldFault>;
	return (
		Array.isArray(targets) &&
		FAULT_TYPES.some((type) => type === fault?.type) &&
		(since === undefined || typeof since === "number") &&
		typeof until === "number" &&
		typeof experimentId === "string"
	);
}

/** The cookie comes from a browser, so anything unexpected in it is ignored. */
export function readSession(cookies: string | undefined): ServerSession | null {
	const value = cookies
		?.split(/;\s*/)
		.find((cookie) => cookie.startsWith(`${SERVER_COOKIE}=`))
		?.slice(SERVER_COOKIE.length + 1);
	if (!value) {
		return null;
	}
	try {
		const { s, f } = JSON.parse(decodeURIComponent(value)) as Partial<ServerSession>;
		if (typeof s !== "string" || !Array.isArray(f)) {
			return null;
		}
		const now = Date.now();
		return { s, f: f.slice(0, MAX_FAULTS).filter((held) => isFault(held) && held.until > now) };
	} catch {
		return null;
	}
}

function choose(faults: Array<HeldFault>, request: Target): HeldFault | null {
	const now = Date.now();
	return (
		faults.find(
			({ since = 0, until, targets, fault }) =>
				since <= now &&
				until > now &&
				targets.some((target) => matchesTarget(target, request)) &&
				Math.random() < fault.probability,
		) ?? null
	);
}

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason as Error);
		};
		const timer = setTimeout(
			() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			},
			Math.min(ms, MAX_WAIT),
		);
		if (signal?.aborted) {
			onAbort();
		} else {
			signal?.addEventListener("abort", onAbort, { once: true });
		}
	});
}

const json = (body: string, status: number) =>
	new Response(body, { status, headers: { "content-type": "application/json" } });

async function fail(
	{ fault, until }: HeldFault,
	call: () => Promise<Response>,
	signal: AbortSignal | undefined,
): Promise<Response> {
	const type: Fault["type"] = fault.type;
	if (type === "latency") {
		await wait(Number(fault.latencyMs) || 0, signal);
		return call();
	}
	if (type === "hang") {
		await wait(until - Date.now(), signal);
		throw new TypeError("fetch failed");
	}
	if (type === "partial") {
		const real = await call();
		return real.ok ? json(strip(await real.text(), real.headers.get(OPTIONAL_HEADER)), 200) : real;
	}
	const reply = syntheticReply(fault);
	if (!reply) {
		throw new TypeError("fetch failed");
	}
	return json(reply.body, reply.status);
}

/** A page made during an outage must never be stored and shown to others. */
function preventCaching(response: ServerResponse): void {
	const { setHeader, writeHead } = response;
	response.setHeader = function pinned(name, value) {
		return setHeader.call(
			this,
			name,
			name.toLowerCase() === "cache-control" ? "private, no-store" : value,
		);
	};
	response.setHeader("cache-control", "private, no-store");
	response.writeHead = function pinned(this: ServerResponse, ...args: Array<unknown>) {
		const headers = args.at(-1);
		if (headers !== null && typeof headers === "object" && !Array.isArray(headers)) {
			const kept = Object.entries(headers as OutgoingHttpHeaders).filter(
				([name]) => name.toLowerCase() !== "cache-control",
			);
			args[args.length - 1] = Object.fromEntries(kept);
		}
		return writeHead.apply(this, args as Parameters<typeof writeHead>);
	};
}

const first = (value: string | Array<string> | undefined) =>
	(Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim();

export function install({ url, key, enabled, routes = [] }: InstallOptions): () => void {
	if (!enabled) {
		return () => {};
	}
	const collector = new URL("/collect", url);
	collector.searchParams.set("key", key);
	const visits = new AsyncLocalStorage<Visit>();
	const originalFetch = globalThis.fetch;

	function report({ sessionId, events }: Visit, origin: string): void {
		if (events.length === 0) {
			return;
		}
		originalFetch(collector, {
			method: "POST",
			headers: { "content-type": "application/json", origin },
			body: JSON.stringify({ sessionId, events: events.slice(0, MAX_EVENTS) }),
			signal: AbortSignal.timeout(5000),
		})
			.then(
				// Reading the reply frees the connection.
				(response) => response.arrayBuffer(),
				// The site must keep working when Failstage can't be reached.
				() => null,
			)
			.catch(() => null);
	}

	function visitOf(request: IncomingMessage, session: ServerSession): Visit {
		const { referer, rsc, "sec-fetch-dest": destination } = request.headers;
		// Requests that a page makes to its own server belong to that page, unless
		// Next.js uses them to open the next one.
		const isPage =
			destination === undefined || destination === "document" || rsc !== undefined || !referer;
		const page = new URL(isPage ? (request.url ?? "/") : referer, "http://localhost");
		return {
			sessionId: session.s,
			faults: session.f,
			id: crypto.randomUUID(),
			route: normalizePath(page.pathname, routes),
			events: [],
		};
	}

	const restore = [HttpServer.prototype, HttpsServer.prototype].map((prototype) => {
		const { emit } = prototype;
		prototype.emit = function failstageEmit(
			this: HttpServer,
			event: string,
			...args: [IncomingMessage, ServerResponse]
		) {
			const run = () => emit.call(this, event, ...args);
			if (event !== "request") {
				return run();
			}
			const [request, response] = args;
			const session = readSession(request.headers.cookie);
			if (!session) {
				return run();
			}
			const visit = visitOf(request, session);
			if (session.f.length > 0) {
				preventCaching(response);
			}
			const isEncrypted = "encrypted" in request.socket;
			const scheme =
				first(request.headers["x-forwarded-proto"]) ?? (isEncrypted ? "https" : "http");
			const host = first(request.headers["x-forwarded-host"]) ?? request.headers.host ?? "";
			response.once("close", () => report(visit, `${scheme}://${host}`));
			return visits.run(visit, run);
		} as typeof emit;
		return () => {
			prototype.emit = emit;
		};
	});

	const failstageFetch: typeof fetch = (input, init) => {
		const visit = visits.getStore();
		const call = () => originalFetch(input, init);
		if (!visit) {
			return call();
		}
		const request = input instanceof Request ? input : null;
		const href = request?.url ?? String(input);
		if (!URL.canParse(href) || !/^https?:/i.test(href)) {
			return call();
		}
		const parsed = new URL(href);
		const operation = graphqlOperation(parsed, typeof init?.body === "string" ? init.body : null);
		const target: Target = {
			method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
			origin: parsed.origin,
			path: normalizePath(parsed.pathname, routes) + (operation ? `#${operation}` : ""),
		};
		const chosen = fillsSharedCache(input, init) ? null : choose(visit.faults, target);
		const startedAt = performance.now();
		const record = (status: number) => {
			visit.events.push({
				k: "request",
				t: Date.now(),
				visit: visit.id,
				route: visit.route,
				...target,
				status,
				ms: Math.round(performance.now() - startedAt),
				trigger: "load",
				faulted: chosen !== null,
				exp: chosen?.experimentId ?? visit.faults[0]?.experimentId ?? null,
			});
		};
		const signal = init?.signal ?? request?.signal ?? undefined;
		const result = chosen ? fail(chosen, call, signal) : call();
		result.then(
			(response) => record(response.status),
			() => record(0),
		);
		return result;
	};
	let current = failstageFetch;
	Object.defineProperty(globalThis, "fetch", {
		configurable: true,
		enumerable: true,
		get: () => current,
		set: (value: typeof fetch) => {
			// After each edit, the Next.js dev server puts back the fetch it started with.
			current = value === originalFetch ? failstageFetch : value;
		},
	});

	return () => {
		Object.defineProperty(globalThis, "fetch", {
			configurable: true,
			enumerable: true,
			writable: true,
			value: originalFetch,
		});
		for (const undo of restore) {
			undo();
		}
	};
}
