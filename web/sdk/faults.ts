// SPDX-License-Identifier: MIT
import { failuresKey, matchesTarget } from "../../src/shared/paths.ts";
import type { ActiveFault, Fault, Target } from "../../src/shared/protocol.ts";
import type { HeldFault } from "./server-cookie.ts";

const STORAGE_KEY = "failstage:faults";

export interface ChosenFault {
	experimentId: string;
	fault: Fault;
	/** Tells the stages of one outage apart. */
	stage: number;
	/** The same for as long as this fault is held, also after a page load. */
	key: string;
}

const keyOf = (held: HeldFault) => `${held.experimentId} ${held.from ?? 0} ${failuresKey([held])}`;

/** Faults of later stages are held from the start, but do nothing yet. */
const isActive = (held: HeldFault, now: number) => (held.since ?? 0) <= now && held.until > now;

/**
 * Holds the active faults. They are designed to stop by themselves: each has
 * an end time here, so a lost connection can't leave an app broken.
 */
export class FaultStore {
	private held: Array<HeldFault> = [];
	private leaseUntil = 0;
	renew() {
		this.leaseUntil = Date.now() + 5000;
		try {
			sessionStorage.setItem("failstage:lease", String(this.leaseUntil));
		} catch {
			/* Storage disabled. */
		}
	}
	get leaseRemaining() {
		return Math.max(0, this.leaseUntil - Date.now());
	}

	private timer: ReturnType<typeof setTimeout> | undefined;
	/** What waits for a fault to end, with the fault's key. */
	private readonly releases = new Map<() => void, string>();
	onChange: (held: Array<HeldFault>) => void = () => {};
	/** Runs when an outage or its next stage begins, but not when a page loads. */
	onStart: () => void = () => {};

	/** Restores faults after a page load, so that early requests fail too. */
	restore(): void {
		try {
			const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "[]") as Array<HeldFault>;
			this.leaseUntil = Number(sessionStorage.getItem("failstage:lease") ?? Date.now() + 5000);
			this.held = saved.filter((f) => f.until > Date.now() && this.leaseRemaining > 0);
		} catch {
			this.held = [];
		}
		this.schedule();
	}

	set(active: Array<ActiveFault>): void {
		if (active.length) {
			this.renew();
		}
		const known = new Set(this.held.map((f) => f.experimentId));
		const started = active.some((f) => !known.has(f.experimentId));
		const now = Date.now();
		this.held = active.map(({ remainingMs, startsInMs, ...rest }) => ({
			...rest,
			...(startsInMs === undefined ? null : { since: now + startsInMs }),
			until: now + remainingMs,
		}));
		this.save();
		this.release();
		this.schedule();
		this.onChange(this.held);
		if (started) {
			this.onStart();
		}
	}

	get active(): Array<HeldFault> {
		return this.held;
	}

	/** The experiment that events belong to, if one is active. */
	get experimentId(): string | null {
		return this.held.find((f) => f.until > Date.now())?.experimentId ?? null;
	}

	choose(request: Target): ChosenFault | null {
		if (this.held.length && !this.leaseRemaining) {
			this.set([]);
		}
		const now = Date.now();
		for (const held of this.held) {
			if (
				isActive(held, now) &&
				held.targets.some((target) => matchesTarget(target, request)) &&
				Math.random() < held.fault.probability
			) {
				const { experimentId, fault, from = 0 } = held;
				return { experimentId, fault, stage: from, key: keyOf(held) };
			}
		}
		return null;
	}

	/** Runs `callback` when the fault ends. Returns a function to cancel. */
	whenReleased({ key }: ChosenFault, callback: () => void): () => void {
		this.releases.set(callback, key);
		return () => this.releases.delete(callback);
	}

	/** Lets go of whatever waits for a fault that is over. */
	private release(): void {
		const now = Date.now();
		const active = new Set(this.held.filter((f) => isActive(f, now)).map(keyOf));
		// A callback can add another, so decide first which ones to run.
		const over = [...this.releases].filter(([, key]) => !active.has(key));
		for (const [callback] of over) {
			this.releases.delete(callback);
			callback();
		}
	}

	private save(): void {
		try {
			if (this.held.length > 0) {
				sessionStorage.setItem(STORAGE_KEY, JSON.stringify(this.held));
			} else {
				sessionStorage.removeItem(STORAGE_KEY);
				sessionStorage.removeItem("failstage:lease");
			}
		} catch {
			// Storage can be blocked. Faults then last until the next page load.
		}
	}

	private schedule(): void {
		clearTimeout(this.timer);
		if (this.held.length === 0) {
			return;
		}
		const scheduledAt = Date.now();
		const isPending = ({ since = 0 }: HeldFault) => since > scheduledAt;
		const next = Math.min(...this.held.map((f) => (isPending(f) ? f.since! : f.until)));
		this.timer = setTimeout(
			() => {
				const now = Date.now();
				const begins = this.held.some((f) => isPending(f) && isActive(f, now));
				this.held = this.held.filter((f) => f.until > now);
				this.save();
				this.release();
				this.schedule();
				this.onChange(this.held);
				if (begins) {
					this.onStart();
				}
			},
			Math.max(0, next - scheduledAt),
		);
	}
}

export const HTTP_BODY = JSON.stringify({ error: "Simulated outage" });

/** GraphQL servers report most failures like this, with status 200. */
const GRAPHQL_BODY = JSON.stringify({ data: null, errors: [{ message: "Simulated outage" }] });

/** The response body for faults that answer without calling the service. */
export function syntheticReply(fault: Fault): { status: number; body: string } | null {
	if (fault.type === "http") {
		return { status: fault.status, body: HTTP_BODY };
	}
	if (fault.type === "empty") {
		return { status: 200, body: "" };
	}
	if (fault.type === "graphql") {
		return { status: 200, body: GRAPHQL_BODY };
	}
	if (fault.type === "malformed") {
		return { status: 200, body: '{"data":[{"id":1,"na' };
	}
	return null;
}

/**
 * Fields that the service really leaves out at times, such as `items.*.note`.
 * Understub (https://understub.com) learns them and sends them along.
 */
export const OPTIONAL_HEADER = "x-understub-optional";

/** Returns whether there was anything to remove. */
function remove(value: unknown, path: ReadonlyArray<string>): boolean {
	const [key, ...rest] = path;
	if (key === undefined || value === null || typeof value !== "object") {
		return false;
	}
	if (Array.isArray(value)) {
		return key === "*" && value.map((item) => remove(item, rest)).includes(true);
	}
	if (!Object.hasOwn(value, key)) {
		return false;
	}
	const holder = value as Record<string, unknown>;
	return rest.length > 0 ? remove(holder[key], rest) : delete holder[key];
}

/**
 * Removes the `optional` fields of a JSON body if any are known. Otherwise it
 * keeps the shape but removes all values.
 */
export function strip(body: string, optional?: string | null): string {
	try {
		const value: unknown = JSON.parse(body);
		const paths = optional?.split(",").map((field) => field.trim().split(".")) ?? [];
		if (paths.map((path) => remove(value, path)).includes(true)) {
			return JSON.stringify(value);
		}
		if (Array.isArray(value)) {
			return JSON.stringify(value.map(() => ({})));
		}
		if (value !== null && typeof value === "object") {
			return JSON.stringify(Object.fromEntries(Object.keys(value).map((key) => [key, null])));
		}
		return "null";
	} catch {
		return "";
	}
}
