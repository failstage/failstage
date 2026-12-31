import { describe, expect, it } from "vite-plus/test";
import {
	ConfigError,
	exportConfig,
	judge,
	parseConfig,
	toMarkdown,
} from "../packages/playwright/scenario.ts";
import type { Experiment, RouteResult, Severity } from "../src/shared/protocol.ts";
import { issueFor, newIssueUrl } from "../src/shared/report.ts";
import { regression } from "../web/cockpit/regression.ts";
import { parseTraffic } from "../web/cockpit/traffic.ts";

const API = "https://api.test";

function parse(change: object) {
	return parseConfig({
		scenarios: [{ name: "Reviews down", targets: [`GET ${API}/reviews`], ...change }],
	}).scenarios[0];
}

function outcome(severity: Severity): Experiment {
	const route: RouteResult = {
		route: "/checkout",
		severity,
		predicted: true,
		verdict: "as-predicted",
		faultedRequests: severity === "untested" ? 0 : 1,
		retries: 0,
		errors: severity === "broken" ? ["TypeError: Failed to fetch"] : [],
		contentLoss: null,
		settleMs: null,
		baselineSettleMs: null,
		hasBefore: true,
		hasDuring: true,
	};
	return {
		id: "e1",
		name: "Reviews down",
		failures: parse({}).failures,
		sessionIds: ["s1"],
		label: null,
		context: null,
		status: "done",
		startedAt: 0,
		endsAt: 0,
		endedAt: 0,
		prediction: { visits: 0, routes: [], journeys: [], score: 0 },
		result: { routes: [route], journeys: [], score: severity === "broken" ? 40 : 0, coverage: 1 },
	};
}

describe("scenario files", () => {
	it("reads endpoints, services and GraphQL operations", () => {
		const { failures } = parse({ targets: [API, `POST ${API}/graphql#Cart`], fault: "hang" });
		expect(failures[0]?.targets).toEqual([
			{ method: "*", origin: API, path: "*" },
			{ method: "POST", origin: API, path: "/graphql#Cart" },
		]);
		expect(failures[0]?.fault.type).toBe("hang");
		expect(parse({ targets: [`GET ${API}/orders/:id`] }).failures[0]?.targets[0]?.path).toBe(
			"/orders/:id",
		);
	});
	it.each([
		{ targets: [`${API}/reviews`] },
		{ targets: [] },
		{ fault: "explode" },
		{ mustpass: true },
		{ pages: { "/": "broken" } },
	])("rejects %o", (change) => {
		expect(() => parse(change)).toThrow(ConfigError);
	});
});

describe("verdicts", () => {
	it("passes when pages cope", () => {
		const scenario = parse({ pages: { "/checkout": "resilient" }, maxScore: 5 });
		expect(judge(scenario, outcome("resilient"), null, false).problems).toEqual([]);
	});
	it("fails for limits, tests and pages that nobody visited", () => {
		const scenario = parse({ pages: { "/checkout": "degraded" }, maxScore: 5, mustPass: true });
		expect(judge(scenario, outcome("broken"), null, false).problems).toHaveLength(3);
		expect(judge(scenario, outcome("untested"), null, true).problems).toHaveLength(2);
	});
	it("says when no page took part", () => {
		const alone = { ...outcome("untested"), sessionIds: [] };
		expect(judge(parse({}), alone, null, true).problems[0]).toContain("No page connected");
	});
	it("fails when a page got worse, and not when it was already broken", () => {
		expect(judge(parse({}), outcome("broken"), outcome("resilient"), true).problems).toEqual([
			"`/checkout` got worse: resilient before, broken now.",
		]);
		expect(judge(parse({}), outcome("broken"), outcome("broken"), true).problems).toEqual([]);
	});
	it("explains itself in Markdown and in issues", () => {
		const verdict = judge(parse({}), outcome("broken"), outcome("resilient"), true);
		const markdown = toMarkdown([verdict], () => "https://f.test/#/x");
		expect(markdown).toContain("1 of 1 scenarios failed");
		expect(markdown).toContain("New error: `TypeError: Failed to fetch`");
		const issue = issueFor(
			verdict.experiment,
			verdict.experiment.result!.routes[0],
			"https://f.test",
		);
		expect(issue.title).toBe("/checkout is broken when GET /reviews fails");
		const url = new URL(newIssueUrl("https://github.com/acme/shop", issue));
		expect(url.pathname).toBe("/acme/shop/issues/new");
		expect(url.searchParams.get("body")).toContain("Promise.allSettled");
	});
});

describe("pasted traffic", () => {
	it("reads common formats and skips headings", () => {
		const text = `Page path,Views\n/,"52,000"\n/cart\t1 200\nhttps://shop.test/cart?a=1,300.00\n"/#/account", 7\n`;
		expect(parseTraffic(text)).toEqual({
			traffic: { "/": 52_000, "/cart": 1500, "/#/account": 7 },
			skipped: 1,
		});
	});
});

it("treats a visit without the required fault as inconclusive", () => {
	const current = outcome("resilient");
	current.result!.routes.push({
		...current.result!.routes[0],
		route: "/cart",
		severity: "unaffected",
		faultedRequests: 0,
	});
	expect(judge(parse({ pages: { "/cart": "resilient" } }), current, null, true).inconclusive).toBe(
		true,
	);
	expect(
		judge(parse({ pages: { "/cart": "resilient" }, requireHits: false }), current, null, true)
			.problems,
	).toEqual([]);
	const targets = Array.from({ length: 100 }, (_, i) => "GET " + API + "/" + i);
	expect(parse({ targets }).failures[0].targets).toHaveLength(100);
	expect(() => parse({ targets: [...targets, targets[0]] })).toThrow(ConfigError);
});

it("exports validated stages without session identifiers or CI metadata", () => {
	const exp = {
		...outcome("broken"),
		name: "Private branch",
		sessionIds: ["secret"],
		label: "hidden",
		startedAt: 0,
		endsAt: 30_000,
		failures: parse({ stages: [{ fault: "down", seconds: 10 }, { fault: "latency" }] }).failures,
	};
	const exported = exportConfig(exp)!;
	expect(exported).not.toMatch(/Private|secret|hidden/);
	const config = parseConfig(JSON.parse(exported));
	expect(config.timeout).toBe(30);
	expect(config.scenarios[0].failures).toEqual(exp.failures);
	exp.failures[0].targets[0].path = "/bad?key=private";
	expect(exportConfig(exp)).toBeNull();
});

it("only alerts the selected service owner on comparable, well-covered results", () => {
	const now = outcome("broken");
	const before = outcome("resilient");
	now.result!.visitedCoverage = 1;
	before.result!.visitedCoverage = 1;
	before.id = "earlier";
	const alert = (owner = "Team") => regression([now, before], { [API]: "Team" }, owner);
	expect(alert()?.previous).toBe(0);
	expect(alert("Other")).toBeNull();
	now.result!.coverage = 0.79;
	expect(alert()).toBeNull();
	now.result!.coverage = 1;
	now.result!.dropped = 1;
	expect(alert()).toBeNull();
	now.result!.dropped = 0;
	now.context = { scenario: "different", branch: "feature", commit: "abc" };
	expect(alert()).toBeNull();
});
