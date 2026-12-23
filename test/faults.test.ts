import { describe, expect, it } from "vite-plus/test";
import { strip } from "../web/sdk/faults.ts";

describe("strip", () => {
	const orders = JSON.stringify({ items: [{ id: 1, note: "a" }, { id: 2 }], next: "x" });

	it("removes all values when nothing is known about the fields", () => {
		expect(strip(orders)).toBe('{"items":null,"next":null}');
		expect(strip('[{"id":1}]', null)).toBe("[{}]");
		expect(strip("not JSON", "a")).toBe("");
	});

	it("removes only the fields that are really optional", () => {
		expect(strip(orders, "items.*.note, next")).toBe('{"items":[{"id":1},{"id":2}]}');
		expect(strip('[{"id":1,"note":null}]', "*.note")).toBe('[{"id":1}]');
	});

	it("still removes something when none of those fields are in the response", () => {
		expect(strip(orders, "items.*.discount,constructor")).toBe('{"items":null,"next":null}');
	});
});
