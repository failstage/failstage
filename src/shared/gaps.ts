// SPDX-License-Identifier: MIT
import type { Fault, FaultType, ServiceResilience, Target } from "./protocol.ts";

/** Results that tested less of the traffic at risk say too little to rely on. */
export const MIN_COVERAGE = 0.8;

/** The failures that real services have most often. */
export const COMMON_FAULTS: ReadonlyArray<FaultType> = ["down", "hang", "http", "latency"];

export const defaultFault = (type: FaultType): Fault => ({
	type,
	status: 503,
	latencyMs: 5000,
	probability: 1,
});

/** A failure that nobody has tried on some endpoints of a service. */
export interface Gap {
	origin: string;
	fault: Fault;
	targets: Array<Target>;
	score: number;
	critical: boolean;
	tried: boolean;
}

/**
 * What to try next, the most valuable first. Attempts that taught nothing come
 * last, so that repeated sweeps get on to other services.
 */
export function findGaps(
	services: Array<ServiceResilience>,
	types: ReadonlyArray<FaultType> = COMMON_FAULTS,
): Array<Gap> {
	return services
		.flatMap(({ origin, cells }) =>
			types.flatMap((type) => {
				const cell = cells[type];
				return cell && cell.untested.length > 0
					? [
							{
								origin,
								fault: defaultFault(type),
								targets: cell.untested,
								score: cell.score,
								critical: cell.critical,
								tried: cell.tried,
							},
						]
					: [];
			}),
		)
		.flatMap((gap) =>
			Array.from({ length: Math.ceil(gap.targets.length / 100) }, (_, i) => ({
				...gap,
				targets: gap.targets.slice(i * 100, i * 100 + 100),
			})),
		)
		.sort(
			(a, b) =>
				Number(a.tried) - Number(b.tried) ||
				Number(b.critical) - Number(a.critical) ||
				b.score - a.score,
		);
}
