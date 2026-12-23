// SPDX-License-Identifier: MIT
import type { Failure, Fault, Target } from "./protocol.ts";

export interface Stage {
	fault: Fault;
	/** Null for the last stage, which lasts until the outage ends. */
	seconds: number | null;
}

/** One failure per stage, each starting when the one before it ends. */
export function unfold(targets: Array<Target>, stages: Array<Stage>): Array<Failure> {
	if (stages.length === 1) {
		return stages.map(({ fault }) => ({ targets, fault }));
	}
	let from = 0;
	return stages.map(({ fault, seconds }) => {
		const failure: Failure = { targets, fault, from };
		if (seconds !== null) {
			from += seconds;
			failure.to = from;
		}
		return failure;
	});
}

/** Stages that share the outage's time equally. */
export function unfoldEvenly(
	targets: Array<Target>,
	faults: Array<Fault>,
	durationSec: number,
): Array<Failure> {
	const seconds = Math.round(durationSec / faults.length);
	const last = faults.length - 1;
	return unfold(
		targets,
		faults.map((fault, i) => ({ fault, seconds: i === last ? null : seconds })),
	);
}

/** When a failure is active, for an outage that started and ends at these times. */
export function windowOf(
	{ from = 0, to }: Failure,
	startedAt: number,
	endsAt: number,
): { since: number; until: number } {
	return {
		since: startedAt + from * 1000,
		until: to === undefined ? endsAt : Math.min(endsAt, startedAt + to * 1000),
	};
}
