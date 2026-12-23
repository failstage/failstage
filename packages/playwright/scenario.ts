// SPDX-License-Identifier: MIT
import type {
	Experiment,
	Failure,
	Fault,
	FaultType,
	RouteResult,
	Severity,
	Target,
} from "../../src/shared/protocol.ts";
import { FAULT_TYPES } from "../../src/shared/protocol.ts";
import {
	code,
	describeFailures,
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

function parseFailure(value: Fields, where: string): Failure {
	const targets = strings(value["targets"], `${where}: targets`);
	if (targets.length === 0) {
		throw new ConfigError(`${where}: add at least one target.`);
	}
	return {
		targets: targets.map((target) => parseTarget(target, where)),
		fault: parseFault(value["fault"] ?? "down", `${where}: fault`),
	};
}

function parseScenario(value: unknown, index: number): Scenario {
	const f = fields(value, `Scenario ${index + 1}`);
	const { name } = f;
	if (typeof name !== "string" || !name.trim()) {
		throw new ConfigError(`Scenario ${index + 1} needs a name.`);
	}
	const known = ["name", "targets", "fault", "failures", "args", "mustPass", "pages", "maxScore"];
	onlyKnown(f, known, name);
	const failures = Array.isArray(f["failures"])
		? f["failures"].map((entry) => parseFailure(fields(entry, name), name))
		: [parseFailure(f, name)];
	const pages: Record<string, Outcome> = {};
	for (const [route, outcome] of Object.entries(fields(f["pages"] ?? {}, `${name}: pages`))) {
		if (outcome !== "resilient" && outcome !== "degraded") {
			throw new ConfigError(`${name}: ${route} must be "resilient" or "degraded".`);
		}
		pages[route] = outcome;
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
		maxScore,
	};
}

export function parseConfig(value: unknown): Config {
	const f = fields(value, "The file");
	onlyKnown(f, ["$schema", "server", "command", "timeout", "scenarios"], "The file");
	const { server = null, timeout = 900, scenarios } = f;
	if (server !== null && (typeof server !== "string" || !URL.canParse(server))) {
		throw new ConfigError("server must be an address, such as https://failstage.example.com.");
	}
	if (typeof timeout !== "number" || timeout < 5 || timeout > 1800) {
		throw new ConfigError("timeout must be between 5 and 1800 seconds.");
	}
	if (!Array.isArray(scenarios) || scenarios.length === 0) {
		throw new ConfigError("Add at least one scenario.");
	}
	const parsed = scenarios.map(parseScenario);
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
	const isHit = [...routes.values()].some((r) => r.faultedRequests > 0);
	if (experiment.sessionIds.length === 0) {
		problems.push(
			"No page connected to Failstage. Check the script tag, the project's allowed origins, and that your tests import `test` from @failstage/playwright.",
		);
	} else if (!isHit) {
		problems.push(
			"No request was affected, so nothing was tested. Check the targets and the tests.",
		);
	}
	if (scenario.mustPass && !testsPassed) {
		problems.push("Tests failed during the outage.");
	}
	for (const [route, allowed] of Object.entries(scenario.pages)) {
		const severity = routes.get(route)?.severity ?? "untested";
		if (severity === "untested") {
			problems.push(`${code(route)} wasn't visited, so it can't be judged.`);
		} else if (RANK[severity] > RANK[allowed]) {
			problems.push(`${code(route)} is ${severity}, and may be ${allowed} at worst.`);
		}
	}
	const score = experiment.result?.score ?? 0;
	if (scenario.maxScore !== null && score > scenario.maxScore) {
		problems.push(`The blast radius is ${score}, above the limit of ${scenario.maxScore}.`);
	}
	for (const before of previous?.result?.routes ?? []) {
		const after = routes.get(before.route);
		if (after && before.faultedRequests > 0 && RANK[after.severity] > RANK[before.severity]) {
			problems.push(
				`${code(before.route)} got worse: ${before.severity} before, ${after.severity} now.`,
			);
		}
	}
	return { scenario, experiment, problems };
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
	const sections = verdicts.map(({ scenario, experiment, problems }) => {
		const { result } = experiment;
		const hit = (result?.routes ?? []).filter((r) => r.faultedRequests > 0);
		const fixes = [...new Set(hit.flatMap((r) => likelyFixes(r, experiment.failures)))];
		const lines = [
			`### ${problems.length > 0 ? "❌" : "✅"} ${scenario.name}`,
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
