// SPDX-License-Identifier: MIT
import { MIN_COVERAGE } from "../../src/shared/gaps.ts";
import type { Gap } from "../../src/shared/gaps.ts";
import type {
	Experiment,
	Failure,
	Fault,
	FaultType,
	RouteResult,
	Severity,
	Target,
} from "../../src/shared/protocol.ts";
import type { Stage } from "../../src/shared/stages.ts";
import { unfold } from "../../src/shared/stages.ts";
import { FAULT_TYPES } from "../../src/shared/protocol.ts";
import {
	code,
	describeFailures,
	describeFault,
	evidence,
	likelyFixes,
	percent,
	SEVERITY_NAMES,
} from "../../src/shared/report.ts";

type Outcome = "resilient" | "degraded";

export interface Scenario {
	name: string;
	failures: Array<Failure>;
	/** Added to the command, such as `--grep @checkout`. */
	args: Array<string>;
	/** The tests themselves must pass during the outage. */
	mustPass: boolean;
	/** The worst outcome allowed on each page. */
	pages: Record<string, Outcome>;
	maxScore: number | null;
	requireHits?: boolean;
	minCoverage?: number;
}

export interface Config {
	server: string | null;
	command: Array<string>;
	/** Time limit of each outage, in seconds. It must cover a whole test run. */
	timeout: number;
	scenarios: Array<Scenario>;
}

export class ConfigError extends Error {}

type Fields = Record<string, unknown>;

function fields(value: unknown, where: string): Fields {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new ConfigError(`${where} must be an object.`);
	}
	return value as Fields;
}

function strings(value: unknown, where: string): Array<string> {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
		throw new ConfigError(`${where} must be a list of texts.`);
	}
	return value;
}

/** A mistyped name must not silently switch off what it was meant to test. */
function onlyKnown(value: Fields, known: Array<string>, where: string): void {
	const unknown = Object.keys(value).find((key) => !known.includes(key));
	if (unknown !== undefined) {
		throw new ConfigError(`${where} has an unknown setting "${unknown}".`);
	}
}

function parseTarget(value: string, where: string): Target {
	const match = /^(?:([A-Z]+)\s+)?(https?:\/\/\S+)$/.exec(value.trim());
	if (!match?.[2] || !URL.canParse(match[2])) {
		throw new ConfigError(
			`${where}: "${value}" must look like "GET https://api.example.com/reviews" or "https://api.example.com".`,
		);
	}
	const url = new URL(match[2]);
	const path = decodeURIComponent(url.pathname) + url.hash;
	if (match[1] === undefined) {
		if (path !== "/") {
			throw new ConfigError(`${where}: add a method before "${value}", such as GET.`);
		}
		return { method: "*", origin: url.origin, path: "*" };
	}
	return { method: match[1], origin: url.origin, path };
}

function parseFault(value: unknown, where: string): Fault {
	const f = typeof value === "string" ? { type: value } : fields(value, where);
	onlyKnown(f, ["type", "status", "latencyMs", "probability"], where);
	const type = FAULT_TYPES.find((t): t is FaultType => t === f["type"]);
	if (!type) {
		throw new ConfigError(`${where} must be one of: ${FAULT_TYPES.join(", ")}.`);
	}
	const number = (name: string, fallback: number) => {
		const given = f[name] ?? fallback;
		if (typeof given !== "number") {
			throw new ConfigError(`${where}: ${name} must be a number.`);
		}
		return given;
	};
	return {
		type,
		status: number("status", 503),
		latencyMs: number("latencyMs", 5000),
		probability: number("probability", 1),
	};
}

/** `stages` describe an outage that changes over time, instead of one `fault`. */
function parseStages(value: Fields, where: string): Array<Stage> {
	const { stages, fault } = value;
	if (stages === undefined) {
		return [{ fault: parseFault(fault ?? "down", `${where}: fault`), seconds: null }];
	}
	if (fault !== undefined || !Array.isArray(stages) || stages.length === 0) {
		throw new ConfigError(`${where}: stages must be a list, and replaces "fault".`);
	}
	return stages.map((entry, i): Stage => {
		const at = `${where}: stage ${i + 1}`;
		const stage = fields(entry, at);
		onlyKnown(stage, ["fault", "seconds"], at);
		const { seconds } = stage;
		const isLast = i === stages.length - 1;
		if (isLast ? seconds !== undefined : typeof seconds !== "number" || seconds < 1) {
			throw new ConfigError(
				isLast
					? `${at} lasts until the outage ends, so leave out seconds.`
					: `${at} needs a number of seconds.`,
			);
		}
		return {
			fault: parseFault(stage["fault"], `${at}: fault`),
			seconds: isLast ? null : (seconds as number),
		};
	});
}

