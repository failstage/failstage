// SPDX-License-Identifier: MIT
import { matchesTarget } from "../../src/shared/paths.ts";
import type { ActiveFault, Fault, Target } from "../../src/shared/protocol.ts";

const STORAGE_KEY = "failstage:faults";

interface HeldFault extends Omit<ActiveFault, "remainingMs"> {
	until: number;
}

export interface ChosenFault {
	experimentId: string;
	fault: Fault;
}

/**
 * Holds the active faults. They are designed to stop by themselves: each has
 * an end time here, so a lost connection can't leave an app broken.
 */
export class FaultStore {
	private held: Array<HeldFault> = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly releases = new Set<() => void>();
	onChange: (active: boolean) => void = () => {};

	/** Restores faults after a page load, so that early requests fail too. */
	restore(): void {
		try {
			const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "[]") as Array<HeldFault>;
			this.held = saved.filter((f) => f.until > Date.now());
		} catch {
			this.held = [];
		}
		this.schedule();
	}

	set(active: Array<ActiveFault>): void {
		const ids = new Set(active.map((f) => f.experimentId));
		const ended = this.held.some((f) => !ids.has(f.experimentId));
		this.held = active.map(({ remainingMs, ...rest }) => ({
			...rest,
			until: Date.now() + remainingMs,
		}));
		this.save();
		if (ended) {
			this.release();
		}
		this.schedule();
		this.onChange(this.held.length > 0);
	}

	/** The experiment that events belong to, if one is active. */
	get experimentId(): string | null {
		return this.held.find((f) => f.until > Date.now())?.experimentId ?? null;
	}

	choose(request: Target): ChosenFault | null {
		for (const held of this.held) {
			if (
				held.until > Date.now() &&
				held.targets.some((target) => matchesTarget(target, request)) &&
				Math.random() < held.fault.probability
			) {
				return { experimentId: held.experimentId, fault: held.fault };
			}
		}
		return null;
	}

	/** Runs `callback` when the outage ends. Returns a function to cancel. */
	whenReleased(callback: () => void): () => void {
		this.releases.add(callback);
		return () => this.releases.delete(callback);
	}

	private release(): void {
		const callbacks = [...this.releases];
		this.releases.clear();
		for (const callback of callbacks) {
			callback();
		}
	}

	private save(): void {
		try {
			if (this.held.length > 0) {
				sessionStorage.setItem(STORAGE_KEY, JSON.stringify(this.held));
			} else {
				sessionStorage.removeItem(STORAGE_KEY);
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
		const next = Math.min(...this.held.map((f) => f.until));
		this.timer = setTimeout(
			() => {
				this.held = this.held.filter((f) => f.until > Date.now());
				this.save();
				this.release();
				this.schedule();
				this.onChange(this.held.length > 0);
			},
			Math.max(0, next - Date.now()),
		);
	}
}

export const HTTP_BODY = JSON.stringify({ error: "Simulated outage" });

/** The response body for faults that answer without calling the service. */
export function syntheticReply(fault: Fault): { status: number; body: string } | null {
	if (fault.type === "http") {
		return { status: fault.status, body: HTTP_BODY };
	}
	if (fault.type === "empty") {
		return { status: 200, body: "" };
	}
	if (fault.type === "malformed") {
		return { status: 200, body: '{"data":[{"id":1,"na' };
	}
	return null;
}

/** Keeps the shape of a JSON body but removes its values. */
export function strip(body: string): string {
	try {
		const value: unknown = JSON.parse(body);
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
