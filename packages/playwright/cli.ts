#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { COMMON_FAULTS, findGaps } from "../../src/shared/gaps.ts";
import { FAULT_TYPES } from "../../src/shared/protocol.ts";
import type {
	Experiment,
	FaultType,
	Overview,
	PageSnapshot,
	Project,
} from "../../src/shared/protocol.ts";
import { windowOf } from "../../src/shared/stages.ts";
import { resultLink, safePicture } from "../../src/shared/report.ts";
import type { Run } from "./index.ts";
import {
	COMMENT_MARKER,
	ConfigError,
	judge,
	parseConfig,
	sweepMarkdown,
	sweepScenario,
	toMarkdown,
} from "./scenario.ts";
import type { Scenario, Verdict } from "./scenario.ts";

const HELP = `Usage: failstage <run|sweep> [options]

run    Runs your tests once without an outage, then once during each scenario
sweep  Finds failures that nobody has tried, and runs your tests during those

  --config <file>    Scenarios to run (default: failstage.json)
  --scenario <name>  Run only this scenario. Can be repeated
  --base <branch>    Compare with this branch (default: the pull request's, or main)
  --report <folder>  Save a report with pictures here
  --comment          Comment on the pull request. Needs GITHUB_TOKEN
  --limit <number>   For sweep: how many failures to try (default: 5)
  --fault <type>     For sweep: only this kind of failure. Can be repeated
  --service <origin> For sweep: only this service. Can be repeated
  --no-baseline      Skip baseline capture and comparisons

Environment
  FAILSTAGE_TOKEN    An access token, created under Setup
  FAILSTAGE_URL      Your Failstage server, unless the file has it
`;

const { env } = process;

function fatal(message: string): never {
	console.error(`failstage: ${message}`);
	process.exit(2);
}

/** Talks to the server on behalf of one project, which the token decides. */
class Client {
	constructor(
		readonly server: string,
		private readonly token: string,
	) {}

	async call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
		const response = await fetch(`${this.server}/api/projects/current${path}`, {
			method,
			headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
			...(body === undefined ? null : { body: JSON.stringify(body) }),
			signal: AbortSignal.timeout(30_000),
		});
		const data: unknown = await response.json().catch(() => ({}));
		if (!response.ok) {
			const { error = `HTTP ${response.status}` } = data as { error?: string };
			throw new Error(`The Failstage server answered: ${error}`);
		}
		return data as T;
	}
}

function git(...args: Array<string>): string {
	try {
		return execFileSync("git", args, { stdio: ["ignore", "pipe", "ignore"] })
			.toString()
			.trim();
	} catch {
		return "";
	}
}

/** Resolves to whether the tests passed. */
function runTests(command: Array<string>, run: Run): Promise<boolean> {
	const [program = "", ...args] = command;
	return new Promise((resolve, reject) => {
		const childEnv = { ...env };
		for (const key of ["FAILSTAGE_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"]) {
			delete childEnv[key];
		}
		const child = spawn(program, args, {
			stdio: "inherit",
			// npx is a script on Windows, which only a shell can start.
			shell: process.platform === "win32",
			env: { ...childEnv, FAILSTAGE_RUN: JSON.stringify(run) },
		});
		child.on("error", reject);
		child.on("exit", (code) => resolve(code === 0));
	});
}

const sleep = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

async function finalResult(client: Client, id: string): Promise<Experiment> {
	for (let attempt = 0; attempt < 60; attempt++) {
		const experiment = await client.call<Experiment>(`/experiments/${id}`);
		if (experiment.status === "done") {
			return experiment;
		}
		await sleep(500);
	}
	throw new Error("The result wasn't ready after 30 seconds.");
}

interface Settings {
	client: Client;
	command: Array<string>;
	timeout: number;
	branch: string;
	commit: string;
	base: string;
	baselineId: string | undefined;
	origins: Array<string>;
}

