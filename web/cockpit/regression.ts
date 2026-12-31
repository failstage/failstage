import { MIN_COVERAGE } from "../../src/shared/gaps.ts";
import type { Experiment } from "../../src/shared/protocol.ts";
/** Compare the latest two well-covered runs of each identical single-service plan. */
export function regression(
	history: Array<Experiment>,
	owners: Record<string, string>,
	owner: string,
) {
	const latest = new Map<string, Experiment>();
	const compared = new Set<string>();
	for (const e of history) {
		const result = e.result;
		if (
			e.status !== "done" ||
			!result ||
			result.dropped ||
			result.missedStages?.length ||
			result.unknownExposure ||
			result.coverage < MIN_COVERAGE ||
			result.visitedCoverage === undefined
		) {
			continue;
		}
		const origins = new Set(e.failures.flatMap((f) => f.targets.map((t) => t.origin)));
		const origin = [...origins][0];
		if (origins.size !== 1 || !owner || owners[origin] !== owner) {
			continue;
		}
		const key = JSON.stringify([
			e.failures,
			e.context?.branch,
			e.context?.scenario,
			e.endsAt - e.startedAt,
		]);
		if (compared.has(key)) {
			continue;
		}
		const next = latest.get(key);
		if (!next) {
			latest.set(key, e);
			continue;
		}
		compared.add(key);
		if (next.result!.score > result.score) {
			return { origin, next, previous: result.score };
		}
	}
	return null;
}
