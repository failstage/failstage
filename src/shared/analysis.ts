import { COMMON_FAULTS, defaultFault } from "./gaps.ts";
import { faultKey } from "./paths.ts";
import type {
	EndpointStats,
	ExperimentResult,
	Journey,
	JourneyPrediction,
	JourneyResult,
	Prediction,
	RoutePrediction,
	RouteResult,
	Severity,
	Suggestion,
} from "./protocol.ts";

/** A route counts as predicted to be hit from this exposure upward. */
export const EXPOSURE_THRESHOLD = 0.1;

const WEIGHT: Record<Severity, number> = {
	broken: 1,
	degraded: 0.5,
	resilient: 0,
	unaffected: 0,
	untested: 1,
};

export function percentile(values: Array<number>, p: number): number | null {
	if (values.length === 0) {
		return null;
	}
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? null;
}

/**
 * Finds the paths that people commonly take. `paths` holds the ordered routes
 * of one session each. Longer paths win over the shorter ones they contain.
 */
export function findJourneys(paths: Array<Array<string>>, limit = 6): Array<Journey> {
	const counts = new Map<string, Journey>();
	for (const path of paths) {
		const steps = path.filter((route, i) => route !== path[i - 1]);
		const seen = new Set<string>();
		for (let length = 2; length <= 5; length++) {
			for (let start = 0; start + length <= steps.length; start++) {
				const slice = steps.slice(start, start + length);
				// Skip loops such as A, B, A: they aren't progress toward a goal.
				if (new Set(slice).size !== slice.length) {
					continue;
				}
				const key = slice.join("\n");
				if (seen.has(key)) {
					continue;
				}
				seen.add(key);
				const journey = counts.get(key) ?? { steps: slice, sessions: 0 };
				journey.sessions++;
				counts.set(key, journey);
			}
		}
	}
	const ranked = [...counts.values()].sort(
		(a, b) => b.sessions * b.steps.length - a.sessions * a.steps.length,
	);
	const chosen: Array<Journey> = [];
	for (const journey of ranked) {
		if (chosen.length === limit) {
			break;
		}
		const key = `\n${journey.steps.join("\n")}\n`;
		const overlaps = chosen.some((other) => {
			const otherKey = `\n${other.steps.join("\n")}\n`;
			return otherKey.includes(key) || key.includes(otherKey);
		});
		if (!overlaps) {
			chosen.push(journey);
		}
	}
	return chosen;
}

/** Each route's share of all page visits, 0 to 1. */
export function trafficShare(
	visits: Map<string, number>,
	weights: Map<string, number> | null,
): (route: string) => number {
	const source = weights ?? visits;
	const total = [...source.values()].reduce((sum, n) => sum + n, 0);
	return (route) => (total === 0 ? 0 : (source.get(route) ?? 0) / total);
}

const COMMON = COMMON_FAULTS.map(defaultFault);
const STALE = 30 * 86_400_000;

/** What to test next: one failure per endpoint, the most valuable first. */
export function suggest(endpoints: Array<EndpointStats>, now: number, limit = 5) {
	const found: Array<Suggestion & { priority: number }> = [];
	for (const { method, origin, path, score, tests } of endpoints) {
		if (score === 0) {
			continue;
		}
		const target = { method, origin, path };
		const worst = tests.toSorted((a, b) => b.score - a.score)[0];
		if (worst && worst.score > 0) {
			found.push({
				target,
				fault: worst.fault,
				reason: "broken",
				score: worst.score,
				priority: worst.score,
			});
			continue;
		}
		const done = new Set(tests.map((t) => faultKey(t.fault)));
		const missing = COMMON.find((fault) => !done.has(faultKey(fault)));
		if (missing) {
			const priority = score * (1 - tests.length / (COMMON.length + 1));
			found.push({ target, fault: missing, reason: "untested", score, priority });
			continue;
		}
		const oldest = tests.toSorted((a, b) => a.at - b.at)[0];
		if (oldest && now - oldest.at > STALE) {
			found.push({ target, fault: oldest.fault, reason: "stale", score, priority: score / 4 });
		}
	}
	return found
		.sort((a, b) => b.priority - a.priority)
		.slice(0, limit)
		.map(({ priority: _, ...suggestion }): Suggestion => suggestion);
}

