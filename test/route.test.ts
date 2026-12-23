import { describe, expect, it } from "vite-plus/test";
import { parseRoute, projectLink } from "../web/cockpit/route.ts";

describe("parseRoute", () => {
	it("reads the links the app makes", () => {
		expect(parseRoute(projectLink("p1", "usage"))).toEqual({
			at: "project",
			id: "p1",
			page: "usage",
		});
		expect(parseRoute(projectLink("p1"))).toEqual({ at: "project", id: "p1", page: null });
		expect(parseRoute("#/project/p1/history/e1")).toEqual({
			at: "project",
			id: "p1",
			page: "history",
			item: "e1",
		});
		expect(parseRoute("#/team/w1")).toEqual({ at: "team", id: "w1" });
		expect(parseRoute("#/admin")).toEqual({ at: "admin" });
	});

	it("falls back to the start for anything else", () => {
		for (const hash of ["", "#", "#/", "#/team", "#/project", "#/nonsense/x", "#login=abc"]) {
			expect(parseRoute(hash)).toEqual({ at: "home" });
		}
		expect(parseRoute("#/project/p1/nonsense")).toEqual({ at: "project", id: "p1", page: null });
	});
});
