type Reader = { enabled(key: string, address: string | null): Promise<boolean> };

/** Optional hosted UI switches. Never use a flag for authorization. */
export async function featureEnabled(
	request: Request,
	binding: unknown,
	key: string,
): Promise<boolean> {
	if (
		!binding ||
		new URL(request.url).origin !== "https://app.failstage.com" ||
		!/^[a-z][a-z0-9-]{0,59}$/.test(key)
	) {
		return false;
	}
	const address = request.headers.has("CF-Worker") ? null : request.headers.get("CF-Connecting-IP");
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return (
			(await Promise.race([
				(binding as Reader).enabled(key, address),
				new Promise<boolean>((resolve) => {
					timer = setTimeout(() => resolve(false), 1000);
				}),
			])) === true
		);
	} catch {
		return false;
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}
