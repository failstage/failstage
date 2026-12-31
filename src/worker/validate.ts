import { normalizePath } from "../shared/paths.ts";
import { FAULT_TYPES } from "../shared/protocol.ts";
import type {
	CheckKind,
	Failure,
	Fault,
	Limits,
	PageSnapshot,
	ProjectSettings,
	RunContext,
	SdkMessage,
	SnapshotPhase,
	StartExperiment,
	Target,
	TelemetryEvent,
} from "../shared/protocol.ts";

/** Everything here comes from outside, so each field is checked and cut to size. */

type Fields = Record<string, unknown>;

export class InvalidInput extends Error {}

function fields(value: unknown): Fields {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new InvalidInput("Expected an object.");
	}
	return value as Fields;
}

function text(value: unknown, max = 300): string {
	if (typeof value !== "string") {
		throw new InvalidInput("Expected text.");
	}
	return value.slice(0, max);
}

function number(value: unknown, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new InvalidInput("Expected a number.");
	}
	return Math.min(max, Math.max(min, value));
}

function list(value: unknown, max: number): Array<unknown> {
	if (!Array.isArray(value)) {
		throw new InvalidInput("Expected a list.");
	}
	if (value.length > max) {
		throw new InvalidInput(`Choose at most ${max} entries.`);
	}
	return value;
}

function target(value: unknown): Target {
	const f = fields(value);
	return { method: text(f["method"], 10), origin: text(f["origin"]), path: text(f["path"]) };
}

function snapshot(value: unknown): PageSnapshot {
	const f = fields(value);
	return {
		html: text(f["html"], 700_000),
		text: number(f["text"], 0, 1e7),
		nodes: number(f["nodes"], 0, 1e7),
		width: number(f["width"], 0, 1e5),
		height: number(f["height"], 0, 1e5),
	};
}

function event(value: unknown, now: number): TelemetryEvent {
	const f = fields(value);
	// A wrong clock must not put events in the future or keep them forever.
	const t = number(f["t"], now - 3_600_000, now);
	const route = text(f["route"]);
	const exp = f["exp"] === null ? null : text(f["exp"], 40);
	switch (f["k"]) {
		case "visit":
			return {
				k: "visit",
				t,
				route,
				exp,
				visit: text(f["visit"], 40),
				prev: f["prev"] === null ? null : text(f["prev"]),
			};
		case "request":
			return {
				k: "request",
				t,
				route,
				exp,
				...target(f),
				visit: text(f["visit"], 40),
				status: number(f["status"], 0, 999),
				ms: number(f["ms"], 0, 3_600_000),
				trigger: f["trigger"] === "interaction" ? "interaction" : "load",
				faulted: f["faulted"] === true,
				stage: number(f["stage"] ?? 0, 0, 1800),
			};
		case "error":
			return { k: "error", t, route, exp, name: text(f["name"], 60), message: text(f["message"]) };
		case "settle":
			return {
				k: "settle",
				t,
				route,
				exp,
				visit: text(f["visit"], 40),
				ms: number(f["ms"], 0, 3_600_000),
			};
		case "vital":
			return {
				k: "vital",
				t,
				route,
				exp,
				name: f["name"] === "LCP" ? "LCP" : "CLS",
				value: number(f["value"], 0, 3_600_000),
			};
		case "check":
			return {
				k: "check",
				t,
				route,
				exp,
				check: text(f["check"], 40),
				phase: f["phase"] === "after" ? "after" : "during",
				ok: f["ok"] === true,
				invalid: f["invalid"] === true,
			};
		case "silent":
			return { k: "silent", t, route, exp };
		default:
			throw new InvalidInput("Unknown event.");
	}
}

const PHASES: ReadonlyArray<SnapshotPhase> = ["before", "during", "after", "baseline"];

function events(value: unknown, now: number): Array<TelemetryEvent> {
	return list(value, 200).map((e) => event(e, now));
}

/** Requests that a customer's server made while it rendered pages. */
export function parseCollected(
	raw: string,
	now: number,
): { sessionId: string; events: Array<TelemetryEvent> } {
	const f = fields(JSON.parse(raw));
	return { sessionId: text(f["sessionId"], 40), events: events(f["events"], now) };
}

