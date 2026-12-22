// SPDX-License-Identifier: MIT
import { normalizePath, routeOf } from "../../src/shared/paths.ts";
import type { PageSnapshot, SdkCommand, Target } from "../../src/shared/protocol.ts";
import { Connection } from "./connection.ts";
import { FaultStore } from "./faults.ts";
import { patchFetch, patchXhr } from "./intercept.ts";
import { identify, setBadge } from "./overlay.ts";
import { takeSnapshot } from "./snapshot.ts";

const SESSION_KEY = "failstage:session";
const BEFORE_KEY = "failstage:before";
/** How long after the first failed request the page is captured. */
const CAPTURE_DELAY = 3000;
/** Faults are dropped if the cockpit can't be reached for this long. */
const LOST_CONTACT = 5000;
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

function start(script: HTMLScriptElement): void {
	const key = script.dataset["key"];
	if (!key) {
		console.warn("Failstage: add data-key to the script tag.");
		return;
	}
	const patterns = (script.dataset["routes"] ?? "")
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);
	const label = script.dataset["label"] ?? "";
	const sessionId = readSession(SESSION_KEY) ?? crypto.randomUUID();
	writeSession(SESSION_KEY, sessionId);

	const faults = new FaultStore();
	faults.restore();

	const now = () => Date.now();
	const currentRoute = () => routeOf(location, patterns);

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
		prev: string | null;
		/** Set until the visit is reported. */
		reportTimer: ReturnType<typeof setTimeout> | undefined;
	}
	let visit: Visit;
	let lastInteraction = -Infinity;

	const endpoint = new URL("/connect", script.src);
	endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
	endpoint.searchParams.set("key", key);
	let lostContact: ReturnType<typeof setTimeout> | undefined;
	const startLostContact = () => {
		// Failed reconnects also end up here. They must not extend the wait.
		lostContact ??= setTimeout(() => faults.set([]), LOST_CONTACT);
	};
	const connection = new Connection(endpoint.href, () => visit.route, {
		hello: () => ({
			type: "hello",
			sessionId,
			route: visit.route,
			browser: browserName(),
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

	function rememberBefore(route: string): void {
		if (faults.experimentId || route !== currentRoute()) {
			return;
		}
		before = [
			...before.filter(([r]) => r !== route),
			[route, takeSnapshot()] as [string, PageSnapshot],
		].slice(-MAX_BEFORE);
		writeSession(BEFORE_KEY, JSON.stringify(before));
	}

	function captureDuring(of: Visit, experimentId: string): void {
		clearTimeout(of.captureTimer);
		of.captureTimer = undefined;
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
			rememberBefore(of.route);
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
			prev,
			reportTimer: undefined,
		};
		of.reportTimer = setTimeout(() => reportVisit(of), REDIRECT);
		visit = of;
		of.giveUpTimer = setTimeout(() => {
			if (of.requests === 0) {
				rememberBefore(of.route);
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
			if (performance.now() - previous.firstFaultAt > 1000) {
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
		describe(url: string, method: string): Target | null {
			const parsed = new URL(url);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				return null;
			}
			return {
				method: method.toUpperCase(),
				origin: parsed.origin,
				path: normalizePath(parsed.pathname, patterns),
			};
		},
		begin(target: Target, chosen: { experimentId: string; fault: { type: string } } | null) {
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
					exp,
				});
			reportVisit(of);
			of.inflight++;
			of.requests++;
			clearTimeout(of.quietTimer);
			if (chosen && of.captureTimer === undefined && of.firstFaultAt === 0) {
				of.firstFaultAt = startedAt;
				captureExperiment = chosen.experimentId;
				of.captureTimer = setTimeout(() => captureDuring(of, chosen.experimentId), CAPTURE_DELAY);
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
		const name = error instanceof Error ? error.name : "Error";
		const message = scrub(error instanceof Error ? error.message : fallback);
		connection.queue({
			k: "error",
			t: now(),
			route: visit.route,
			name,
			message,
			exp: faults.experimentId,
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
		// Hearing from the cockpit confirms which faults should be active.
		clearTimeout(lostContact);
		lostContact = undefined;
		const starting = command.active.length > 0 && faults.experimentId === null;
		if (starting) {
			rememberBefore(visit.route);
			visit.firstFaultAt = 0;
		}
		if (command.active.length === 0 && visit.captureTimer !== undefined) {
			captureDuring(visit, captureExperiment);
		}
		connection.flush();
		faults.set(command.active);
		if (starting && command.reload) {
			location.reload();
		}
	}
	faults.onChange = (active) => setBadge(active);

	// --- Start --------------------------------------------------------------
	beginVisit(null);
	patchFetch(hooks);
	patchXhr(hooks);
	if (faults.experimentId) {
		startLostContact();
		setBadge(true);
	}
	connection.connect();
	setTimeout(() => sendVitals(visit.route), 10_000);
	addEventListener("pagehide", () => {
		reportVisit(visit);
		sendVitals(visit.route);
		connection.flush();
	});
}

const script = document.currentScript;
const marker = window as Window & { __failstage?: boolean };
if (script instanceof HTMLScriptElement && !marker.__failstage) {
	marker.__failstage = true;
	try {
		start(script);
	} catch (error) {
		// The host page must keep working whatever happens here.
		console.warn("Failstage could not start.", error);
	}
}
