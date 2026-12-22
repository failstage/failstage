import { useEffect, useMemo, useState } from "react";
import { targetKey } from "../../src/shared/paths.ts";
import type {
	EndpointStats,
	Experiment,
	Fault,
	FaultType,
	LiveSession,
	Prediction,
	RouteStats,
	Target,
	TelemetryEvent,
} from "../../src/shared/protocol.ts";
import { call, errorText } from "./api.ts";
import type { FeedItem, ProjectState } from "./live.ts";
import {
	describeFault,
	describeTargets,
	duration,
	JourneyLine,
	Meter,
	percent,
	Results,
	Status,
} from "./parts.tsx";

const MAX_COLUMNS = 8;

/** Which pages call which endpoints. Rows are chosen for the next outage. */
function DependencyMatrix({
	endpoints,
	routes,
	chosen,
	onToggle,
}: {
	endpoints: Array<EndpointStats>;
	routes: Array<RouteStats>;
	chosen: Set<string>;
	onToggle: (keys: Array<string>, on: boolean) => void;
}) {
	const columns = routes.slice(0, MAX_COLUMNS);
	const origins = [...new Set(endpoints.map((e) => e.origin))];
	return (
		<div className="scroll">
			<table className="matrix">
				<thead>
					<tr>
						<th>Endpoint</th>
						<th>Worst case</th>
						<th>Last test</th>
						{columns.map((r) => (
							<th key={r.route} className="route mono" title={`${percent(r.traffic)} of visits`}>
								{r.route}
							</th>
						))}
					</tr>
				</thead>
				{origins.map((origin) => {
					const rows = endpoints.filter((e) => e.origin === origin);
					const keys = rows.map(targetKey);
					const all = keys.every((key) => chosen.has(key));
					return (
						<tbody key={origin}>
							<tr>
								<td colSpan={3 + columns.length}>
									<label className="check">
										<input type="checkbox" checked={all} onChange={() => onToggle(keys, !all)} />
										<strong>{origin}</strong>
										<span className="muted">whole service</span>
									</label>
								</td>
							</tr>
							{rows.map((e) => {
								const key = targetKey(e);
								return (
									<tr key={key} data-on={chosen.has(key)}>
										<td>
											<label className="check">
												<input
													type="checkbox"
													checked={chosen.has(key)}
													onChange={() => onToggle([key], !chosen.has(key))}
												/>
												<span className="mono">
													<span className="muted">{e.method}</span> {e.path}
												</span>
											</label>
										</td>
										<td>
											<Meter value={e.score} />
										</td>
										<td className="num">
											{e.lastTest ? e.lastTest.score : <span className="muted">–</span>}
										</td>
										{columns.map((r) => {
											const exposure = e.routes.find((x) => x.route === r.route)?.exposure ?? 0;
											return (
												<td
													key={r.route}
													className="cell"
													title={`${percent(exposure)} of visits to ${r.route} call ${e.method} ${e.path}`}
												>
													<span
														style={{
															background:
																exposure > 0
																	? `rgb(var(--cell) / ${0.1 + exposure * 0.35})`
																	: "none",
														}}
													>
														{exposure > 0 ? percent(exposure) : <span className="muted">·</span>}
													</span>
												</td>
											);
										})}
									</tr>
								);
							})}
						</tbody>
					);
				})}
			</table>
		</div>
	);
}