function parseFailure(value: Fields, where: string): Array<Failure> {
	const targets = strings(value["targets"], `${where}: targets`);
	if (targets.length === 0) {
		throw new ConfigError(`${where}: add at least one target.`);
	}
	return unfold(
		targets.map((target) => parseTarget(target, where)),
		parseStages(value, where),
	);
}

function parseScenario(value: unknown, index: number): Scenario {
	const f = fields(value, `Scenario ${index + 1}`);
	const { name } = f;
	if (typeof name !== "string" || !name.trim()) {
		throw new ConfigError(`Scenario ${index + 1} needs a name.`);
	}
	const settings = ["name", "args", "mustPass", "pages", "maxScore", "requireHits", "minCoverage"];
	const failure = ["targets", "fault", "stages"];
	onlyKnown(f, [...settings, ...failure, "failures"], name);
	const failures = Array.isArray(f["failures"])
		? f["failures"].flatMap((entry) => {
				const one = fields(entry, name);
				onlyKnown(one, failure, name);
				return parseFailure(one, name);
			})
		: parseFailure(f, name);
	const pages: Record<string, Outcome> = {};
	for (const [route, outcome] of Object.entries(fields(f["pages"] ?? {}, `${name}: pages`))) {
		if (outcome !== "resilient" && outcome !== "degraded") {
			throw new ConfigError(`${name}: ${route} must be "resilient" or "degraded".`);
		}
		pages[route] = outcome;
	}
	const minCoverage = f["minCoverage"] ?? 0;
	if (typeof minCoverage !== "number" || minCoverage < 0 || minCoverage > 1) {
		throw new ConfigError("minCoverage must be between 0 and 1.");
	}
	if (f["requireHits"] !== undefined && typeof f["requireHits"] !== "boolean") {
		throw new ConfigError("requireHits must be true or false.");
	}
	if (
		failures.length === 0 ||
		failures.length > 20 ||
		failures.some(
			(f) =>
				f.targets.length > 100 ||
				f.targets.some(
					(t) => t.path.length > 300 || t.origin.length > 300 || t.method.length > 10,
				) ||
				!Number.isInteger(f.fault.status) ||
				f.fault.status < 400 ||
				f.fault.status > 599 ||
				f.fault.latencyMs < 0 ||
				f.fault.latencyMs > 60_000 ||
				f.fault.probability < 0.01 ||
				f.fault.probability > 1,
		)
	) {
		throw new ConfigError(
			"Use 1–20 failures, up to 100 targets each, status 400–599, latency 0–60000 ms and probability 0.01–1.",
		);
	}
	const maxScore = f["maxScore"] ?? null;
	if (maxScore !== null && typeof maxScore !== "number") {
		throw new ConfigError(`${name}: maxScore must be a number.`);
	}
	return {
		name,
		failures,
		args: strings(f["args"] ?? [], `${name}: args`),
		mustPass: f["mustPass"] === true,
		pages,
		requireHits: f["requireHits"] !== false,
		minCoverage,
		maxScore,
	};
}

/** A sweep finds its own scenarios, so it doesn't need any in the file. */
export function parseConfig(value: unknown, needsScenarios = true): Config {
	const f = fields(value, "The file");
	onlyKnown(f, ["$schema", "server", "command", "timeout", "scenarios"], "The file");
	const { server = null, timeout = 900, scenarios = [] } = f;
	if (server !== null && (typeof server !== "string" || !URL.canParse(server))) {
		throw new ConfigError("server must be an address, such as https://failstage.example.com.");
	}
	if (typeof timeout !== "number" || timeout < 5 || timeout > 1800) {
		throw new ConfigError("timeout must be between 5 and 1800 seconds.");
	}
	if (!Array.isArray(scenarios) || (needsScenarios && scenarios.length === 0)) {
		throw new ConfigError("Add at least one scenario.");
	}
	const parsed = scenarios.map(parseScenario);
	const late = parsed.find((s) => s.failures.some(({ from = 0 }) => from >= timeout));
	if (late) {
		throw new ConfigError(`${late.name}: the last stage starts after the timeout.`);
	}
	if (new Set(parsed.map((s) => s.name)).size !== parsed.length) {
		throw new ConfigError("Scenarios need different names, because results are compared by name.");
	}
	return {
		server,
		timeout,
		command: strings(f["command"] ?? ["npx", "playwright", "test"], "command"),
		scenarios: parsed,
	};
}

const RANK: Record<Severity, number> = {
	unaffected: 0,
	untested: 0,
	resilient: 0,
	degraded: 1,
	broken: 2,
};

