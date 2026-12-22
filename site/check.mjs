import { readFileSync, readdirSync } from "node:fs";

/** Stops a deploy while a legal page still has a [[GAP]] to fill in. */
const pages = readdirSync("public").filter((name) => name.endsWith(".html"));
const unfinished = pages.filter((name) => readFileSync(`public/${name}`, "utf8").includes("[["));
if (unfinished.length > 0) {
	throw new Error(`Fill in the gaps marked [[…]] in: ${unfinished.join(", ")}`);
}