export function predict(input: {
	/** Visits per route, outside experiments. */
	visits: Map<string, number>;
	/** Visits per route that called a targeted endpoint. */
	exposed: Map<string, number>;
	known: Map<string, Severity>;
	journeys: Array<Journey>;
	/** Production visits per route, which replace the recorded share of traffic. */
	weights?: Map<string, number> | null;
}): Prediction {
	const total = [...input.visits.values()].reduce((sum, n) => sum + n, 0);
	const share = trafficShare(input.visits, input.weights ?? null);
	const routes: Array<RoutePrediction> = [...input.visits]
		.map(([route, visits]) => ({
			route,
			traffic: share(route),
			exposure: Math.min(1, (input.exposed.get(route) ?? 0) / visits),
			known: input.known.get(route) ?? null,
		}))
		.sort((a, b) => b.traffic * b.exposure - a.traffic * a.exposure || b.traffic - a.traffic);
	const hit = new Set(routes.filter((r) => r.exposure >= EXPOSURE_THRESHOLD).map((r) => r.route));
	const journeys: Array<JourneyPrediction> = input.journeys.map((journey) => {
		const index = journey.steps.findIndex((step) => hit.has(step));
		return { ...journey, firstHit: index === -1 ? null : index };
	});
	const score = routes.reduce(
		(sum, r) => sum + r.traffic * r.exposure * WEIGHT[r.known ?? "untested"],
		0,
	);
	return { visits: total, routes, journeys, score: Math.round(score * 100) };
}

export interface Observation {
	visited: boolean;
	hits?: RouteResult["hits"];
	missingChecks?: Array<string>;
	invalidChecks?: Array<string>;
	faultedRequests: number;
	/** Largest number of times one endpoint was requested again in a visit. */
	retries: number;
	/** Errors that this route didn't already have before the experiment. */
	errors: Array<string>;
	textBefore: number | null;
	textDuring: number | null;
	settleMs: number | null;
	baselineSettleMs: number | null;
	textAfter: number | null;
	silent: boolean;
	checks: Array<{ label: string; ok: boolean; phase: "during" | "after" }>;
}

/** Null if nobody stayed on the page until after the outage. */
function hasRecovered(o: Observation): boolean | null {
	const after = o.checks.filter((c) => c.phase === "after");
	if (after.some((c) => !c.ok)) {
		return false;
	}
	if (o.textBefore !== null && o.textBefore > 0 && o.textAfter !== null) {
		return o.textAfter / o.textBefore > 0.85;
	}
	return after.length > 0 ? true : null;
}

export function classify(o: Observation): {
	severity: Severity;
	contentLoss: number | null;
	recovered: boolean | null;
} {
	const during = o.checks.filter((c) => c.phase === "during");
	const incomplete = Boolean(o.missingChecks?.length || o.invalidChecks?.length);
	const automatic = incomplete || during.length === 0;
	const recovered = o.faultedRequests > 0 ? hasRecovered(o) : null;
	const contentLoss =
		o.textBefore !== null && o.textDuring !== null && o.textBefore > 0
			? Math.max(0, 1 - o.textDuring / o.textBefore)
			: null;
	let severity: Severity;
	if (o.faultedRequests === 0) {
		severity = o.visited ? "unaffected" : "untested";
	} else if (during.some((c) => !c.ok)) {
		severity = "broken";
	} else if (automatic && (o.errors.length > 0 || (contentLoss ?? 0) >= 0.5)) {
		severity = "broken";
	} else if (
		// The team's own checks say what matters, so lost text no longer does.
		(automatic && (contentLoss ?? 0) >= 0.15) ||
		o.errors.length > 0 ||
		o.silent ||
		recovered === false ||
		o.retries >= 3 ||
		(o.settleMs !== null &&
			o.settleMs > (o.baselineSettleMs ?? 0) * 2 &&
			o.settleMs > (o.baselineSettleMs ?? 0) + 1000)
	) {
		severity = "degraded";
	} else {
		severity = incomplete ? "untested" : "resilient";
	}
	return { severity, contentLoss, recovered };
}

