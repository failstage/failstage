export class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

export async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
	const init: RequestInit = { method };
	if (body !== undefined) {
		init.body = JSON.stringify(body);
		init.headers = { "content-type": "application/json" };
	}
	const response = await fetch(`/api${path}`, init);
	const data: unknown = await response.json();
	if (!response.ok) {
		const { error } = data as { error?: string };
		throw new ApiError(error ?? "The request failed.", response.status);
	}
	return data as T;
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
