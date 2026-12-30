import { describe, expect, it } from "vite-plus/test";
import { parseConfig, sweepMarkdown, sweepScenario } from "../packages/playwright/scenario.ts";
import { defaultFault, findGaps } from "../src/shared/gaps.ts";
import { failuresKey, targetsOf } from "../src/shared/paths.ts";
import type {
	EndpointStats,
	Experiment,
	Failure,
	RouteResult,
	Severity,
} from "../src/shared/protocol.ts";
import { describeFailures } from "../src/shared/report.ts";
import { collectFindings, journeyRisks, resilienceMap } from "../src/shared/resilience.ts";
import { unfold, unfoldEvenly, windowOf } from "../src/shared/stages.ts";

const SHOP = "https://shop.test";
const PAY = "https://pay.test";

function endpoint(origin: string, path: string, routes: Array<string>, score = 10): EndpointStats {
	return {
		method: "GET",
		origin,
		path,
		calls: 1,
		errorRate: 0,
		p75: 0,
		routes: routes.map((route) => ({ route, exposure: 1 })),
		score,
		lastTest: null,
		tests: [],
	};
}

const reviews = endpoint(SHOP, "/reviews", ["/product"], 40);
const cart = endpoint(SHOP, "/cart", ["/cart"], 20);
const pay = endpoint(PAY, "/session", ["/checkout"], 30);
const endpoints = [reviews, cart, pay];

let count = 0;
function outage(
	failures: Array<Failure>,
	pages: Record<string, Severity>,
	coverage = 1,
): Experiment {
	count++;
	const routes = Object.entries(pages).map(([route, severity]): RouteResult => ({
		route,
		severity,
		predicted: true,
		verdict: "as-predicted",
		faultedRequests: 1,
		retries: 0,
		errors: [],
		contentLoss: null,
		settleMs: null,
		baselineSettleMs: null,
		hasBefore: false,
		hasDuring: false,
	}));
	return {
		id: `e${count}`,
		name: "",
		failures,
		sessionIds: ["s"],
		label: null,
		context: null,
		status: "done",
		startedAt: count,
		endsAt: count,
		endedAt: count,
		prediction: { visits: 0, routes: [], journeys: [], score: 0 },
		result: { routes, journeys: [], score: 0, coverage },
	};
}

const down = defaultFault("down");
const mapOf = (experiments: Array<Experiment>) =>
	Object.fromEntries(
		resilienceMap(endpoints, collectFindings(endpoints, experiments), []).map((s) => [
			s.origin,
			s.cells,
		]),
	);

describe("resilience map", () => {
	it("starts with every possible failure untested", () => {
		const cells = mapOf([])[SHOP];
		expect(cells.down).toMatchObject({ severity: null, total: 2, score: 40, tried: false });
		expect(cells.graphql).toBeUndefined();
	});
	it("shows the worst endpoint, and which are left", () => {
		const cells = mapOf([outage([{ targets: [reviews], fault: down }], { "/product": "broken" })]);
		expect(cells[SHOP].down).toMatchObject({ severity: "broken", untested: [{ path: "/cart" }] });
		expect(cells[PAY].down?.severity).toBeNull();
	});
	it("uses the latest result, so a fix clears the map", () => {
		const failures = [{ targets: [reviews, cart], fault: down }];
		const cells = mapOf([
			outage(failures, { "/product": "broken", "/cart": "resilient" }),
			outage(failures, { "/product": "resilient", "/cart": "resilient" }),
		]);
		expect(cells[SHOP].down).toMatchObject({ severity: "resilient", untested: [] });
	});
	it("blames only endpoints that the broken page calls", () => {
		const whole = { method: "*", origin: SHOP, path: "*" };
		const findings = collectFindings(endpoints, [
			outage([{ targets: [whole], fault: down }], { "/product": "broken", "/cart": "resilient" }),
		]);
		expect(findings.of(reviews, "down")?.latest?.severity).toBe("broken");
		expect(findings.of(cart, "down")?.latest?.severity).toBe("resilient");
	});
	it("doesn't call a service safe after a test that few pages took part in", () => {
		const failures = [{ targets: [reviews], fault: down }];
		expect(mapOf([outage(failures, { "/product": "resilient" }, 0.5)])[SHOP].down).toMatchObject({
			severity: null,
			tried: true,
		});
		expect(mapOf([outage(failures, { "/product": "broken" }, 0.5)])[SHOP].down?.severity).toBe(
			"broken",
		);
	});
	it("ignores outages with several possible causes", () => {
		const cells = mapOf([
			outage([{ targets: [reviews, pay], fault: down }], { "/product": "broken" }),
			outage([{ targets: [reviews], fault: { ...down, probability: 0.5 } }], {
				"/product": "resilient",
			}),
			outage(unfoldEvenly([reviews], [defaultFault("latency"), down], 60), {
				"/product": "broken",
			}),
		]);
		expect(cells[SHOP].down).toMatchObject({ severity: null, tried: false });
	});
});

