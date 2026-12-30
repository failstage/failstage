// SPDX-License-Identifier: MIT
import { graphqlOperation } from "../../src/shared/graphql.ts";
import { normalizePath, routeOf } from "../../src/shared/paths.ts";
import type { Check, PageSnapshot, SdkCommand, Target } from "../../src/shared/protocol.ts";
import { holds } from "./checks.ts";
import { Connection } from "./connection.ts";
import { FaultStore } from "./faults.ts";
import type { ChosenFault } from "./faults.ts";
import { patchFetch, patchXhr } from "./intercept.ts";
import { patchLive } from "./live.ts";
import { identify, setBadge } from "./overlay.ts";
import { writeServerCookie } from "./server-cookie.ts";
import { takeSnapshot } from "./snapshot.ts";

const SESSION_KEY = "failstage:session";
const BEFORE_KEY = "failstage:layout-v2";
/** Automated tests set these two before the page loads. */
const LABEL_KEY = "failstage:label";
const BASELINE_KEY = "failstage:baseline";
/** How long a page gets to heal after an outage. */
const RECOVERY = 5000;
/** How long after the first failed request the page is captured. */
const CAPTURE_DELAY = 3000;
/** Faults are dropped if the cockpit can't be reached for this long. */
const HEARTBEAT = 1500;
const INTERACTION_WINDOW = 1000;
const QUIET = 500;
const REDIRECT = 300;
const NEVER_SETTLED = 15_000;
const MAX_BEFORE = 4;

