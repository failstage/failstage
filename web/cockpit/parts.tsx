import { Fragment, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type {
	Experiment,
	Journey,
	PageSnapshot,
	RouteResult,
	Severity,
} from "../../src/shared/protocol.ts";
import {
	duration,
	evidence,
	issueFor,
	newIssueUrl,
	percent,
	resultLink,
	safePicture,
} from "../../src/shared/report.ts";
import { call } from "./api.ts";

export { describeFailures, describeFault, duration, percent } from "../../src/shared/report.ts";

const STATUS: Record<Severity, { label: string; color: string; path: string }> = {
	broken: { label: "Broken", color: "var(--critical)", path: "M4 4l8 8M12 4l-8 8" },
	degraded: { label: "Degraded", color: "var(--warning)", path: "M8 2.5v7M8 12.2v1.3" },
	resilient: { label: "Resilient", color: "var(--good)", path: "M3 8.5l3.5 3.5L13 4.5" },
	unaffected: { label: "Unaffected", color: "var(--ink-2)", path: "M3 8h10" },
	untested: { label: "Inconclusive", color: "var(--ink-2)", path: "M8 7.9v.2" },
};

export function Status({ severity }: { severity: Severity }) {
	const { label, color, path } = STATUS[severity];
	return (
		<span className="status">
			<svg
				width="16"
				height="16"
				viewBox="0 0 16 16"
				fill="none"
				stroke={color}
				strokeWidth="2.5"
				strokeLinecap="round"
				aria-hidden="true"
			>
				<path d={path} />
			</svg>
			{label}
		</span>
	);
}

/** Lets long paths wrap after a slash, but never right after the first one. */
export function Route({ path }: { path: string }) {
	return path.split(/(?<=[^/]\/)/).map((part, i) => (
		<Fragment key={i}>
			<span className="part">{part}</span>
			<wbr />
		</Fragment>
	));
}

/** The address of a service. Without https://, which nearly all of them have. */
export function Service({ origin }: { origin: string }) {
	return <span className="mono">{origin.replace(/^https:\/\//, "")}</span>;
}

export function Empty({ title, children }: { title: string; children: ReactNode }) {
	return (
		<div className="empty">
			<h3>{title}</h3>
			<p className="muted">{children}</p>
		</div>
	);
}

export function Meter({ value }: { value: number }) {
	return (
		<span className="meter">
			<i>
				<b style={{ width: `${value}%` }} />
			</i>
			<span className="num">{value}</span>
		</span>
	);
}

export function JourneyLine({
	journey,
	hitAt,
	blocks,
}: {
	journey: Journey;
	hitAt: number | null;
	blocks: boolean;
}) {
	return (
		<div className="journey">
			{journey.steps.map((step, i) => (
				<span key={step} className="row" style={{ gap: 6 }}>
					{i > 0 && (
						<svg className="arrow" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
							<path d="M2.5 8h11M9.5 4l4 4-4 4" />
						</svg>
					)}
					<span
						className="step mono"
						data-hit={i === hitAt}
						data-after={blocks && hitAt !== null && i > hitAt}
					>
						{step}
					</span>
				</span>
			))}
			<span className="muted">
				{journey.name ?? `${journey.sessions} ${journey.sessions === 1 ? "session" : "sessions"}`}
			</span>
		</div>
	);
}

function Picture({ title, url }: { title: string; url: string }) {
	const [picture, setPicture] = useState<PageSnapshot | null>(null);
	const [scale, setScale] = useState(0.3);
	const box = useRef<HTMLDivElement>(null);
	useEffect(() => {
		let current = true;
		call<PageSnapshot>(url).then(
			(p) => current && setPicture(p),
			() => current && setPicture(null),
		);
		return () => {
			current = false;
		};
	}, [url]);
	useEffect(() => {
		if (!box.current || !picture) {
			return undefined;
		}
		const observer = new ResizeObserver(([entry]) => {
			if (entry) {
				setScale(entry.contentRect.width / picture.width);
			}
		});
		observer.observe(box.current);
		return () => observer.disconnect();
	}, [picture]);
	return (
		<div className="stack" style={{ gap: 6 }}>
			<h3>{title}</h3>
			{picture?.html ? (
				<div className="picture" ref={box} style={{ height: picture.height * scale }}>
					<iframe
						title={title}
						sandbox=""
						srcDoc={safePicture(picture.html)}
						style={{ width: picture.width, height: picture.height, transform: `scale(${scale})` }}
					/>
				</div>
			) : (
				<p className="muted">
					{picture
						? "This page was too large to picture. Its text was still measured."
						: "No picture was captured."}
				</p>
			)}
		</div>
	);
}

const VERDICT: Record<RouteResult["verdict"], string> = {
	"as-predicted": "As predicted",
	surprise: "Surprise: not predicted",
	"not-hit": "Predicted, but not hit",
	untested: "Evidence incomplete",
};

/** What went wrong on a page, and a ready-made issue about it. */
function Findings({
	projectId,
	experiment,
	route,
	repository,
}: {
	projectId: string;
	experiment: Experiment;
	route: RouteResult;
	repository: string;
}) {
	const link = resultLink(location.origin, projectId, experiment.id);
	const issue = issueFor(experiment, route, link);
	return (
		<div className="finding">
			<div className="row">
				<Status severity={route.severity} />
				<strong className="mono">{route.route}</strong>
				<span className="end row">
					{repository && (
						<a href={newIssueUrl(repository, issue)} target="_blank" rel="noreferrer">
							Create issue
						</a>
					)}
					<CopyButton className="link" text={`# ${issue.title}\n\n${issue.body}`}>
						Copy as issue
					</CopyButton>
				</span>
			</div>
			<ul>
				{evidence(route).map((line) => (
					<li key={line}>{line.replaceAll("`", "")}</li>
				))}
			</ul>
		</div>
	);
}

const RECOVERED = new Map<boolean | null | undefined, string>([
	[true, "Yes"],
	[false, "No"],
]);

export function Results({
	projectId,
	experiment,
	repository,
}: {
	projectId: string;
	experiment: Experiment;
	repository: string;
}) {
	const { result, prediction } = experiment;
	const [open, setOpen] = useState<string | null>(null);
	if (!result) {
		return null;
	}
	const findings =
		experiment.status === "done"
			? result.routes.filter((r) => r.severity === "broken" || r.severity === "degraded")
			: [];
	const pictured =
		result.routes.find((r) => r.route === open) ?? result.routes.find((r) => r.hasDuring);
	const base = `/projects/${projectId}/snapshot?experiment=${experiment.id}&route=${encodeURIComponent(pictured?.route ?? "")}`;
	return (
		<div className="stack">
			<div className="row" style={{ gap: 32 }}>
				<div>
					<div className="score">{result.score}</div>
					<div className="muted">Observed blast radius</div>
				</div>
				<div>
					<div className="score muted">{prediction.score}</div>
					<div className="muted">Predicted</div>
				</div>
				<p className="muted" style={{ flex: 1, minWidth: 220 }}>
					{result.unknownExposure
						? "No exposure estimate yet."
						: result.coverage < 1
							? `${percent(result.coverage)} of the traffic at risk has been tested. The observed number can rise until every affected page is visited.`
							: "Faults reached every page at risk."}
					{result.visitedCoverage !== undefined &&
						!result.unknownExposure &&
						" Visited " + percent(result.visitedCoverage) + "."}
					{result.baselineAt &&
						" Baseline from " + new Date(result.baselineAt).toLocaleString() + "."}
					{result.dropped ? " Events dropped during this run. Repeat it." : null}
					{result.missedStages?.length
						? " No hit at " + result.missedStages.join(", ") + " s."
						: null}
				</p>
			</div>
			{result.routes.length > 0 && (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Page</th>
								<th>Outcome</th>
								<th>Prediction</th>
								<th className="num">Failed requests</th>
								<th className="num">Text lost</th>
								<th className="num">Ready in</th>
								<th title="Whether an open page healed by itself after the outage">Recovered</th>
								<th>New errors</th>
								<th />
							</tr>
						</thead>
						<tbody>
							{result.routes.map((r) => (
								<tr key={r.route}>
									<td className="mono">{r.route}</td>
									<td>
										<Status severity={r.severity} />
									</td>
									<td>
										{VERDICT[r.verdict]}{" "}
										{percent(prediction.routes.find((p) => p.route === r.route)?.exposure ?? 0)}
										<details>
											<summary>Evidence</summary>
											{r.hasBefore ? "Baseline available" : "No baseline"}
											{r.hits?.map((h) => (
												<div key={JSON.stringify(h)}>
													{h.count} × {h.method} {h.origin}
													{h.path} · stage at {h.stage}s
												</div>
											))}
											{r.missingChecks?.map((c) => (
												<div key={c}>Missing check · {c}</div>
											))}
											{r.invalidChecks?.map((c) => (
												<div key={c}>Invalid check · {c}</div>
											))}
											{r.checks?.map((c) => (
												<div key={c.label}>
													{c.ok ? "Pass" : "Fail"} · {c.label}
												</div>
											))}
										</details>
									</td>
									<td className="num">{r.faultedRequests}</td>
									<td className="num">{r.contentLoss === null ? "–" : percent(r.contentLoss)}</td>
									<td className="num">
										{duration(r.settleMs)}
										{r.baselineSettleMs !== null && (
											<span className="muted"> / {duration(r.baselineSettleMs)}</span>
										)}
									</td>
									<td>{RECOVERED.get(r.recovered) ?? "–"}</td>
									<td className="mono">{r.errors.join("; ") || "–"}</td>
									<td>
										{r.hasDuring && (
											<button type="button" className="link" onClick={() => setOpen(r.route)}>
												Compare
											</button>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{findings.length > 0 && (
				<div className="stack" style={{ gap: 10 }}>
					<h2>What to fix</h2>
					{findings.map((r) => (
						<Findings
							key={r.route}
							projectId={projectId}
							experiment={experiment}
							route={r}
							repository={repository}
						/>
					))}
				</div>
			)}
			{pictured?.hasDuring && (
				<div className="stack" style={{ gap: 10 }}>
					<h2>
						<span className="mono">{pictured.route}</span> before and during
					</h2>
					<div className="pictures">
						<Picture title="Before" url={`${base}&phase=before`} />
						{/* The page is captured again on each visit, so refetch when more requests failed. */}
						<Picture
							title="During the outage"
							url={`${base}&phase=during&n=${pictured.faultedRequests}`}
						/>
					</div>
				</div>
			)}
			{result.journeys.length > 0 && (
				<div className="stack" style={{ gap: 10 }}>
					<h2>Journeys</h2>
					{result.journeys.map((j) => (
						<div key={j.steps.join()} className="row">
							<Status severity={j.outcome} />
							<JourneyLine journey={j} hitAt={j.brokenAt} blocks />
						</div>
					))}
				</div>
			)}
		</div>
	);
}

/** Holds the page's shape until the first data arrives. */
export function Loading() {
	return (
		<div className="panel loading" role="status">
			<span className="hidden">Loading</span>
			<div />
			<div />
			<div />
			<div />
		</div>
	);
}

export function CopyButton({
	text,
	className,
	children,
}: {
	text: string;
	className?: string;
	children: string;
}) {
	const [result, setResult] = useState("");
	useEffect(() => {
		if (!result) {
			return undefined;
		}
		const timer = setTimeout(() => setResult(""), 2000);
		return () => clearTimeout(timer);
	}, [result]);
	return (
		<button
			type="button"
			className={className}
			onClick={() => {
				navigator.clipboard.writeText(text).then(
					() => setResult("Copied"),
					() => setResult("Couldn't copy"),
				);
			}}
		>
			<span aria-live="polite">{result || children}</span>
		</button>
	);
}
