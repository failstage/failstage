// SPDX-License-Identifier: MIT
import { targetsOf } from "./paths.ts";
import type { Experiment, Failure, Fault, RouteResult, Target } from "./protocol.ts";

export const percent = (value: number) => `${Math.round(value * 100)}%`;
export const duration = (ms: number | null) =>
	ms === null ? "–" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;

export function describeFault(fault: Fault): string {
	const share = fault.probability < 1 ? `, ${percent(fault.probability)} of requests` : "";
	const names: Record<Fault["type"], string> = {
		down: "Unreachable",
		http: `HTTP ${fault.status}`,
		latency: `${duration(fault.latencyMs)} slower`,
		hang: "Never responds",
		empty: "Empty response",
		malformed: "Broken JSON",
		partial: "Missing data",
		graphql: "GraphQL error",
	};
	return names[fault.type] + share;
}

export function describeTargets(targets: Array<Target>): string {
	const [first] = targets;
	if (!first) {
		return "";
	}
	const name = first.path === "*" ? first.origin : `${first.method} ${first.path}`;
	return targets.length > 1 ? `${name} and ${targets.length - 1} more` : name;
}

export function describeFailures(failures: Array<Failure>): string {
	const parts: Array<string> = [];
	for (const { targets, fault, from = 0 } of failures) {
		const what = describeFault(fault).toLowerCase();
		// A later stage continues the sentence about the same endpoints.
		if (from > 0 && parts.length > 0) {
			parts.push(`${parts.pop()}, then ${what}`);
		} else {
			parts.push(`${describeTargets(targets)}: ${what}`);
		}
	}
	return parts.join("; ");
}

export const SEVERITY_NAMES: Record<RouteResult["severity"], string> = {
	broken: "Broken",
	degraded: "Degraded",
	resilient: "Resilient",
	unaffected: "Unaffected",
	untested: "Inconclusive",
};

/** What was seen on a page, in words. */
export function evidence(r: RouteResult): Array<string> {
	const found = (r.checks ?? []).filter((c) => !c.ok).map((c) => `Check failed: ${c.label}`);
	found.push(...r.errors.map((error) => `New error: ${code(error)}`));
	if ((r.contentLoss ?? 0) >= 0.15) {
		found.push(`${percent(r.contentLoss ?? 0)} of the page's text disappeared`);
	}
	if (r.silent) {
		found.push("An action failed and nothing on the page changed");
	}
	if (r.retries >= 3) {
		found.push(`One endpoint was requested again ${r.retries} times in a single visit`);
	}
	if (r.settleMs !== null && r.settleMs > (r.baselineSettleMs ?? 0) * 2 + 1000) {
		found.push(`Ready in ${duration(r.settleMs)}, normally ${duration(r.baselineSettleMs)}`);
	}
	if (r.recovered === false) {
		found.push("The page didn't recover within 5 seconds after the outage ended");
	}
	return found;
}

/** Common causes that fit the evidence. They are leads, not a diagnosis. */
export function likelyFixes(r: RouteResult, failures: Array<Failure>): Array<string> {
	const types = new Set(failures.map((f) => f.fault.type));
	const fixes: Array<string> = [];
	if (types.has("hang") || types.has("latency")) {
		fixes.push(
			"Give the request a time limit, such as `AbortSignal.timeout(5000)`, and show the rest of the page without it.",
		);
	}
	if (r.errors.length > 0) {
		fixes.push(
			"Catch the failed request where it is made. If several requests are awaited with `Promise.all`, one failure rejects them all, so try `Promise.allSettled` for optional ones.",
		);
	}
	if (types.has("graphql")) {
		fixes.push("Check `errors` in the GraphQL response, which arrives with HTTP status 200.");
	}
	if (types.has("empty") || types.has("malformed") || types.has("partial")) {
		fixes.push("Validate the response before using it, and treat bad data as a failed request.");
	}
	if ((r.contentLoss ?? 0) >= 0.15 || (r.checks ?? []).some((c) => !c.ok)) {
		fixes.push("Keep the unaffected parts of the page, and say what is missing in its place.");
	}
	if (r.silent) {
		fixes.push("Tell people when their action failed, and let them try again.");
	}
	if (r.retries >= 3) {
		fixes.push("Limit retries, and wait longer before each one, with some randomness.");
	}
	if (r.recovered === false) {
		fixes.push("Offer a retry button, or fetch again after a while, so nobody has to reload.");
	}
	return fixes;
}

/** Blocks scripts, network access and forms inside a picture of a page. */
const POLICY = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'">`;

/** Pictures come from browsers that anyone may control, so the policy always comes first. */
export function safePicture(html: string): string {
	return `<!doctype html>${POLICY}${html.replace(/^\s*<!doctype[^>]*>/i, "").replaceAll(/<meta\b[^>]*>/gi, "")}`;
}

/** Text from web pages, which must not turn into links, mentions or terminal commands. */
export function code(text: string): string {
	return `\`${text.replaceAll("`", "'").replaceAll(/[\p{Cc}\p{Cf}]/gu, " ")}\``;
}

export interface Issue {
	title: string;
	body: string;
}

const bullets = (lines: Array<string>) => lines.map((line) => `- ${line}`).join("\n");

/** An issue that someone can act on without having seen the outage. */
export function issueFor(experiment: Experiment, r: RouteResult, link: string): Issue {
	const failures = experiment.failures.flatMap(({ targets, fault, from }) =>
		targets.map(
			(t) =>
				`${code(`${t.method} ${t.origin}${t.path}`)}: ${describeFault(fault)}${from === undefined ? "" : `, from ${from} seconds in`}`,
		),
	);
	const fixes = likelyFixes(r, experiment.failures);
	const what = describeTargets(targetsOf(experiment.failures));
	const sections = [
		`${code(r.route)} was **${SEVERITY_NAMES[r.severity].toLowerCase()}** in a simulated outage.`,
		`## What failed\n${bullets(failures)}`,
		`## What happened\n${bullets(evidence(r))}`,
		`## Steps to reproduce\n1. Start the outage above in Failstage for your own browser session.\n2. Open ${code(r.route)}.\n3. Compare the page with how it normally looks.`,
		...(fixes.length > 0 ? [`## Where to look first\n${bullets(fixes)}`] : []),
		`[See the result, with pictures](${link})`,
	];
	return {
		title: `${r.route} is ${SEVERITY_NAMES[r.severity].toLowerCase()} when ${what} fails`.slice(
			0,
			200,
		),
		body: sections.join("\n\n"),
	};
}

/** A page of the repository's host with the issue filled in. Nothing is sent yet. */
export function newIssueUrl(repository: string, { title, body }: Issue): string {
	const isGitlab = new URL(repository).host.includes("gitlab");
	const url = new URL(`${repository}${isGitlab ? "/-" : ""}/issues/new`);
	url.searchParams.set(isGitlab ? "issue[title]" : "title", title);
	// Hosts refuse addresses that are too long.
	url.searchParams.set(isGitlab ? "issue[description]" : "body", body.slice(0, 5000));
	return url.href;
}

export const resultLink = (server: string, projectId: string, experimentId: string) =>
	`${server}/#/project/${projectId}/history/${experimentId}`;