describe("critical journeys", () => {
	const buy = { id: "j", name: "Buy", steps: ["/product", "/checkout", "/thanks"] };
	const risks = (experiments: Array<Experiment>) =>
		journeyRisks(
			[buy],
			endpoints,
			collectFindings(endpoints, experiments),
			new Set(["/product", "/cart", "/checkout"]),
		)[0];

	it("lists the services it needs, and pages that nobody visited", () => {
		const risk = risks([]);
		expect(risk.unseen).toEqual(["/thanks"]);
		expect(risk.services.map((s) => s.origin)).toEqual([SHOP, PAY]);
		expect(risk.services[0].untested).toEqual(["down", "hang", "http", "latency"]);
	});
	it("says where a service stops it", () => {
		const [, service] = risks([
			outage([{ targets: [pay], fault: down }], { "/checkout": "broken" }),
		]).services;
		expect(service.outcomes).toMatchObject([
			{ type: "down", severity: "broken", step: "/checkout" },
		]);
		expect(service.untested).not.toContain("down");
	});
	it("comes first when sweeping", () => {
		const order = (steps: Array<string>) =>
			findGaps(resilienceMap(endpoints, collectFindings(endpoints, []), [{ ...buy, steps }]), [
				"down",
			]).map((g) => g.origin);
		expect(order([])).toEqual([SHOP, PAY]);
		expect(order(["/checkout"])).toEqual([PAY, SHOP]);
	});
});

describe("sweeping", () => {
	it("moves on from failures that a sweep couldn't settle", () => {
		const tried = outage([{ targets: [reviews], fault: down }], { "/product": "resilient" }, 0.1);
		const map = resilienceMap(endpoints, collectFindings(endpoints, [tried]), []);
		expect(findGaps(map, ["down"]).map((g) => g.origin)).toEqual([PAY, SHOP]);
	});
	it("needs no scenarios in the file", () => {
		expect(parseConfig({}, false).scenarios).toEqual([]);
		expect(() => parseConfig({})).toThrow("Add at least one scenario.");
	});
	it("reports what it found, and what the tests never reached", () => {
		const [gap] = findGaps(resilienceMap(endpoints, collectFindings(endpoints, []), []));
		const scenario = sweepScenario(gap);
		const verdict = (pages: Record<string, Severity>, coverage = 1) => ({
			scenario,
			experiment: outage(scenario.failures, pages, coverage),
			problems: [],
		});
		const text = sweepMarkdown(
			[verdict({ "/product": "broken" }), verdict({}), verdict({ "/product": "resilient" }, 0.5)],
			3,
			() => "https://f.test",
		);
		expect(text).toContain("`/product` broken");
		expect(text).toContain("your tests don't make these requests");
		expect(text).toContain("only reached 50%");
		expect(text).toContain("3 more failures are untested");
	});
});

describe("outages in stages", () => {
	const faults = [defaultFault("latency"), down, { ...down, probability: 0.5 }];
	const failures = unfoldEvenly([reviews], faults, 90);

	it("follow each other until the outage ends", () => {
		expect(failures.map(({ from, to }) => [from, to])).toEqual([
			[0, 30],
			[30, 60],
			[60, undefined],
		]);
		expect(windowOf(failures[1], 1000, 91_000)).toEqual({ since: 31_000, until: 61_000 });
		expect(windowOf(failures[2], 1000, 91_000)).toEqual({ since: 61_000, until: 91_000 });
		expect(unfold([reviews], [{ fault: down, seconds: null }])).toEqual([
			{ targets: [reviews], fault: down },
		]);
	});
	it("are described in one sentence", () => {
		expect(describeFailures(failures)).toBe(
			"GET /reviews: 5.0 s slower, then unreachable, then unreachable, 50% of requests",
		);
		expect(targetsOf(failures)).toHaveLength(1);
	});
	it("are compared by order, not by length", () => {
		expect(failuresKey(unfoldEvenly([reviews], faults, 300))).toBe(failuresKey(failures));
		expect(failuresKey(unfoldEvenly([reviews], faults.toReversed(), 90))).not.toBe(
			failuresKey(failures),
		);
	});
	const parse = (stages: unknown, more: object = {}) =>
		parseConfig({
			timeout: 60,
			scenarios: [{ name: "x", targets: ["GET https://shop.test/reviews"], stages, ...more }],
		}).scenarios[0].failures;
	it("can be written in the scenarios file", () => {
		expect(
			parse([{ fault: "latency", seconds: 20 }, { fault: "down" }]).map(({ from, to }) => [
				from,
				to,
			]),
		).toEqual([
			[0, 20],
			[20, undefined],
		]);
	});
	it.each([
		[[{ fault: "latency" }, { fault: "down" }], {}],
		[
			[
				{ fault: "latency", seconds: 5 },
				{ fault: "down", seconds: 5 },
			],
			{},
		],
		[[{ fault: "latency", seconds: 90 }, { fault: "down" }], {}],
		[[], {}],
		[[{ fault: "down" }], { fault: "down" }],
	])("rejects %o with %o", (stages, more) => {
		expect(() => parse(stages, more)).toThrow();
	});
});

it("never credits another endpoint on the same page for a hit", () => {
	const other = endpoint(SHOP, "/other", ["/product"]);
	const run = outage([{ targets: [reviews, other], fault: down }], { "/product": "resilient" });
	run.result!.routes[0].hits = [{ ...reviews, count: 1, stage: 0 }];
	const findings = collectFindings([reviews, other], [run]);
	expect(findings.of(reviews, "down")?.latest?.severity).toBe("resilient");
	expect(findings.of(other, "down")).toBeUndefined();
});
