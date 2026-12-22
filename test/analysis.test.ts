import { describe, expect, it } from "vite-plus/test";
import { classify, findJourneys, predict, verify } from "../src/shared/analysis.ts";
import type { Observation } from "../src/shared/analysis.ts";
import { matchesTarget, normalizePath, routeOf } from "../src/shared/paths.ts";

const observation: Observation = {
	visited: true,
	faultedRequests: 1,
	retries: 0,
	errors: [],
	textBefore: 100,
	textDuring: 100,
	settleMs: 200,
	baselineSettleMs: 200,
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
	] as const)("%o is %s", (change, expected) => {
		expect(
			classify({
				...observation,
				...change,
				errors: [...("errors" in change ? change.errors : [])],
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
});
