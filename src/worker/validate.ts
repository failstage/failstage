import { FAULT_TYPES } from "../shared/protocol.ts";
import type {
	Fault,
	Limits,
	PageSnapshot,
	SdkMessage,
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
	return value.slice(0, max);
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
		default:
			throw new InvalidInput("Unknown event.");
	}
}

export function parseSdkMessage(raw: string, now: number): SdkMessage {
	const f = fields(JSON.parse(raw));
	switch (f["type"]) {
		case "hello":
			return {
				type: "hello",
				sessionId: text(f["sessionId"], 40),
				route: text(f["route"]),
				browser: text(f["browser"], 60),
				label: text(f["label"], 60),
			};
		case "events":
			return {
				type: "events",
				route: text(f["route"]),
				events: list(f["events"], 200).map((e) => event(e, now)),
			};
		case "snapshot":
			return {
				type: "snapshot",
				experimentId: text(f["experimentId"], 40),
				route: text(f["route"]),
				phase: f["phase"] === "before" ? "before" : "during",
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

export function parseStart(value: unknown): StartExperiment {
	const f = fields(value);
	const sessionIds = list(f["sessionIds"], 200).map((id) => text(id, 40));
	if (sessionIds.length === 0) {
		throw new InvalidInput("Choose at least one session.");
	}
	return {
		name: text(f["name"], 120).trim() || "Untitled outage",
		targets: parseTargets(f["targets"]),
		fault: fault(f["fault"]),
		sessionIds,
		durationSec: Math.round(number(f["durationSec"], 5, 1800)),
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
