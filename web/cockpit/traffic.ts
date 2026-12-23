/** Reads page views pasted from a spreadsheet or an analytics export. */
export function parseTraffic(text: string): { traffic: Record<string, number>; skipped: number } {
	const traffic = new Map<string, number>();
	let skipped = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) {
			continue;
		}
		// The path comes first. Numbers may use separators, as in "1,200" or 1 200.
		const match = /^\s*"?((?:https?:\/\/[^\s",;/]+)?\/[^\s",;]*)"?\s*[,;\t ]\s*"?(\d[\d,. ]*)/.exec(
			line,
		);
		const digits = match?.[2]?.replace(/[.,]\d{1,2}$/, "").replaceAll(/\D/g, "");
		if (!match?.[1] || !digits) {
			skipped++;
			continue;
		}
		const path = match[1].replace(/^https?:\/\/[^/]+/, "").replace(/\?[^#]*/, "");
		traffic.set(path, (traffic.get(path) ?? 0) + Number(digits));
	}
	return { traffic: Object.fromEntries(traffic), skipped };
}
