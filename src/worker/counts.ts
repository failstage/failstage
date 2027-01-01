type Action = "signup" | "project_created";
type Counter = { record(action: Action): Promise<unknown> };

export function countAction(
	request: Request,
	binding: unknown,
	ctx: Pick<ExecutionContext, "waitUntil">,
	action: Action,
) {
	if (
		!binding ||
		new URL(request.url).origin !== "https://app.failstage.com" ||
		request.headers.get("DNT") === "1" ||
		request.headers.get("Sec-GPC") === "1"
	) {
		return;
	}
	// No request object or workspace data crosses the binding.
	ctx.waitUntil(
		Promise.resolve()
			.then(() => (binding as Counter).record(action))
			.catch(() => undefined),
	);
}
