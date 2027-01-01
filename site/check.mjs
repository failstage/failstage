import { readFileSync, readdirSync } from "node:fs";

/** Stops a deploy while a legal page still has a [[GAP]] to fill in. */
const pages = readdirSync("public").filter((name) => name.endsWith(".html"));
const unfinished = pages.filter((name) => readFileSync(`public/${name}`, "utf8").includes("[["));
if (unfinished.length > 0) {
	throw new Error(`Fill in the gaps marked [[…]] in: ${unfinished.join(", ")}`);
}

/** Every page but the 404 loads our own counter, and nothing loads one from another site. */
const headers = readFileSync("public/_headers", "utf8");
for (const name of pages) {
	const html = readFileSync(`public/${name}`, "utf8");
	if (html.includes('src="/track.js"') !== (name !== "404.html")) {
		throw new Error(`${name} should ${name === "404.html" ? "not " : ""}load /track.js`);
	}
	if (/<script[^>]+src="(?:https?:)?\/\//.test(html)) {
		throw new Error(`${name} loads a script from another site`);
	}
}
if (
	/cloudflareinsights/.test(headers) ||
	!headers.includes("https://collect.analytics.tools.scalable.dk")
) {
	throw new Error("The security policy in _headers doesn't match the counter");
}