export function parseSdkMessage(raw: string, now: number): SdkMessage {
	const f = fields(JSON.parse(raw));
	switch (f["type"]) {
		case "heartbeat":
			return { type: "heartbeat", route: text(f["route"]) };
		case "hello":
			return {
				type: "hello",
				sessionId: text(f["sessionId"], 40),
				route: text(f["route"]),
				browser: text(f["browser"], 60),
				server: f["server"] === true,
				label: text(f["label"], 60),
			};
		case "events":
			return {
				type: "events",
				route: text(f["route"]),
				events: events(f["events"], now),
			};
		case "snapshot":
			return {
				type: "snapshot",
				experimentId: text(f["experimentId"], 40),
				route: text(f["route"]),
				phase: PHASES.find((p) => p === f["phase"]) ?? "during",
				snapshot: snapshot(f["snapshot"]),
			};
		default:
			throw new InvalidInput("Unknown message.");
	}
}

function fault(value: unknown): Fault {
	const f = fields(value);
	const type = FAULT_TYPES.find((t) => t === f["type"]);
	if (!type) {
		throw new InvalidInput("Unknown failure type.");
	}
	return {
		type,
		status: Math.round(number(f["status"], 400, 599)),
		latencyMs: Math.round(number(f["latencyMs"], 0, 60_000)),
		probability: number(f["probability"], 0.01, 1),
	};
}

export function parseTargets(value: unknown): Array<Target> {
	const targets = list(value, 100).map(target);
	if (targets.length === 0) {
		throw new InvalidInput("Choose at least one endpoint.");
	}
	return targets;
}

/** Accepts `failures`, or `targets` with one `fault` that they share. */
export function parseFailures(value: unknown): Array<Failure> {
	const f = fields(value);
	if (f["failures"] === undefined) {
		return [
			{
				targets: parseTargets(f["targets"]),
				fault: fault(f["fault"] ?? { type: "down", status: 503, latencyMs: 0, probability: 1 }),
			},
		];
	}
	const failures = list(f["failures"], 20).map((entry): Failure => {
		const { targets, fault: how, from, to } = fields(entry);
		const failure: Failure = { targets: parseTargets(targets), fault: fault(how) };
		if (from !== undefined) {
			failure.from = number(from, 0, 1800);
		}
		if (to !== undefined) {
			failure.to = number(to, 0, 1800);
			if (failure.to <= (failure.from ?? 0)) {
				throw new InvalidInput("A stage must end after it starts.");
			}
		}
		return failure;
	});
	if (failures.length === 0) {
		throw new InvalidInput("Choose at least one endpoint.");
	}
	return failures;
}

function runContext(value: unknown): RunContext | null {
	if (value === undefined || value === null) {
		return null;
	}
	const f = fields(value);
	return {
		scenario: text(f["scenario"], 120),
		branch: text(f["branch"], 120),
		commit: text(f["commit"], 64),
	};
}

const CHECK_KINDS: ReadonlyArray<CheckKind> = ["text", "element", "enabled", "absent"];

function required(value: unknown, max: number, message: string): string {
	const entered = text(value, max).trim();
	if (!entered) {
		throw new InvalidInput(message);
	}
	return entered;
}

/** Hash routes are already patterns. Other paths may contain ids. */
const route = (path: string) => (path.includes("#") ? text(path) : normalizePath(text(path)));