function PredictionView({ prediction }: { prediction: Prediction }) {
	const affected = prediction.routes.filter((r) => r.exposure > 0);
	const journeys = prediction.journeys.filter((j) => j.firstHit !== null);
	return (
		<section className="panel" aria-label="Prediction">
			<header>
				<h2>What should happen</h2>
				<span className="muted">Based on {prediction.visits} recorded page visits</span>
			</header>
			<div className="row" style={{ gap: 24 }}>
				<div>
					<div className="score">{prediction.score}</div>
					<div className="muted">Predicted blast radius</div>
				</div>
				<p className="muted" style={{ flex: 1, minWidth: 220 }}>
					The share of page visits, out of 100, that this outage could break. Pages without an
					earlier test count as broken.
				</p>
			</div>
			{affected.length === 0 ? (
				<p>No recorded page visit used these endpoints.</p>
			) : (
				<table>
					<thead>
						<tr>
							<th>Page</th>
							<th className="num">Share of traffic</th>
							<th className="num">Visits that call it</th>
							<th>Last time</th>
						</tr>
					</thead>
					<tbody>
						{affected.map((r) => (
							<tr key={r.route}>
								<td className="mono">{r.route}</td>
								<td className="num">{percent(r.traffic)}</td>
								<td className="num">{percent(r.exposure)}</td>
								<td>
									{r.known ? (
										<Status severity={r.known} />
									) : (
										<span className="muted">Never tested</span>
									)}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
			{journeys.length > 0 && (
				<>
					<h3>Journeys that depend on it</h3>
					{journeys.map((j) => (
						<JourneyLine key={j.steps.join()} journey={j} hitAt={j.firstHit} blocks={false} />
					))}
				</>
			)}
		</section>
	);
}

function Countdown({ until }: { until: number }) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 500);
		return () => clearInterval(timer);
	}, []);
	const left = Math.max(0, Math.ceil((until - now) / 1000));
	return (
		<span className="num">
			{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} left
		</span>
	);
}

function Running({ projectId, experiment }: { projectId: string; experiment: Experiment }) {
	const [error, setError] = useState("");
	const live = experiment.status === "running";
	return (
		<section className={`panel ${live ? "running" : ""}`} aria-label="Outage in progress">
			<header>
				<div>
					<h2>{experiment.name}</h2>
					<span className="muted">
						Affecting {experiment.sessionIds.length}{" "}
						{experiment.sessionIds.length === 1 ? "session" : "sessions"}
					</span>
				</div>
				{live ? (
					<div className="row">
						<Countdown until={experiment.endsAt} />
						<button
							type="button"
							className="danger"
							onClick={() => {
								call(`/projects/${projectId}/stop`, "POST", { id: experiment.id }).catch(
									(error_: unknown) => setError(errorText(error_)),
								);
							}}
						>
							Stop outage
						</button>
					</div>
				) : (
					<span className="muted">Outage over. Collecting the last events…</span>
				)}
			</header>
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			<Results projectId={projectId} experiment={experiment} />
		</section>
	);
}

const FAULTS: Array<[FaultType, string]> = [
	["down", "Unreachable"],
	["http", "Returns an error"],
	["latency", "Responds slowly"],
	["hang", "Never responds"],
	["empty", "Returns nothing"],
	["malformed", "Returns broken JSON"],
	["partial", "Returns incomplete data"],
];

function Launch({
	projectId,
	targets,
	sessions,
	blocked,
}: {
	projectId: string;
	targets: Array<Target>;
	sessions: Array<LiveSession>;
	blocked: boolean;
}) {
	const [picked, setPicked] = useState<Set<string>>(new Set());
	const [fault, setFault] = useState<Fault>({
		type: "down",
		status: 503,
		latencyMs: 5000,
		probability: 1,
	});
	const [durationSec, setDurationSec] = useState(120);
	const [reload, setReload] = useState(false);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const active = sessions.filter((s) => picked.has(s.sessionId));

	let hint = "";
	if (blocked) {
		hint = "An outage is already running.";
	} else if (targets.length === 0) {
		hint = "Choose an endpoint in the table.";
	} else if (active.length === 0) {
		hint = "Choose at least one session.";
	}

	async function start() {
		setBusy(true);
		setError("");
		try {
			await call(`/projects/${projectId}/experiments`, "POST", {
				name: `${describeTargets(targets)}: ${describeFault(fault).toLowerCase()}`,
				targets,
				fault,
				durationSec,
				reload,
				sessionIds: active.map((s) => s.sessionId),
			});
		} catch (error_) {
			setError(errorText(error_));
		}
		setBusy(false);
	}

	return (
		<section className="panel" aria-label="Start an outage">
			<h2>Sessions online</h2>
			{sessions.length === 0 ? (
				<p className="muted">
					Nobody has a page open right now. Open your app in another tab to see it here.
				</p>
			) : (
				<div className="sessions">
					{sessions.map((s) => (
						<div key={s.sessionId} className="row" style={{ flexWrap: "nowrap" }}>
							<label className="check who">
								<input
									type="checkbox"
									checked={picked.has(s.sessionId)}
									onChange={() => {
										const next = new Set(picked);
										if (!next.delete(s.sessionId)) {
											next.add(s.sessionId);
										}
										setPicked(next);
									}}
								/>
								<div>
									<div>
										<strong className="mono">{s.code}</strong> {s.label || s.browser}
									</div>
									<div className="mono muted">{s.route}</div>
								</div>
							</label>
							<button
								type="button"
								className="link"
								title="Shows this code in the browser tab"
								onClick={() => {
									call(`/projects/${projectId}/identify`, "POST", { sessionId: s.sessionId }).catch(
										(error_: unknown) => setError(errorText(error_)),
									);
								}}
							>
								Identify
							</button>
						</div>
					))}
				</div>
			)}
			<h2>Failure</h2>
			<label className="field">
				<span>The service</span>
				<select
					value={fault.type}
					onChange={(e) => setFault({ ...fault, type: e.target.value as FaultType })}
				>
					{FAULTS.map(([type, name]) => (
						<option key={type} value={type}>
							{name}
						</option>
					))}
				</select>
			</label>
			{fault.type === "http" && (
				<label className="field">
					<span>Status code</span>
					<select
						value={fault.status}
						onChange={(e) => setFault({ ...fault, status: Number(e.target.value) })}
					>
						{[500, 502, 503, 504, 429, 401, 403, 404].map((status) => (
							<option key={status}>{status}</option>
						))}
					</select>
				</label>
			)}
			{fault.type === "latency" && (
				<label className="field">
					<span>Added delay</span>
					<select
						value={fault.latencyMs}
						onChange={(e) => setFault({ ...fault, latencyMs: Number(e.target.value) })}
					>
						{[1000, 3000, 5000, 10_000, 30_000].map((ms) => (
							<option key={ms} value={ms}>
								{ms / 1000} seconds
							</option>
						))}
					</select>
				</label>
			)}
			<label className="field">
				<span>Requests affected</span>
				<select
					value={fault.probability}
					onChange={(e) => setFault({ ...fault, probability: Number(e.target.value) })}
				>
					{[1, 0.5, 0.25, 0.1].map((p) => (
						<option key={p} value={p}>
							{p === 1 ? "All" : percent(p)}
						</option>
					))}
				</select>
			</label>
			<label className="field">
				<span>Stops by itself after</span>
				<select value={durationSec} onChange={(e) => setDurationSec(Number(e.target.value))}>
					{[30, 60, 120, 300, 900].map((s) => (
						<option key={s} value={s}>
							{s < 60 ? `${s} seconds` : `${s / 60} ${s === 60 ? "minute" : "minutes"}`}
						</option>
					))}
				</select>
			</label>
			<label className="check">
				<input type="checkbox" checked={reload} onChange={() => setReload(!reload)} />
				Reload the pages when it starts
			</label>
			<button type="button" className="danger" disabled={hint !== "" || busy} onClick={start}>
				Start outage
			</button>
			{hint && <p className="muted">{hint}</p>}
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

function describeEvent(e: TelemetryEvent): string {
	switch (e.k) {
		case "visit":
			return `opened ${e.route}`;
		case "request":
			return `${e.method} ${e.path} ${e.faulted ? "failed on purpose" : e.status || "no response"} (${duration(e.ms)})`;
		case "error":
			return `${e.name}: ${e.message}`;
		case "settle":
			return `${e.route} ready in ${duration(e.ms)}`;
		case "vital":
			return `${e.name} ${e.name === "LCP" ? duration(e.value) : e.value.toFixed(3)} on ${e.route}`;
	}
}

function Feed({ feed }: { feed: Array<FeedItem> }) {
	return (
		<section className="panel" aria-label="Live activity">
			<h2>Live activity</h2>
			<div className="feed mono">
				{feed.length === 0 && <span className="muted">Waiting for activity.</span>}
				{feed.map((item) => (
					<div key={item.id}>
						<strong>{item.code}</strong> {describeEvent(item.event)}
					</div>
				))}
			</div>
		</section>
	);
}

export function OutageView({ projectId, state }: { projectId: string; state: ProjectState }) {
	const { overview, running, sessions, feed } = state;
	const [chosen, setChosen] = useState<Set<string>>(new Set());
	const [prediction, setPrediction] = useState<Prediction | null>(null);
	const [error, setError] = useState("");
	const endpoints = overview?.endpoints;
	const key = [...chosen].sort().join("\n");
	const targets = useMemo<Array<Target>>(
		() =>
			(endpoints ?? [])
				.filter((e) => key.split("\n").includes(targetKey(e)))
				.map(({ method, origin, path }) => ({ method, origin, path })),
		[endpoints, key],
	);
	// Runs again when new history arrives, so the prediction stays current.
	useEffect(() => {
		if (targets.length === 0) {
			return undefined;
		}
		let current = true;
		call<Prediction>(`/projects/${projectId}/predict`, "POST", { targets }).then(
			(p) => {
				if (current) {
					setPrediction(p);
					setError("");
				}
			},
			(error_: unknown) => current && setError(errorText(error_)),
		);
		return () => {
			current = false;
		};
	}, [projectId, targets]);

	if (!overview) {
		return <p className="muted">Loading…</p>;
	}
	return (
		<div className="columns">
			<div className="stack">
				{running.map((e) => (
					<Running key={e.id} projectId={projectId} experiment={e} />
				))}
				<section className="panel" aria-label="Endpoints">
					<header>
						<h2>What each page depends on</h2>
						<span className="muted">
							Share of page visits that call each endpoint, last 30 days
						</span>
					</header>
					{overview.endpoints.length === 0 ? (
						<p className="muted">
							No requests recorded yet. Click through your app and they will appear here.
						</p>
					) : (
						<DependencyMatrix
							endpoints={overview.endpoints}
							routes={overview.routes}
							chosen={chosen}
							onToggle={(keys, on) => {
								const next = new Set(chosen);
								for (const k of keys) {
									if (on) {
										next.add(k);
									} else {
										next.delete(k);
									}
								}
								setChosen(next);
							}}
						/>
					)}
					{overview.routes.length > MAX_COLUMNS && (
						<p className="muted">
							Showing the {MAX_COLUMNS} busiest of {overview.routes.length} pages.
						</p>
					)}
				</section>
				{error && (
					<p className="error" role="alert">
						{error}
					</p>
				)}
				{targets.length > 0 && prediction && <PredictionView prediction={prediction} />}
			</div>
			<div className="stack">
				<Launch
					projectId={projectId}
					targets={targets}
					sessions={sessions}
					blocked={running.some((e) => e.status === "running")}
				/>
				<Feed feed={feed} />
			</div>
		</div>
	);
}