function browserName(): string {
	const ua = navigator.userAgent;
	const name =
		(/Edg\//.test(ua) && "Edge") ||
		(/Firefox\//.test(ua) && "Firefox") ||
		(/Chrome\//.test(ua) && "Chrome") ||
		(/Safari\//.test(ua) && "Safari") ||
		"Browser";
	const os =
		(/iPhone|iPad/.test(ua) && "iOS") ||
		(/Android/.test(ua) && "Android") ||
		(/Mac OS/.test(ua) && "macOS") ||
		(/Windows/.test(ua) && "Windows") ||
		(/Linux/.test(ua) && "Linux") ||
		"";
	return os ? `${name} on ${os}` : name;
}

/** Error messages can quote user data, so only their fixed wording is kept. */
export function scrub(message: string): string {
	return message
		.replaceAll(/https?:\/\/\S+/g, "<url>")
		.replaceAll(/\S+@\S+/g, "<email>")
		.replaceAll(/"[^"]*"|'[^']*'|`[^`]*`/g, "<value>")
		.replaceAll(/\d+/g, "0")
		.slice(0, 200);
}

function readSession(key: string): string | null {
	try {
		return sessionStorage.getItem(key);
	} catch {
		return null;
	}
}

function writeSession(key: string, value: string): void {
	try {
		sessionStorage.setItem(key, value);
	} catch {
		// Storage can be blocked or full. Only continuity across loads is lost.
	}
}

function start(script: HTMLScriptElement): FailstageHandle | null {
	const key = script.dataset["key"];
	if (!key) {
		console.warn("Failstage: add data-key to the script tag.");
		return null;
	}
	const patterns = (script.dataset["routes"] ?? "")
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);
	const currentRoute = () => routeOf(location, patterns);
	const excluded = (script.dataset["exclude"] ?? "")
		.split(",")
		.map((r) => r.trim())
		.filter(Boolean);
	const pictures = (route: string) =>
		script.dataset["metricsOnly"] === undefined &&
		!excluded.some((r) => (r.endsWith("*") ? route.startsWith(r.slice(0, -1)) : r === route));
	const preview = () => ({
		route: currentRoute(),
		browser: browserName(),
		snapshot: pictures(currentRoute()) ? takeSnapshot() : null,
	});
	try {
		sessionStorage.removeItem("failstage:before");
		if (
			script.dataset["paused"] !== undefined ||
			excluded.length ||
			script.dataset["metricsOnly"] !== undefined
		) {
			sessionStorage.removeItem(BEFORE_KEY);
		}
	} catch {
		/* Storage disabled. */
	}
	if (script.dataset["paused"] !== undefined || script.dataset["preview"] !== undefined) {
		if (script.dataset["server"] !== undefined) {
			document.cookie = "failstage_session=; Path=/; Max-Age=0";
		}
		return { preview, flush: async () => {} };
	}
	const label = readSession(LABEL_KEY) ?? script.dataset["label"] ?? "";
	const isBaseline = readSession(BASELINE_KEY) !== null;
	/** The site's own server also takes part, through @failstage/node. */
	const hasServer = script.dataset["server"] !== undefined;
	const sessionId = readSession(SESSION_KEY) ?? crypto.randomUUID();
	writeSession(SESSION_KEY, sessionId);

	const faults = new FaultStore();
	faults.restore();

	const now = () => Date.now();

	// --- Visits -------------------------------------------------------------
	interface Visit {
		id: string;
		route: string;
		startedAt: number;
		inflight: number;
		lastDone: number;
		requests: number;
		settled: boolean;
		quietTimer: ReturnType<typeof setTimeout> | undefined;
		giveUpTimer: ReturnType<typeof setTimeout> | undefined;
		captureTimer: ReturnType<typeof setTimeout> | undefined;
		firstFaultAt: number;
		/** The latest stage of the outage that touched this page. */
		stage: number;
		prev: string | null;
		/** Set until the visit is reported. */
		reportTimer: ReturnType<typeof setTimeout> | undefined;
		/** The outage that touched this page. It stays set after the outage. */
		exp: string | null;
	}
	let visit: Visit;
	let checks: Array<Check> = [];
	let lastInteraction = -Infinity;

	const endpoint = new URL("/connect", script.src);
	endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
	endpoint.searchParams.set("key", key);
	let lostContact: ReturnType<typeof setTimeout> | undefined;
	const startLostContact = () => {
		// Failed reconnects also end up here. They must not extend the wait.
		if (faults.active.length) {
			lostContact ??= setTimeout(() => faults.set([]), faults.leaseRemaining);
		}
	};
	const connection = new Connection(endpoint.href, () => visit.route, {
		hello: () => ({
			type: "hello",
			sessionId,
			route: visit.route,
			browser: browserName(),
			server: hasServer,
			label,
		}),
		command: handleCommand,
		open: () => {},
		closed: startLostContact,
	});

	// --- Snapshots ----------------------------------------------------------
	// "Before" pictures stay in this tab. They are sent only if an experiment
	// affects their route.
	let before: Array<[string, PageSnapshot]> = [];
	try {
		before = JSON.parse(readSession(BEFORE_KEY) ?? "[]") as Array<[string, PageSnapshot]>;
	} catch {
		// Start with none.
	}
	const beforeSent = new Set<string>();

	function rememberBefore({ route, exp }: Visit): void {
		// A page that went through an outage may still be broken.
		if (!pictures(route) || faults.experimentId || exp || route !== currentRoute()) {
			return;
		}
		const snapshot = takeSnapshot();
		before = [...before.filter(([r]) => r !== route), [route, snapshot] as [string, PageSnapshot]];
		before = before.slice(-MAX_BEFORE);
		writeSession(BEFORE_KEY, JSON.stringify(before));
		if (isBaseline) {
			connection.send({ type: "snapshot", experimentId: "", route, phase: "baseline", snapshot });
		}
	}

	function runChecks(route: string, phase: "during" | "after", exp: string): void {
		for (const check of checks) {
			const ok = check.route === route ? holds(check) : null;
			if (check.route === route) {
				connection.queue({
					k: "check",
					t: now(),
					route,
					check: check.id,
					phase,
					ok: ok === true,
					invalid: ok === null,
					exp,
				});
			}
		}
	}

	function captureDuring(of: Visit, experimentId: string): void {
		clearTimeout(of.captureTimer);
		of.captureTimer = undefined;
		if (!pictures(of.route) || !pictures(currentRoute())) {
			runChecks(of.route, "during", experimentId);
			return;
		}
		const saved = before.find(([route]) => route === of.route)?.[1];
		const sentKey = `${experimentId} ${of.route}`;
		if (saved && !beforeSent.has(sentKey)) {
			beforeSent.add(sentKey);
			connection.send({
				type: "snapshot",
				experimentId,
				route: of.route,
				phase: "before",
				snapshot: saved,
			});
		}
		connection.send({
			type: "snapshot",
			experimentId,
			route: of.route,
			phase: "during",
			snapshot: takeSnapshot(),
		});
		runChecks(of.route, "during", experimentId);
	}

	/** Looks at the page again once it had time to heal without a reload. */
	function watchRecovery(of: Visit): void {
		const { exp, route } = of;
		if (!exp || of.firstFaultAt === 0) {
			return;
		}
		setTimeout(() => {
			if (of !== visit || faults.experimentId) {
				return;
			}
			if (pictures(route) && pictures(currentRoute())) {
				connection.send({
					type: "snapshot",
					experimentId: exp,
					route,
					phase: "after",
					snapshot: takeSnapshot(),
				});
			}
			runChecks(route, "after", exp);
			connection.flush();
		}, RECOVERY);
	}

	/** Notes the page's first contact with each stage, and pictures it soon after. */
	function touch(of: Visit, experimentId: string, startedAt: number, stage: number): void {
		of.exp = experimentId;
		if (of.captureTimer === undefined && (of.firstFaultAt === 0 || of.stage !== stage)) {
			of.firstFaultAt = startedAt;
			of.stage = stage;
			captureExperiment = experimentId;
			of.captureTimer = setTimeout(() => captureDuring(of, experimentId), CAPTURE_DELAY);
		}
	}

	/** Reports when a failed action changes nothing that anyone could notice. */
	function watchFeedback(of: Visit, exp: string): void {
		const observer = new MutationObserver(() => stop());
		const timer = setTimeout(() => {
			stop();
			if (of === visit) {
				connection.queue({ k: "silent", t: now(), route: of.route, exp });
			}
		}, CAPTURE_DELAY);
		const stop = () => {
			observer.disconnect();
			clearTimeout(timer);
		};
		observer.observe(document.body, {
			subtree: true,
			childList: true,
			attributes: true,
			characterData: true,
		});
	}

	let captureExperiment = "";

	// --- Page load metrics --------------------------------------------------
	let lcp = 0;
	let cls = 0;
	let vitalsSent = false;
	const loadExperiment = faults.experimentId;
	function observe(type: string, callback: (entry: PerformanceEntry) => void): void {
		try {
			new PerformanceObserver((list) => list.getEntries().forEach(callback)).observe({
				type,
				buffered: true,
			});
		} catch {
			// This browser doesn't support the metric.
		}
	}
	observe("largest-contentful-paint", (entry) => (lcp = entry.startTime));
	observe("layout-shift", (entry) => {
		const shift = entry as PerformanceEntry & { value: number; hadRecentInput: boolean };
		if (!shift.hadRecentInput) {
			cls += shift.value;
		}
	});
	function sendVitals(route: string): void {
		if (vitalsSent) {
			return;
		}
		vitalsSent = true;
		const common = { k: "vital" as const, t: now(), route, exp: loadExperiment };
		if (lcp > 0) {
			connection.queue({ ...common, name: "LCP", value: lcp });
		}
		connection.queue({ ...common, name: "CLS", value: cls });
	}

	// --- Navigation ---------------------------------------------------------
	function settle(of: Visit, ms: number): void {
		if (of.settled) {
			return;
		}
		of.settled = true;
		clearTimeout(of.giveUpTimer);
		connection.queue({
			k: "settle",
			t: now(),
			visit: of.id,
			route: of.route,
			ms,
			exp: faults.experimentId,
		});
		if (of === visit) {
			rememberBefore(of);
		}
	}

	/** Waits briefly first, because an app may redirect as it starts. */
	function reportVisit(of: Visit): void {
		if (of.reportTimer === undefined) {
			return;
		}
		clearTimeout(of.reportTimer);
		of.reportTimer = undefined;
		connection.queue({
			k: "visit",
			t: now(),
			visit: of.id,
			route: of.route,
			prev: of.prev,
			exp: faults.experimentId,
		});
	}

	function beginVisit(prev: string | null): void {
		const of: Visit = {
			id: crypto.randomUUID(),
			route: currentRoute(),
			startedAt: performance.now(),
			inflight: 0,
			lastDone: 0,
			requests: 0,
			settled: false,
			quietTimer: undefined,
			giveUpTimer: undefined,
			captureTimer: undefined,
			firstFaultAt: 0,
			stage: 0,
			prev,
			reportTimer: undefined,
			exp: null,
		};
		of.reportTimer = setTimeout(() => reportVisit(of), REDIRECT);
		visit = of;
		// The server's own failures can't be seen from here, so picture every page.
		if (hasServer && faults.experimentId) {
			touch(of, faults.experimentId, performance.now(), 0);
		}
		of.giveUpTimer = setTimeout(() => {
			if (of.requests === 0) {
				rememberBefore(of);
			} else if (faults.experimentId) {
				settle(of, NEVER_SETTLED);
			}
		}, NEVER_SETTLED);
	}

	function onNavigate(replaced = false): void {
		const route = currentRoute();
		if (route === visit.route) {
			return;
		}
		const previous = visit;
		if (replaced && previous.requests === 0 && previous.reportTimer !== undefined) {
			// A redirect: nobody really visited the page it came from.
			clearTimeout(previous.reportTimer);
			clearTimeout(previous.giveUpTimer);
			beginVisit(previous.prev);
			return;
		}
		reportVisit(previous);
		sendVitals(previous.route);
		clearTimeout(previous.giveUpTimer);
		if (previous.captureTimer !== undefined) {
			// The old page is still on screen. Use it if it had time to react.
			if (previous.settled || performance.now() - previous.firstFaultAt > 1000) {
				captureDuring(previous, captureExperiment);
			}
			clearTimeout(previous.captureTimer);
		}
		beginVisit(previous.route);
	}

	for (const name of ["pushState", "replaceState"] as const) {
		const original = history[name];
		history[name] = function patched(this: History, ...args: Parameters<History["pushState"]>) {
			original.apply(this, args);
			onNavigate(name === "replaceState");
		};
	}
	addEventListener("popstate", () => onNavigate());
	addEventListener("hashchange", () => onNavigate());
	for (const type of ["click", "keydown", "submit"]) {
		addEventListener(type, () => (lastInteraction = performance.now()), {
			capture: true,
			passive: true,
		});
	}

	// --- Requests -----------------------------------------------------------
	const hooks = {
		faults,
		describe(url: string, method: string, body: string | null = null): Target | null {
			const parsed = new URL(url);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				return null;
			}
			const operation = graphqlOperation(parsed, body);
			return {
				method: method.toUpperCase(),
				origin: parsed.origin,
				path: normalizePath(parsed.pathname, patterns) + (operation ? `#${operation}` : ""),
			};
		},
		live(target: Target, chosen: ChosenFault | null, status: number, startedAt: number) {
			reportVisit(visit);
			if (chosen) {
				touch(visit, chosen.experimentId, startedAt, chosen.stage);
			}
			connection.queue({
				k: "request",
				t: now(),
				visit: visit.id,
				route: visit.route,
				...target,
				status,
				ms: Math.round(performance.now() - startedAt),
				trigger: "load",
				faulted: chosen !== null,
				stage: chosen?.stage ?? 0,
				exp: chosen?.experimentId ?? faults.experimentId,
			});
		},
		begin(target: Target, chosen: ChosenFault | null) {
			const of = visit;
			const startedAt = performance.now();
			const trigger: "interaction" | "load" =
				lastInteraction > of.startedAt && startedAt - lastInteraction < INTERACTION_WINDOW
					? "interaction"
					: "load";
			const exp = chosen?.experimentId ?? faults.experimentId;
			const report = (status: number) =>
				connection.queue({
					k: "request",
					t: now(),
					visit: of.id,
					route: of.route,
					...target,
					status,
					ms: Math.round(performance.now() - startedAt),
					trigger,
					faulted: chosen !== null,
					stage: chosen?.stage ?? 0,
					exp,
				});
			reportVisit(of);
			of.inflight++;
			of.requests++;
			clearTimeout(of.quietTimer);
			if (chosen) {
				touch(of, chosen.experimentId, startedAt, chosen.stage);
				if (trigger === "interaction") {
					watchFeedback(of, chosen.experimentId);
				}
			}
			// A hanging request may never finish, so report it when it starts.
			const hangs = chosen?.fault.type === "hang";
			if (hangs) {
				report(0);
			}
			return {
				done(status: number, aborted = false) {
					of.inflight--;
					of.lastDone = performance.now();
					if (!hangs && (chosen || !aborted)) {
						report(status);
					}
					clearTimeout(of.quietTimer);
					of.quietTimer = setTimeout(() => {
						if (of.inflight === 0) {
							settle(of, Math.round(of.lastDone - of.startedAt));
						}
					}, QUIET);
				},
			};
		},
	};

	// --- Errors -------------------------------------------------------------
	function reportError(error: unknown, fallback: string): void {
		const name =
			error instanceof Error &&
			[
				"TypeError",
				"SyntaxError",
				"RangeError",
				"ReferenceError",
				"URIError",
				"AbortError",
			].includes(error.name)
				? error.name
				: "Error";
		const message =
			script.dataset["errorMessages"] !== undefined
				? scrub(error instanceof Error ? error.message : fallback)
				: "Application error";
		connection.queue({
			k: "error",
			t: now(),
			route: visit.route,
			name,
			message,
			// Requests that hung fail when the outage ends, and still belong to it.
			exp: faults.experimentId ?? visit.exp,
		});
	}
	addEventListener("error", (event) => {
		// Failed images and scripts also arrive here, without a message.
		if (event instanceof ErrorEvent) {
			reportError(event.error, event.message);
		}
	});
	addEventListener("unhandledrejection", (event) =>
		reportError(event.reason, "Unhandled rejection"),
	);

	// --- Commands -----------------------------------------------------------
	function handleCommand(command: SdkCommand): void {
		if (command.type === "identify") {
			identify(command.code);
			return;
		}
		if (command.type === "checks") {
			({ checks } = command);
			return;
		}
		// Hearing from the cockpit confirms which faults should be active.
		clearTimeout(lostContact);
		lostContact = undefined;
		if (command.type === "lease") {
			if (faults.active.length) {
				faults.renew();
				if (hasServer) {
					writeServerCookie(sessionId, faults.active);
				}
				startLostContact();
			}
			return;
		}
		const starting = command.active.length > 0 && faults.experimentId === null;
		if (starting) {
			rememberBefore(visit);
			visit.firstFaultAt = 0;
		}
		if (command.active.length === 0 && visit.captureTimer !== undefined) {
			captureDuring(visit, captureExperiment);
		}
		connection.flush();
		faults.set(command.active);
		startLostContact();
		if (starting && command.reload) {
			location.reload();
		}
	}
	let wasActive = faults.experimentId !== null;
	faults.onChange = (held) => {
		setBadge(held.length > 0);
		if (hasServer) {
			writeServerCookie(sessionId, held);
		}
		if (wasActive && held.length === 0) {
			watchRecovery(visit);
		}
		wasActive = held.length > 0;
	};

	/** Lets an automated test wait until this page's results were sent. */
	async function flush(): Promise<void> {
		await connection.drain(true);
		const giveUp = performance.now() + 2000;
		const isReady = () =>
			visit.settled ||
			(visit.firstFaultAt > 0 && performance.now() - visit.firstFaultAt > 1000) ||
			performance.now() > giveUp;
		while (!isReady()) {
			await new Promise((resolve) => {
				setTimeout(resolve, 50);
			});
		}
		if (faults.experimentId && visit.firstFaultAt > 0) {
			captureDuring(visit, faults.experimentId);
		}
		reportVisit(visit);
		sendVitals(visit.route);
		connection.flush();
		await connection.drain(false);
	}

	// --- Start --------------------------------------------------------------
	if (hasServer) {
		writeServerCookie(sessionId, faults.active);
	}
	beginVisit(null);
	patchFetch(hooks);
	patchXhr(hooks);
	patchLive(hooks);
	if (faults.experimentId) {
		startLostContact();
		setBadge(true);
	}
	connection.connect();
	setInterval(() => {
		if (faults.active.length) {
			connection.send({ type: "heartbeat", route: visit.route });
		}
	}, HEARTBEAT);
	setTimeout(() => sendVitals(visit.route), 10_000);
	addEventListener("pagehide", () => {
		if (visit.captureTimer !== undefined && visit.settled) {
			captureDuring(visit, captureExperiment);
		}
		reportVisit(visit);
		sendVitals(visit.route);
		connection.flush();
	});
	return { flush, preview };
}

export interface FailstageHandle {
	preview: () => { route: string; browser: string; snapshot: PageSnapshot | null };
	flush(): Promise<void>;
}

const script = document.currentScript;
const marker = window as Window & { __failstage?: FailstageHandle | true | null };
if (script instanceof HTMLScriptElement && !marker.__failstage) {
	marker.__failstage = true;
	try {
		marker.__failstage = start(script);
	} catch (error) {
		// The host page must keep working whatever happens here.
		console.warn("Failstage could not start.", error);
	}
}
