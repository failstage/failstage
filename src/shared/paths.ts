// SPDX-License-Identifier: MIT
import type { Failure, Fault, Target } from "./protocol.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a path segment looks like an identifier and not a fixed name. */
function isIdentifier(segment: string): boolean {
	return (
		/^\d+$/.test(segment) ||
		UUID.test(segment) ||
		segment.includes("@") ||
		(/^[0-9a-f]{8,}$/i.test(segment) && /\d/.test(segment)) ||
		(segment.length >= 16 && /\d/.test(segment) && /[a-z]/i.test(segment)) ||
		segment.length > 40
	);
}

function matchPattern(parts: Array<string>, pattern: string): boolean {
	const expected = pattern.split("/").filter(Boolean);
	return (
		expected.length === parts.length &&
		expected.every((part, i) => part.startsWith(":") || part === parts[i])
	);
}

/**
 * Turns a path into a stable pattern: `/orders/123` becomes `/orders/:id`.
 * Identifiers are dropped here, in the browser, so they are never sent.
 * `patterns` covers readable slugs that can't be detected.
 */
export function normalizePath(path: string, patterns: ReadonlyArray<string> = []): string {
	const parts = (path.split(/[?#]/)[0] ?? "").split("/").filter(Boolean);
	const custom = patterns.find((pattern) => matchPattern(parts, pattern));
	if (custom !== undefined) {
		return custom;
	}
	return (
		"/" +
		parts
			.map((part) => {
				let decoded = part;
				try {
					decoded = decodeURIComponent(part);
				} catch {
					// Keep the undecodable segment as it is.
				}
				return isIdentifier(decoded) ? ":id" : part;
			})
			.join("/")
	);
}

/** The route of a page. Hash routers (`#/cart`) are included. */
export function routeOf(
	location: { pathname: string; hash: string },
	patterns: ReadonlyArray<string> = [],
): string {
	const base = normalizePath(location.pathname, patterns);
	if (!location.hash.startsWith("#/")) {
		return base;
	}
	return `${base === "/" ? "" : base}/#${normalizePath(location.hash.slice(1), patterns)}`;
}

export function matchesTarget(target: Target, request: Target): boolean {
	return (
		target.origin === request.origin &&
		(target.path === "*" ||
			(target.method === request.method &&
				// A GraphQL endpoint without an operation covers all of its operations.
				(target.path === request.path || request.path.startsWith(`${target.path}#`))))
	);
}

export function targetKey(target: Target): string {
	return `${target.method} ${target.origin}${target.path}`;
}

/** Equal only for faults that an app would experience in the same way. */
export function faultKey(fault: Fault): string {
	const detail =
		fault.type === "http" ? fault.status : fault.type === "latency" ? fault.latencyMs : "";
	return `${fault.type}:${detail}:${fault.probability}`;
}

/** Identifies what failed and how, whatever order it was chosen in. */
export function failuresKey(failures: ReadonlyArray<Failure>): string {
	const lines: Array<string> = [];
	const stages = new Map<string, Array<string>>();
	// Stages count in the order they happen, but not how long each one lasts.
	const ordered = failures.toSorted((a, b) => (a.from ?? 0) - (b.from ?? 0));
	for (const { targets, fault, from } of ordered) {
		for (const target of targets) {
			const key = targetKey(target);
			if (from === undefined) {
				lines.push(`${key} ${faultKey(fault)}`);
			} else {
				stages.set(key, [...(stages.get(key) ?? []), faultKey(fault)]);
			}
		}
	}
	for (const [key, faults] of stages) {
		lines.push(`${key} ${faults.join(" then ")}`);
	}
	return lines.sort().join("\n");
}

/** Each endpoint once, although every stage of an outage repeats them. */
export function targetsOf(failures: ReadonlyArray<Failure>): Array<Target> {
	const targets = failures.flatMap((f) => f.targets);
	return [...new Map(targets.map((t) => [targetKey(t), t])).values()];
}