async function runScenario(scenario: Scenario, settings: Settings): Promise<Verdict> {
	const { client, command, timeout, branch, commit, base } = settings;
	const label = `ci-${crypto.randomUUID()}`;
	const query = new URLSearchParams({ scenario: scenario.name, branch: base });
	const earlier = await client.call<Array<Experiment>>(`/experiments?${query}`);
	const previous = earlier.find((e) => e.status === "done") ?? null;
	const started = await client.call<Experiment>("/experiments", "POST", {
		name: scenario.name,
		failures: scenario.failures,
		baselineId: settings.baselineId,
		label,
		durationSec: timeout,
		reload: false,
		context: { scenario: scenario.name, branch, commit },
	});
	const stop = () => client.call("/stop", "POST", { id: started.id });
	const onSignal = () => {
		stop().then(
			() => process.exit(130),
			() => process.exit(130),
		);
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	let passed: boolean;
	// This machine's clock decides, as in the browser. The server's may differ.
	const since = Date.now();
	const until = since + timeout * 1000;
	try {
		passed = await runTests([...command, ...scenario.args], {
			label,
			baseline: false,
			origins: settings.origins,
			faults: started.failures.map((failure) => ({
				...failure,
				...windowOf(failure, since, until),
				experimentId: started.id,
			})),
		});
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await stop();
	}
	const verdict = judge(scenario, await finalResult(client, started.id), previous, passed);
	if (Date.now() > until) {
		verdict.inconclusive = verdict.inconclusive || !verdict.problems.length;
		verdict.problems.push(
			`The tests took longer than the outage, which ends after ${timeout} seconds. Raise "timeout".`,
		);
	}
	return verdict;
}

const escapeHtml = (text: string) =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

async function writeReport(folder: string, verdicts: Array<Verdict>, client: Client) {
	const sections: Array<string> = [];
	for (const { scenario, experiment, problems } of verdicts) {
		sections.push(
			`<h2>${escapeHtml(scenario.name)}: ${problems.length > 0 ? "failed" : "passed"}</h2>`,
			`<ul>${problems.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>`,
		);
		for (const r of experiment.result?.routes.filter((route) => route.hasDuring) ?? []) {
			const pictures = await Promise.all(
				["before", "during"].map(async (phase) => {
					const query = new URLSearchParams({ experiment: experiment.id, route: r.route, phase });
					const picture = await client.call<PageSnapshot>(`/snapshot?${query}`).catch(() => null);
					const html = picture ? safePicture(picture.html) : "";
					return `<figure><figcaption>${phase}</figcaption><iframe sandbox srcdoc="${escapeHtml(html)}"></iframe></figure>`;
				}),
			);
			sections.push(
				`<h3>${escapeHtml(r.route)}: ${r.severity}</h3><div>${pictures.join("")}</div>`,
			);
		}
	}
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		`${folder}/index.html`,
		`<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; frame-src 'none'"><title>Failstage report</title><style>body{font:15px system-ui;margin:32px}div{display:flex;gap:16px}figure{flex:1;margin:0}iframe{width:100%;height:480px;border:1px solid #ccc}</style><h1>Failstage report</h1>${sections.join("\n")}</html>`,
	);
}

/** Updates the earlier comment, so that a pull request has only one. */
async function comment(markdown: string): Promise<void> {
	const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository, GITHUB_EVENT_PATH: path } = env;
	const event = path
		? (JSON.parse(readFileSync(path, "utf8")) as { pull_request?: { number: number } })
		: {};
	if (!token || !repository || !event.pull_request) {
		console.warn(
			"failstage: no comment, because this isn't a pull request or GITHUB_TOKEN is missing.",
		);
		return;
	}
	const api = `${env["GITHUB_API_URL"] ?? "https://api.github.com"}/repos/${repository}/issues`;
	const send = async (url: string, method: string, body?: object): Promise<unknown> => {
		const response = await fetch(url, {
			method,
			headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
			...(body ? { body: JSON.stringify(body) } : null),
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) {
			throw new Error(`GitHub answered with HTTP ${response.status} when commenting.`);
		}
		return response.json();
	};
	const list = `${api}/${event.pull_request.number}/comments`;
	const existing = (await send(`${list}?per_page=100`, "GET")) as Array<{
		id: number;
		body: string;
	}>;
	const own = existing.find((c) => c.body.startsWith(COMMENT_MARKER));
	await (own
		? send(`${api}/comments/${own.id}`, "PATCH", { body: markdown })
		: send(list, "POST", { body: markdown }));
}

interface SweepOptions {
	limit: number;
	faults: ReadonlyArray<FaultType>;
	services: Array<string> | undefined;
}

function sweepOptions(values: {
	limit: string;
	fault?: Array<string> | undefined;
	service?: Array<string> | undefined;
}): SweepOptions {
	const limit = Number(values.limit);
	if (!Number.isInteger(limit) || limit < 1) {
		fatal("--limit must be a whole number above 0.");
	}
	const faults = (values.fault ?? COMMON_FAULTS).map(
		(name) =>
			FAULT_TYPES.find((type) => type === name) ??
			fatal(`--fault must be one of: ${FAULT_TYPES.join(", ")}.`),
	);
	return { limit, faults, services: values.service };
}