/** Compares what happened with what was predicted. */
export function verify(
	prediction: Prediction,
	observations: Map<string, Observation & { hasBefore: boolean; hasDuring: boolean }>,
): ExperimentResult {
	const predictions = new Map(prediction.routes.map((r) => [r.route, r]));
	const names = new Set([
		...prediction.routes.filter((r) => r.exposure >= EXPOSURE_THRESHOLD).map((r) => r.route),
		...observations.keys(),
	]);
	const routes: Array<RouteResult> = [...names].map((route) => {
		const o = observations.get(route);
		const predicted = (predictions.get(route)?.exposure ?? 0) >= EXPOSURE_THRESHOLD;
		const { severity, contentLoss, recovered } = o
			? classify(o)
			: { severity: "untested" as const, contentLoss: null, recovered: null };
		const hit = (o?.faultedRequests ?? 0) > 0;
		let verdict: RouteResult["verdict"];
		if (severity === "untested") {
			verdict = "untested";
		} else if (hit === predicted) {
			verdict = "as-predicted";
		} else {
			verdict = hit ? "surprise" : "not-hit";
		}
		return {
			route,
			severity,
			predicted,
			verdict,
			faultedRequests: o?.faultedRequests ?? 0,
			hits: o?.hits ?? [],
			missingChecks: o?.missingChecks ?? [],
			invalidChecks: o?.invalidChecks ?? [],
			retries: o?.retries ?? 0,
			errors: o?.errors ?? [],
			contentLoss,
			recovered,
			silent: o?.silent ?? false,
			checks: (o?.checks ?? []).map(({ label, ok, phase }) => ({
				label: phase === "after" ? `${label}, after the outage` : label,
				ok,
			})),
			settleMs: o?.settleMs ?? null,
			baselineSettleMs: o?.baselineSettleMs ?? null,
			hasBefore: o?.hasBefore ?? false,
			hasDuring: o?.hasDuring ?? false,
		};
	});
	const order: Array<Severity> = ["broken", "degraded", "resilient", "unaffected", "untested"];
	routes.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));

	const severities = new Map(routes.map((r) => [r.route, r.severity]));
	let score = 0;
	let atRisk = 0;
	let tested = 0;
	let visited = 0;
	for (const { route, traffic, exposure } of prediction.routes) {
		const severity = severities.get(route) ?? "unaffected";
		// A route that was hit without being predicted has a stale exposure.
		const surprise = exposure < EXPOSURE_THRESHOLD && WEIGHT[severity] > 0;
		const weight = traffic * (surprise ? 1 : exposure);
		score += weight * (severity === "untested" ? 0 : WEIGHT[severity]);
		if (exposure >= EXPOSURE_THRESHOLD) {
			atRisk += weight;
			const observation = observations.get(route);
			if (observation?.visited) {
				visited += weight;
			}
			if (observation?.faultedRequests && severity !== "untested") {
				tested += weight;
			}
		}
	}

	const journeys: Array<JourneyResult> = prediction.journeys.map(({ firstHit: _, ...journey }) => {
		const { steps } = journey;
		const outcomes = steps.map((step) => severities.get(step) ?? "unaffected");
		const brokenAt = outcomes.indexOf("broken");
		const missing = steps.some(
			(step) =>
				(predictions.get(step)?.exposure ?? 0) >= EXPOSURE_THRESHOLD &&
				!observations.get(step)?.faultedRequests,
		);
		const outcome = outcomes.includes("broken")
			? "broken"
			: outcomes.includes("degraded")
				? "degraded"
				: missing || outcomes.includes("untested")
					? "untested"
					: outcomes.includes("resilient")
						? "resilient"
						: "unaffected";
		return {
			...journey,
			outcome: outcome ?? "unaffected",
			brokenAt: brokenAt === -1 ? null : brokenAt,
		};
	});
	return {
		routes,
		journeys,
		score: Math.round(score * 100),
		coverage: atRisk === 0 ? 0 : tested / atRisk,
		unknownExposure: atRisk === 0,
		visitedCoverage: atRisk === 0 ? 0 : visited / atRisk,
	};
}
