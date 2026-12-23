import { useSyncExternalStore } from "react";

export const PROJECT_PAGES = [
	"outages",
	"resilience",
	"wiring",
	"checks",
	"services",
	"usage",
	"history",
	"setup",
] as const;
export type ProjectPage = (typeof PROJECT_PAGES)[number];

/** Where the app is. It lives after `#`, so any server can host the app. */
export type Route =
	/** Without a page, a new project opens on its setup and others on outages. */
	| { at: "project"; id: string; page: ProjectPage | null; item?: string }
	| { at: "new" | "team"; id: string }
	| { at: "admin" }
	| { at: "home" };

export function parseRoute(hash: string): Route {
	const [first, id = "", page, item] = hash.replace(/^#\/?/, "").split("/");
	if (first === "admin") {
		return { at: "admin" };
	}
	if (id && (first === "new" || first === "team")) {
		return { at: first, id };
	}
	if (id && first === "project") {
		return {
			at: "project",
			id,
			page: PROJECT_PAGES.find((p) => p === page) ?? null,
			...(item ? { item } : null),
		};
	}
	return { at: "home" };
}

export const projectLink = (id: string, page?: ProjectPage) =>
	`#/project/${id}${page ? `/${page}` : ""}`;

function subscribe(onChange: () => void) {
	addEventListener("hashchange", onChange);
	return () => removeEventListener("hashchange", onChange);
}

export function useRoute(): Route {
	return parseRoute(useSyncExternalStore(subscribe, () => location.hash));
}
