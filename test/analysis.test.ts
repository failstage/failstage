import { describe, expect, it } from "vite-plus/test";
import { classify, findJourneys, predict, suggest, verify } from "../src/shared/analysis.ts";
import type { Observation } from "../src/shared/analysis.ts";
import type { EndpointStats, Fault } from "../src/shared/protocol.ts";
import { graphqlOperation } from "../src/shared/graphql.ts";
import { failuresKey, matchesTarget, normalizePath, routeOf } from "../src/shared/paths.ts";

const observation: Observation = {
	visited: true,
	faultedRequests: 1,
	retries: 0,
	errors: [],
	textBefore: 100,
	textDuring: 100,
	settleMs: 200,
	baselineSettleMs: 200,
	textAfter: null,
	silent: false,
	checks: [],
};

describe("paths", () => {
	it("replaces identifiers and drops queries", () => {
		expect(normalizePath("/orders/123/items?email=a@b.c")).toBe("/orders/:id/items");
		expect(normalizePath("/u/3f2504e0-4f89-41d3-9a0c-0305e82c3301")).toBe("/u/:id");
		expect(normalizePath("/u/sam%40example.com")).toBe("/u/:id");
		expect(normalizePath("/api/v2/recommendations")).toBe("/api/v2/recommendations");
	});
	it("uses custom patterns for slugs", () => {
		expect(normalizePath("/products/wool-hat", ["/products/:slug"])).toBe("/products/:slug");
	});
	it("supports hash routers", () => {
		expect(routeOf({ pathname: "/app/", hash: "#/orders/7" })).toBe("/app/#/orders/:id");
	});
	it("matches one endpoint, or a whole service", () => {
		const request = { method: "GET", origin: "https://a.test", path: "/x" };
		expect(matchesTarget({ ...request }, request)).toBe(true);
		expect(matchesTarget({ ...request, method: "POST" }, request)).toBe(false);
		expect(matchesTarget({ method: "*", origin: "https://a.test", path: "*" }, request)).toBe(true);
		expect(matchesTarget({ method: "*", origin: "https://b.test", path: "*" }, request)).toBe(
			false,
		);
	});
});

describe("GraphQL", () => {
	const url = new URL("https://api.test/graphql");
	it("names operations without keeping anything else", () => {
		const query = "query Cart($id: ID!) { cart(id: $id) { total } }";
		expect(graphqlOperation(url, JSON.stringify({ query, variables: { id: 7 } }))).toBe("Cart");
		expect(graphqlOperation(url, JSON.stringify({ operationName: "Pay", query }))).toBe("Pay");
		expect(graphqlOperation(url, JSON.stringify([{ operationName: "A" }, { query }]))).toBe(
			"A+Cart",
		);
		expect(graphqlOperation(new URL("?operationName=Me", url), null)).toBe("Me");
	});
	it("leaves other requests alone", () => {
		const search = new URL("https://api.test/search");
		expect(graphqlOperation(search, JSON.stringify({ query: "query plans" }))).toBeNull();
		expect(graphqlOperation(search, "not json")).toBeNull();
		expect(graphqlOperation(url, JSON.stringify({ query: "{ cart { total } }" }))).toBeNull();
		expect(graphqlOperation(url, JSON.stringify({ operationName: "sam@example.com" }))).toBeNull();
	});
	it("lets one operation fail, or all of them", () => {
		const cart = { method: "POST", origin: "https://api.test", path: "/graphql#Cart" };
		expect(matchesTarget(cart, { ...cart, path: "/graphql#Pay" })).toBe(false);
		expect(matchesTarget({ ...cart, path: "/graphql" }, cart)).toBe(true);
		expect(matchesTarget({ ...cart, path: "/graph" }, cart)).toBe(false);
	});
});

describe("journeys", () => {
	it("prefers the longest common path and ignores repeats", () => {
		const paths = [
			["/", "/cart", "/cart", "/checkout"],
			["/", "/cart", "/checkout"],
			["/account", "/"],
		];
		expect(findJourneys(paths)[0]).toEqual({ steps: ["/", "/cart", "/checkout"], sessions: 2 });
	});
});

describe("classification", () => {
	it.each([
		[{}, "resilient"],
		[{ faultedRequests: 0 }, "unaffected"],
		[{ errors: ["TypeError: x"] }, "broken"],
		[{ textDuring: 20 }, "broken"],
		[{ textDuring: 80 }, "degraded"],
		[{ settleMs: 5000 }, "degraded"],
		[{ retries: 4 }, "degraded"],
		[{ silent: true }, "degraded"],
		[{ textAfter: 20 }, "degraded"],
		[{ textAfter: 100 }, "resilient"],
		[{ checks: [{ label: "x", ok: false, phase: "during" }] }, "broken"],
		// A clear message instead of the content is fine if the team says so.
		[{ textDuring: 20, checks: [{ label: "x", ok: true, phase: "during" }] }, "resilient"],
		[{ errors: ["E"], checks: [{ label: "x", ok: true, phase: "during" }] }, "degraded"],
	] as const)("%o is %s", (change, expected) => {
		expect(
			classify({
				...observation,
				...change,
				errors: [...("errors" in change ? change.errors : [])],
				checks: [...("checks" in change ? change.checks : [])],
			}).severity,
		).toBe(expected);
	});
});

