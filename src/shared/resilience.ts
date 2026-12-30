import { EXPOSURE_THRESHOLD } from "./analysis.ts";
import { COMMON_FAULTS, MIN_COVERAGE } from "./gaps.ts";
import { matchesTarget, targetKey } from "./paths.ts";
import { FAULT_TYPES } from "./protocol.ts";
import type {
	CriticalJourney,
	EndpointStats,
	Experiment,
	FaultType,
	JourneyRisk,
	ResilienceCell,
	ServiceResilience,
	Severity,
	Target,
} from "./protocol.ts";

type Outcome = "broken" | "degraded" | "resilient";
const WORST_FIRST: ReadonlyArray<Outcome> = ["broken", "degraded", "resilient"];

const worst = (severities: Array<Severity>): Outcome | null =>
	WORST_FIRST.find((s) => severities.includes(s)) ?? null;

interface Finding {
	severity: Outcome;
	at: number;
	experimentId: string;
}

interface EndpointFindings {
	/** The latest result that says how this endpoint's failure turns out. */
	latest: Finding | null;
	/** The latest result on each page that calls it. */
	routes: Map<string, Finding>;
}

export interface Findings {
	of(endpoint: Target, type: FaultType): EndpointFindings | undefined;
	/** Whether this was tried on the service at all, even without a clear result. */
	tried(origin: string, type: FaultType): boolean;
}

/** Whether a kind of failure can happen to an endpoint. */
function applies(type: FaultType, { method, path }: Target): boolean {
	if (method === "WS" || method === "SSE") {
		return COMMON_FAULTS.includes(type);
	}
	return type !== "graphql" || path.includes("#");
}

/**
 * What finished outages say about each endpoint. Only those where one service
 * failed in one way count, because others don't tell what caused the result.
 * `experiments` must be sorted from old to new.
 */
export function collectFindings(
	endpoints: Array<EndpointStats>,
	experiments: Array<Experiment>,
): Findings {
	const found = new Map<string, EndpointFindings>();
	const tried = new Set<string>();
	const keyOf = (endpoint: Target, type: FaultType) => `${type} ${targetKey(endpoint)}`;
	for (const { id, status, startedAt, failures, result } of experiments) {
		const [failure] = failures;
		const origin = failure?.targets[0]?.origin;
		if (
			status !== "done" ||
			!result ||
			!failure ||
			origin === undefined ||
			failures.length > 1 ||
			failure.fault.probability < 1 ||
			failure.targets.some((t) => t.origin !== origin)
		) {
			continue;
		}
		const { type } = failure.fault;
		tried.add(`${type} ${origin}`);
		const hit = result.routes.filter((r) => r.faultedRequests > 0);
		const failed = endpoints.filter((e) => failure.targets.some((t) => matchesTarget(t, e)));
		for (const endpoint of failed) {
			// When several endpoints failed, a page only counts for those it calls.
			const own = hit.filter(({ route, hits }) =>
				hits
					? hits.some((h) => targetKey(h) === targetKey(endpoint))
					: failed.length === 1 || endpoint.routes.some((r) => r.route === route),
			);
			const severity = worst(own.map((r) => r.severity));
			if (!severity) {
				continue;
			}
			const key = keyOf(endpoint, type);
			const findings = found.get(key) ?? { latest: null, routes: new Map<string, Finding>() };
			for (const r of own) {
				const outcome = worst([r.severity]);
				if (outcome) {
					findings.routes.set(r.route, { severity: outcome, at: startedAt, experimentId: id });
				}
			}
			// One broken page proves a problem, but one good page doesn't prove the rest.
			if (severity !== "resilient" || (result.coverage >= MIN_COVERAGE && !result.dropped)) {
				findings.latest = { severity, at: startedAt, experimentId: id };
			}
			found.set(key, findings);
		}
	}
	return {
		of: (endpoint, type) => found.get(keyOf(endpoint, type)),
		tried: (origin, type) => tried.has(`${type} ${origin}`),
	};
}