export interface Verdict {
	scenario: Scenario;
	experiment: Experiment;
	problems: Array<string>;
	inconclusive?: boolean;
}

export function judge(
	scenario: Scenario,
	experiment: Experiment,
	/** The latest result of the same scenario on the base branch. */
	previous: Experiment | null,
	testsPassed: boolean,
): Verdict {
	const problems: Array<string> = [];
	const routes = new Map((experiment.result?.routes ?? []).map((r) => [r.route, r]));
	const gaps: Array<string> = [];
	const result = experiment.result;
	if (result?.dropped) {
		gaps.push("The project dropped events during the outage. Repeat with capacity available.");
	}
	if (result?.missedStages?.length) {
		gaps.push(
			"No fault reached stages starting at " + result.missedStages.join(", ") + " seconds.",
		);
	}
	if ((result?.coverage ?? 0) < (scenario.minCoverage ?? 0)) {
		gaps.push("Insufficient fault coverage.");
	}
	if (
		previous?.result &&
		result &&
		previous.result.coverage > result.coverage &&
		previous.result.visitedCoverage !== undefined
	) {
		gaps.push(
			"Fault coverage fell from " +
				percent(previous.result.coverage) +
				" to " +
				percent(result.coverage) +
				".",
		);
	}
	for (const r of routes.values()) {
		if (r.invalidChecks?.length || r.missingChecks?.length) {
			gaps.push(code(r.route) + " has invalid or missing checks.");
		}
	}
	const isHit = [...routes.values()].some((r) => r.faultedRequests > 0);
	if (experiment.sessionIds.length === 0) {
		gaps.push(
			"No page connected to Failstage. Check the script tag, the project's allowed origins, and that your tests import `test` from @failstage/playwright.",
		);
	} else if (!isHit) {
		gaps.push("No request was affected, so nothing was tested. Check the targets and the tests.");
	}
	if (scenario.mustPass && !testsPassed) {
		problems.push("Tests failed during the outage.");
	}
	for (const [route, allowed] of Object.entries(scenario.pages)) {
		const severity = routes.get(route)?.severity ?? "untested";
		if (severity === "untested") {
			gaps.push(`${code(route)} wasn't visited, so it can't be judged.`);
		} else if (scenario.requireHits && !routes.get(route)?.faultedRequests) {
			gaps.push(code(route) + " was visited without a fault.");
		} else if (RANK[severity] > RANK[allowed]) {
			problems.push(`${code(route)} is ${severity}, and may be ${allowed} at worst.`);
		}
	}
	const score = experiment.result?.score ?? 0;
	if (scenario.maxScore !== null && score > scenario.maxScore) {
		problems.push(`The blast radius is ${score}, above the limit of ${scenario.maxScore}.`);
	}
	for (const { name, outcome, steps, brokenAt } of experiment.result?.journeys ?? []) {
		if (name !== undefined && outcome === "broken") {
			problems.push(
				`The critical journey ${code(name)} breaks at ${code(steps[brokenAt ?? 0] ?? "")}.`,
			);
		}
	}
	for (const before of previous?.result?.routes ?? []) {
		const after = routes.get(before.route);
		if (after && before.faultedRequests > 0 && RANK[after.severity] > RANK[before.severity]) {
			problems.push(
				`${code(before.route)} got worse: ${before.severity} before, ${after.severity} now.`,
			);
		}
	}
	const inconclusive = problems.length === 0 && gaps.length > 0;
	if (gaps.length) {
		problems.push(...gaps);
	}
	return { scenario, experiment, problems, inconclusive };
}

/** One scenario for each gap in what is known about the project. */
export function sweepScenario({ origin, targets, fault }: Gap): Scenario {
	return {
		name: `Sweep: ${origin}, ${describeFault(fault).toLowerCase()}`,
		failures: [{ targets, fault }],
		args: [],
		mustPass: false,
		pages: {},
		maxScore: null,
	};
}

export const COMMENT_MARKER = "<!-- failstage -->";

const cell = (text: string) => text.replaceAll("|", String.raw`\|`).replaceAll("\n", " ");

function row(r: RouteResult): string {
	const notes = evidence(r).join("; ") || "–";
	return `| ${cell(code(r.route))} | ${SEVERITY_NAMES[r.severity]} | ${cell(notes)} |`;
}