describe("prediction and verification", () => {
	const prediction = predict({
		visits: new Map([
			["/", 60],
			["/cart", 40],
		]),
		exposed: new Map([["/", 60]]),
		known: new Map(),
		journeys: [{ steps: ["/", "/cart"], sessions: 9 }],
	});

	it("predicts the worst case from exposure", () => {
		expect(prediction.score).toBe(60);
		expect(prediction.journeys[0]?.firstHit).toBe(0);
	});
	it("doesn't count untested pages as safe", () => {
		const result = verify(prediction, new Map());
		expect(result.coverage).toBe(0);
		expect(result.routes[0]?.verdict).toBe("untested");
	});
	it("reports broken pages and surprises", () => {
		const seen = { ...observation, hasBefore: false, hasDuring: false };
		const result = verify(
			prediction,
			new Map([
				["/", { ...seen, errors: ["Error: x"] }],
				["/cart", { ...seen, errors: ["Error: y"] }],
			]),
		);
		expect(result.routes.find((r) => r.route === "/")?.verdict).toBe("as-predicted");
		expect(result.routes.find((r) => r.route === "/cart")?.verdict).toBe("surprise");
		expect(result.score).toBe(100);
		expect(result.journeys[0]?.outcome).toBe("broken");
	});
	it("uses production traffic when it is known", () => {
		const input = {
			visits: new Map([
				["/", 60],
				["/cart", 40],
			]),
			exposed: new Map([["/", 60]]),
			known: new Map(),
			journeys: [],
		};
		const weights = new Map([
			["/", 10],
			["/cart", 80],
			["/never-visited-here", 10],
		]);
		expect(predict({ ...input, weights }).score).toBe(10);
	});
});

describe("choosing what to test", () => {
	const down: Fault = { type: "down", status: 503, latencyMs: 5000, probability: 1 };
	const endpoint = (path: string, score: number, tests: EndpointStats["tests"]): EndpointStats => ({
		method: "GET",
		origin: "https://a.test",
		path,
		calls: 1,
		errorRate: 0,
		p75: 0,
		routes: [],
		score,
		lastTest: null,
		tests,
	});
	const target = { method: "GET", origin: "https://a.test", path: "/x" };

	it("tells failures apart, whatever their order", () => {
		const a = { targets: [target], fault: down };
		const b = { targets: [target], fault: { ...down, type: "hang" as const } };
		expect(failuresKey([a])).not.toBe(failuresKey([b]));
		expect(failuresKey([a, b])).toBe(failuresKey([b, a]));
		// Settings that a failure doesn't use make no difference.
		expect(failuresKey([a])).toBe(
			failuresKey([{ targets: [target], fault: { ...down, status: 500, latencyMs: 0 } }]),
		);
	});
	it("suggests the riskiest gaps, and one failure at a time", () => {
		const now = Date.now();
		const found = suggest(
			[
				endpoint("/untested", 30, []),
				endpoint("/passed-down", 90, [{ fault: down, score: 0, at: now }]),
				endpoint("/broke", 95, [{ fault: down, score: 80, at: now }]),
				endpoint("/unused", 0, []),
			],
			now,
		);
		expect(found.map((s) => [s.target.path, s.fault.type, s.reason])).toEqual([
			["/broke", "down", "broken"],
			["/passed-down", "hang", "untested"],
			["/untested", "down", "untested"],
		]);
	});
});

it("counts actual fault exposure separately from visits", () => {
	const visits = new Map([
		["/checkout", 90],
		["/cart", 10],
	] as const);
	const prediction = predict({
		visits,
		exposed: visits,
		known: new Map(),
		journeys: [{ name: "Buy", steps: ["/cart", "/checkout"], sessions: 0 }],
	});
	const hit = { ...observation, hasBefore: true, hasDuring: true };
	const result = verify(
		prediction,
		new Map([
			["/cart", hit],
			["/checkout", { ...hit, faultedRequests: 0 }],
		]),
	);
	expect(result).toMatchObject({
		coverage: 0.1,
		visitedCoverage: 1,
		journeys: [{ outcome: "untested" }],
	});
	expect(verify({ ...prediction, routes: [] }, new Map())).toMatchObject({
		coverage: 0,
		unknownExposure: true,
	});
	expect(classify({ ...observation, missingChecks: ["Pay"] }).severity).toBe("untested");
	expect(
		classify({
			...observation,
			textDuring: 0,
			invalidChecks: ["Pay"],
			checks: [{ phase: "during", label: "Other", ok: true }],
		}).severity,
	).toBe("broken");
});