/** Whether visits to a page normally call this endpoint. */
const calls = (endpoint: EndpointStats, route: string) =>
	endpoint.routes.some((r) => r.route === route && r.exposure >= EXPOSURE_THRESHOLD);

/** How each service fares in each kind of failure, the riskiest service first. */
export function resilienceMap(
	endpoints: Array<EndpointStats>,
	findings: Findings,
	journeys: Array<CriticalJourney>,
): Array<ServiceResilience> {
	const steps = new Set(journeys.flatMap((j) => j.steps));
	const isCritical = (endpoint: EndpointStats) => [...steps].some((step) => calls(endpoint, step));
	return [...new Set(endpoints.map((e) => e.origin))]
		.map((origin): ServiceResilience => {
			const all = endpoints.filter((e) => e.origin === origin);
			// Endpoints that hardly anyone uses would only add noise.
			const used = all.filter((e) => e.score > 0 || isCritical(e));
			const relevant = used.length > 0 ? used : all;
			const cells: ServiceResilience["cells"] = {};
			for (const type of FAULT_TYPES) {
				const possible = relevant.filter((e) => applies(type, e));
				if (possible.length === 0) {
					continue;
				}
				const untested = possible.filter((e) => !findings.of(e, type)?.latest);
				const results = possible.flatMap((e) => findings.of(e, type)?.latest ?? []);
				const severity = worst(results.map((r) => r.severity));
				const shown = results
					.filter((r) => r.severity === severity)
					.toSorted((a, b) => b.at - a.at)[0];
				cells[type] = {
					severity,
					at: shown?.at ?? null,
					experimentId: shown?.experimentId ?? null,
					total: possible.length,
					untested: untested.map(({ method, path }) => ({ method, origin, path })),
					score: Math.max(0, ...untested.map((e) => e.score)),
					critical: untested.some(isCritical),
					tried: findings.tried(origin, type),
				} satisfies ResilienceCell;
			}
			return { origin, atRisk: Math.max(0, ...all.map((e) => e.score)), cells };
		})
		.sort((a, b) => b.atRisk - a.atRisk);
}

/** Which services can stop each critical journey, as far as anyone has tried. */
export function journeyRisks(
	journeys: Array<CriticalJourney>,
	endpoints: Array<EndpointStats>,
	findings: Findings,
	knownRoutes: Set<string>,
): Array<JourneyRisk> {
	const origins = [...new Set(endpoints.map((e) => e.origin))];
	return journeys.map((journey) => ({
		...journey,
		unseen: journey.steps.filter((step) => !knownRoutes.has(step)),
		services: origins.flatMap((origin) => {
			const used = journey.steps.flatMap((step) =>
				endpoints
					.filter((e) => e.origin === origin && calls(e, step))
					.map((endpoint) => ({ step, endpoint })),
			);
			if (used.length === 0) {
				return [];
			}
			const outcomes: JourneyRisk["services"][number]["outcomes"] = [];
			const untested: Array<FaultType> = [];
			for (const type of COMMON_FAULTS) {
				const results = used.map(({ step, endpoint }) => ({
					step,
					finding: findings.of(endpoint, type)?.routes.get(step),
				}));
				const severity = worst(results.flatMap((r) => r.finding?.severity ?? []));
				const at = results.find((r) => r.finding?.severity === severity);
				// Anything short of broken could still get worse on the steps not tried.
				if (at?.finding && (severity === "broken" || results.every((r) => r.finding))) {
					const { finding, step } = at;
					outcomes.push({
						type,
						severity: finding.severity,
						step,
						experimentId: finding.experimentId,
					});
				} else {
					untested.push(type);
				}
			}
			return [{ origin, steps: [...new Set(used.map((u) => u.step))], outcomes, untested }];
		}),
	}));
}