/** A summary for the terminal's job page and for pull requests. */
export function toMarkdown(
	verdicts: Array<Verdict>,
	linkTo: (experiment: Experiment) => string,
): string {
	const failed = verdicts.filter((v) => v.problems.length > 0).length;
	const title =
		failed === 0
			? "All outage scenarios passed"
			: `${failed} of ${verdicts.length} scenarios failed`;
	const sections = verdicts.map(({ scenario, experiment, problems, inconclusive }) => {
		const { result } = experiment;
		const hit = (result?.routes ?? []).filter((r) => r.faultedRequests > 0);
		const fixes = [...new Set(hit.flatMap((r) => likelyFixes(r, experiment.failures)))];
		const lines = [
			`### ${inconclusive ? "⚠️ Inconclusive" : problems.length > 0 ? "❌" : "✅"} ${scenario.name}`,
			`${describeFailures(experiment.failures)}. Blast radius ${result?.score ?? 0} of 100, with ${percent(result?.coverage ?? 0)} of the traffic at risk tested. [Before and during pictures](${linkTo(experiment)})`,
		];
		if (problems.length > 0) {
			lines.push(problems.map((problem) => `- ${problem}`).join("\n"));
		}
		if (hit.length > 0) {
			lines.push(
				["| Page | Outcome | What happened |", "| --- | --- | --- |", ...hit.map(row)].join("\n"),
			);
		}
		if (problems.length > 0 && fixes.length > 0) {
			lines.push(`**Where to look first**\n${fixes.map((fix) => `- ${fix}`).join("\n")}`);
		}
		return lines.join("\n\n");
	});
	return [COMMENT_MARKER, `## ${title}`, ...sections].join("\n\n");
}

/** What a sweep found. It explores, so nothing in it counts as failed. */
export function sweepMarkdown(
	verdicts: Array<Verdict>,
	left: number,
	linkTo: (experiment: Experiment) => string,
): string {
	const rows = verdicts.map(({ experiment }) => {
		const hit = (experiment.result?.routes ?? []).filter((r) => r.faultedRequests > 0);
		const bad = hit.filter((r) => RANK[r.severity] > 0);
		const pages = bad.map((r) => `${code(r.route)} ${r.severity}`).join(", ");
		const { coverage = 0 } = experiment.result ?? {};
		let outcome = pages;
		if (hit.length === 0) {
			outcome = "Not tested: your tests don't make these requests";
		} else if (!pages) {
			outcome =
				coverage < MIN_COVERAGE
					? `Coped, but your tests only reached ${percent(coverage)} of the traffic at risk`
					: "Coped";
		}
		return `| ${cell(describeFailures(experiment.failures))} | ${cell(outcome)} | [Result](${linkTo(experiment)}) |`;
	});
	const rest =
		left === 0
			? "No untested failures are left among the kinds you chose."
			: `${left} more ${left === 1 ? "failure is" : "failures are"} untested. Sweep again to continue.`;
	return [
		COMMENT_MARKER,
		"## Outage sweep",
		["| What failed | Pages | |", "| --- | --- | --- |", ...rows].join("\n"),
		rest,
	].join("\n\n");
}

/** Round-trip through the same parser as the CLI. Never copy session data or run labels. */
export function exportConfig(
	experiment: Pick<Experiment, "failures" | "startedAt" | "endsAt">,
): string | null {
	try {
		const timeout = Math.round((experiment.endsAt - experiment.startedAt) / 1000);
		const failures: Array<{
			targets: Array<string>;
			stages: Array<{ fault: Fault; seconds?: number }>;
		}> = [];
		for (const f of experiment.failures) {
			const targets = f.targets.map((t) =>
				t.method === "*" && t.path === "*" ? t.origin : t.method + " " + t.origin + t.path,
			);
			if (!f.from) {
				failures.push({ targets, stages: [] });
			}
			const last = failures.at(-1);
			if (!last) {
				return null;
			}
			const { type, status, latencyMs, probability } = f.fault;
			last.stages.push({
				fault: { type, status, latencyMs, probability },
				seconds: f.to === undefined ? undefined : f.to - (f.from ?? 0),
			});
		}
		const config = { timeout, scenarios: [{ name: "Staging outage", failures }] };
		const parsed = parseConfig(config).scenarios[0];
		if (
			parsed.failures.length !== experiment.failures.length ||
			parsed.failures.some((f, i) => {
				const source = experiment.failures[i];
				return (
					(source.from ?? 0) !== (f.from ?? 0) ||
					source.to !== f.to ||
					source.targets.length !== f.targets.length ||
					f.targets.some((t, j) => {
						const a = source.targets[j];
						return t.method !== a.method || t.origin !== a.origin || t.path !== a.path;
					})
				);
			})
		) {
			return null;
		}
		return JSON.stringify(config, null, 2);
	} catch {
		return null;
	}
}
