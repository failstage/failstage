// SPDX-License-Identifier: MIT

const NAME = /^\w{1,80}$/;
const DOCUMENT = /^\s*(?:query|mutation|subscription|fragment|\{|#)/;
/** Larger bodies are uploads, and parsing them would slow the page down. */
const MAX_BODY = 200_000;

function nameOf(operationName: unknown, query: unknown): string | null {
	if (typeof operationName === "string" && NAME.test(operationName)) {
		return operationName;
	}
	const found =
		typeof query === "string" ? /\b(?:query|mutation|subscription)\s+(\w{1,80})/.exec(query) : null;
	return found?.[1] ?? null;
}

function entryName(entry: unknown, isGraphqlPath: boolean): string | null {
	if (entry === null || typeof entry !== "object") {
		return null;
	}
	const { operationName, query } = entry as { operationName?: unknown; query?: unknown };
	// Other APIs have a field called `query` too, such as search.
	const known =
		isGraphqlPath || (typeof query === "string" && DOCUMENT.test(query) && query.includes("{"));
	return known ? nameOf(operationName, query) : null;
}

/**
 * The name of a GraphQL operation, which the app's developers chose. Variables
 * and the rest of the body are never kept. Batched operations are joined.
 */
export function graphqlOperation(url: URL, body: string | null): string | null {
	const isGraphqlPath = /graphql|\/gql\b/i.test(url.pathname);
	if (body === null) {
		return isGraphqlPath
			? nameOf(url.searchParams.get("operationName"), url.searchParams.get("query"))
			: null;
	}
	if (body.length > MAX_BODY || !/^\s*[[{]/.test(body)) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(body);
		const entries: Array<unknown> = Array.isArray(parsed) ? parsed.slice(0, 5) : [parsed];
		const names = entries.map((entry) => entryName(entry, isGraphqlPath));
		return names.length > 0 && names.every((name) => name !== null) ? names.join("+") : null;
	} catch {
		return null;
	}
}