/** Only the given settings are changed. */
export function parseSettings(value: unknown): Partial<ProjectSettings> {
	const f = fields(value);
	const settings: Partial<ProjectSettings> = {};
	if (f["plans"] !== undefined) {
		settings.plans = list(f["plans"], 20).map((value) => {
			const { name, failures, durationSec } = parseStart({
				...fields(value),
				sessionIds: [],
				label: "saved",
			});
			return { name, failures, durationSec };
		});
	}
	if (f["checks"] !== undefined) {
		settings.checks = list(f["checks"], 100).map((entry) => {
			const c = fields(entry);
			const kind = CHECK_KINDS.find((k) => k === c["kind"]);
			if (!kind) {
				throw new InvalidInput("Unknown kind of check.");
			}
			return {
				id: text(c["id"] ?? crypto.randomUUID(), 40),
				route: required(c["route"], 300, "Choose a page for the check."),
				kind,
				value: required(c["value"], 200, "Enter what the check looks for."),
			};
		});
	}
	if (f["traffic"] === null) {
		settings.traffic = null;
	} else if (f["traffic"] !== undefined) {
		const traffic = new Map<string, number>();
		for (const [path, visits] of Object.entries(fields(f["traffic"])).slice(0, 2000)) {
			const page = route(path);
			traffic.set(page, (traffic.get(page) ?? 0) + number(visits, 0, 1e12));
		}
		if (![...traffic.values()].some((visits) => visits > 0)) {
			throw new InvalidInput("Add at least one page with visits.");
		}
		settings.traffic = Object.fromEntries(traffic);
	}
	if (f["owners"] !== undefined) {
		settings.owners = {};
		for (const [origin, name] of Object.entries(fields(f["owners"])).slice(0, 200)) {
			const owner = text(name, 80).trim();
			if (owner) {
				settings.owners[text(origin)] = owner;
			}
		}
	}
	if (f["journeys"] !== undefined) {
		settings.journeys = list(f["journeys"], 20).map((entry) => {
			const j = fields(entry);
			const steps = list(j["steps"], 10)
				.map((step) => text(step).trim())
				.filter(Boolean)
				.map(route);
			if (steps.length === 0) {
				throw new InvalidInput("Add the pages of the journey.");
			}
			return {
				id: text(j["id"] ?? crypto.randomUUID(), 40),
				name: required(j["name"], 80, "Give the journey a name."),
				steps: [...new Set(steps)],
			};
		});
	}
	if (f["groups"] !== undefined) {
		settings.groups = list(f["groups"], 20).map((entry) => {
			const g = fields(entry);
			const origins = [...new Set(list(g["origins"], 50).map((origin) => text(origin)))];
			if (origins.length < 2) {
				throw new InvalidInput("Choose at least two services that fail together.");
			}
			return {
				id: text(g["id"] ?? crypto.randomUUID(), 40),
				name: required(g["name"], 80, "Give the group a name."),
				origins,
			};
		});
	}
	if (f["repository"] !== undefined) {
		const repository = text(f["repository"], 200)
			.trim()
			.replace(/(?:\.git)?\/*$/, "");
		if (repository && !/^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(repository)) {
			throw new InvalidInput("Enter the repository in full, such as https://github.com/acme/shop.");
		}
		settings.repository = repository;
	}
	return settings;
}

export function parseLabel(value: unknown): string {
	return required(value, 60, "Give the run a label.");
}

export function parseRole(value: unknown): "owner" | "member" | "viewer" {
	const { role } = fields(value);
	if (role !== "owner" && role !== "member" && role !== "viewer") {
		throw new InvalidInput("Choose owner, member or viewer.");
	}
	return role;
}

export function parseTokenName(value: unknown): string {
	return required(fields(value)["name"], 60, "Give the token a name.");
}

export function parseStart(value: unknown): StartExperiment {
	const f = fields(value);
	const sessionIds = list(f["sessionIds"] ?? [], 200).map((id) => text(id, 40));
	const label = f["label"] === undefined || f["label"] === null ? null : text(f["label"], 60);
	if (sessionIds.length === 0 && !label) {
		throw new InvalidInput("Choose at least one session.");
	}
	const failures = parseFailures(f);
	const durationSec = Math.round(number(f["durationSec"], 5, 1800));
	if (failures.some(({ from = 0 }) => from >= durationSec)) {
		throw new InvalidInput("The outage ends before its last stage starts.");
	}
	return {
		name: text(f["name"], 120).trim() || "Untitled outage",
		failures,
		sessionIds,
		label,
		context: runContext(f["context"]),
		...(f["baselineId"] ? { baselineId: parseLabel(f["baselineId"]) } : null),
		durationSec,
		reload: f["reload"] === true,
	};
}

export function parseProject(value: unknown): { name: string; origins: Array<string> } {
	const f = fields(value);
	const name = text(f["name"], 80).trim();
	if (!name) {
		throw new InvalidInput("Give the project a name.");
	}
	const origins = list(f["origins"], 20).map((entry) => {
		let url: URL;
		try {
			url = new URL(text(entry));
		} catch {
			throw new InvalidInput("Enter origins in full, such as https://staging.example.com.");
		}
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			throw new InvalidInput("Origins must start with https:// or http://.");
		}
		return url.origin;
	});
	if (origins.length === 0) {
		throw new InvalidInput("Add at least one allowed origin.");
	}
	return { name, origins: [...new Set(origins)] };
}

export function parseEmail(value: unknown): string {
	const email = text(value, 254).trim().toLowerCase();
	if (!/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(email)) {
		throw new InvalidInput("Enter a valid email address.");
	}
	return email;
}

export function parseWorkspaceName(value: unknown): string {
	return (typeof value === "string" ? value.trim().slice(0, 60) : "") || "My workspace";
}

export function parseNewWorkspaceName(value: unknown): string {
	return required(fields(value)["name"], 60, "Give the workspace a name.");
}

export function parseLimits(value: unknown): Limits {
	const f = fields(value);
	const limit = (entry: unknown) => (entry === null ? null : Math.round(number(entry, 0, 1e9)));
	return {
		projects: limit(f["projects"]),
		members: limit(f["members"]),
		sessions: limit(f["sessions"]),
		events: limit(f["events"]),
	};
}