async function gapsOf(client: Client, { faults, services }: SweepOptions) {
	const { resilience } = await client.call<Overview>("/overview");
	const unknown = services?.find((name) => !resilience.some((s) => s.origin === name));
	if (unknown !== undefined) {
		fatal(`no requests to ${unknown} have been recorded.`);
	}
	return findGaps(
		resilience.filter((s) => !services || services.includes(s.origin)),
		faults,
	);
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		allowNegative: true,
		options: {
			config: { type: "string", default: "failstage.json" },
			scenario: { type: "string", multiple: true },
			base: { type: "string" },
			report: { type: "string" },
			comment: { type: "boolean", default: false },
			baseline: { type: "boolean", default: true },
			limit: { type: "string", default: "5" },
			fault: { type: "string", multiple: true },
			service: { type: "string", multiple: true },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	const [command = ""] = positionals;
	if (values.help || !["run", "sweep"].includes(command)) {
		console.log(HELP);
		process.exit(values.help ? 0 : 2);
	}
	const isSweep = command === "sweep";
	const options = sweepOptions(values);
	const hasConfig = existsSync(values.config);
	if (!hasConfig && !isSweep) {
		fatal(`${values.config} doesn't exist.`);
	}
	const config = parseConfig(
		hasConfig ? JSON.parse(readFileSync(values.config, "utf8")) : {},
		!isSweep,
	);
	const server = (env["FAILSTAGE_URL"] ?? config.server ?? "").replace(/\/+$/, "");
	const token = env["FAILSTAGE_TOKEN"];
	if (!server || !token) {
		fatal("set FAILSTAGE_URL and FAILSTAGE_TOKEN.");
	}
	const { protocol, hostname } = new URL(server);
	if (protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname)) {
		fatal("the server's address must start with https://, or the token could be read on the way.");
	}
	const { scenario: names } = values;
	if (isSweep && names) {
		fatal("--scenario is for run. A sweep makes its own scenarios.");
	}
	const missing = names?.find((name) => !config.scenarios.some((s) => s.name === name));
	if (missing !== undefined) {
		fatal(`there is no scenario called "${missing}".`);
	}
	const client = new Client(server, token);
	const project = await client.call<Project>("");

	let baselineId: string | undefined;
	if (values.baseline) {
		console.log("\nfailstage: running the tests without an outage");
		const run = {
			origins: project.origins,
			label: `ci-${crypto.randomUUID()}`,
			faults: [],
			baseline: true,
		};
		baselineId = run.label;
		await client.call("/baseline", "POST", { label: run.label });
		if (!(await runTests(config.command, run))) {
			fatal("the tests fail even without an outage. Fix them first.");
		}
	}
	const settings: Settings = {
		client,
		command: config.command,
		baselineId,
		origins: project.origins,
		timeout: config.timeout,
		branch: env["GITHUB_HEAD_REF"] || env["GITHUB_REF_NAME"] || git("branch", "--show-current"),
		commit: env["GITHUB_SHA"] || git("rev-parse", "HEAD"),
		base: values.base ?? (env["GITHUB_BASE_REF"] || "main"),
	};
	// The first run may have shown requests that weren't known before.
	const scenarios = isSweep
		? (await gapsOf(client, options)).slice(0, options.limit).map(sweepScenario)
		: config.scenarios.filter((s) => !names || names.includes(s.name));
	if (scenarios.length === 0) {
		console.log("\nfailstage: nothing left to try. Every failure of these kinds has a result.");
		return;
	}
	const verdicts: Array<Verdict> = [];
	for (const scenario of scenarios) {
		console.log(`\nfailstage: ${scenario.name}`);
		verdicts.push(await runScenario(scenario, settings));
	}

	if (isSweep && verdicts.every((v) => v.experiment.sessionIds.length === 0)) {
		fatal(verdicts[0]?.problems[0] ?? "no page connected.");
	}
	const linkTo = (e: Experiment) => resultLink(server, project.id, e.id);
	const markdown = isSweep
		? sweepMarkdown(verdicts, (await gapsOf(client, options)).length, linkTo)
		: toMarkdown(verdicts, linkTo);
	console.log(`\n${markdown.replace(`${COMMENT_MARKER}\n\n`, "")}\n`);
	if (env["GITHUB_STEP_SUMMARY"]) {
		appendFileSync(env["GITHUB_STEP_SUMMARY"], `${markdown}\n`);
	}
	if (values.report) {
		await writeReport(values.report, verdicts, client);
	}
	if (values.comment) {
		await comment(markdown);
	}
	process.exitCode = isSweep
		? 0
		: verdicts.some((v) => v.problems.length && !v.inconclusive)
			? 1
			: verdicts.some((v) => v.inconclusive)
				? 3
				: 0;
}

main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	fatal(error instanceof ConfigError ? `the scenarios file isn't right. ${message}` : message);
});
