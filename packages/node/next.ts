// SPDX-License-Identifier: MIT
import { createRequire } from "node:module";

/** Next.js adds `next` to every request that it makes for a page. */
export interface NextInit extends RequestInit {
	next?: { revalidate?: number | false };
}

interface Storage {
	getStore: () => { type?: string; isStaticGeneration?: boolean; fetchCache?: string } | undefined;
}

/** What Next.js calls work whose result only one person sees. */
const PERSONAL = new Set(["request", "private-cache", "prerender-runtime"]);
const FILE =
	/[\\/]next[\\/]dist[\\/]server[\\/]app-render[\\/]work-(unit-)?async-storage\.external\.js$/;

let page: Storage | undefined;
let unit: Storage | undefined;

/** Next.js has no public way to ask, so this reads the modules it has already loaded. */
function findStorages(): void {
	const { cache } = createRequire(`${process.cwd()}/index.js`);
	for (const [path, loaded] of Object.entries(cache)) {
		const match = FILE.exec(path);
		if (match) {
			const found = loaded?.exports as Record<string, Storage> | undefined;
			if (match[1]) {
				unit = found?.["workUnitAsyncStorage"];
			} else {
				page = found?.["workAsyncStorage"];
			}
		}
	}
}

/**
 * Whether Next.js keeps the result of a request to show it to others too. A
 * simulated failure must never end up there.
 */
export function fillsSharedCache(input: string | URL | Request, init?: NextInit): boolean {
	const next = init?.next;
	if (!next) {
		return false;
	}
	if (!page || !unit) {
		findStorages();
	}
	const work = page?.getStore();
	const type = unit?.getStore()?.type;
	if (work?.isStaticGeneration || (type !== undefined && !PERSONAL.has(type))) {
		return true;
	}
	const cache = init.cache ?? (input instanceof Request ? input.cache : undefined);
	if (cache === "no-store" || cache === "no-cache" || next.revalidate === 0) {
		return false;
	}
	return (
		cache === "force-cache" ||
		next.revalidate !== undefined ||
		/^(?:force|only|default)-cache$/.test(work?.fetchCache ?? "")
	);
}
