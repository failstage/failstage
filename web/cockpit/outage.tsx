import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { defaultFault } from "../../src/shared/gaps.ts";
import { targetKey } from "../../src/shared/paths.ts";
import { unfoldEvenly } from "../../src/shared/stages.ts";
import type { Plan } from "./resilience.tsx";
import type {
	EndpointStats,
	Experiment,
	Failure,
	Fault,
	FaultType,
	LiveSession,
	Prediction,
	RouteStats,
	Suggestion,
	Target,
	TelemetryEvent,
} from "../../src/shared/protocol.ts";
import { call, errorText } from "./api.ts";
import type { FeedItem, ProjectState } from "./live.ts";
import { CollapseIcon, useCollapsed } from "./collapse.tsx";
import { Choice, Segments } from "./menu.tsx";
import type { Option } from "./menu.tsx";
import {
	describeFailures,
	describeFault,
	duration,
	Empty,
	JourneyLine,
	Meter,
	percent,
	Results,
	Route,
	Status,
	Loading,
} from "./parts.tsx";

const MAX_COLUMNS = 8;
const MIN_COLUMNS = 3;

/** Shows as many columns as fit. On phones the last few scroll sideways. */
function useColumns(endpoints: Array<EndpointStats>, routes: Array<RouteStats>) {
	const box = useRef<HTMLDivElement>(null);
	const [count, setCount] = useState(MAX_COLUMNS);
	useLayoutEffect(() => {
		const { current } = box;
		if (current && count > MIN_COLUMNS && current.scrollWidth > current.clientWidth) {
			setCount(count - 1);
		}
	}, [count, endpoints, routes]);
	useEffect(() => {
		let width = box.current?.clientWidth ?? 0;
		const observer = new ResizeObserver(([entry]) => {
			// A scrollbar that comes and goes is not a reason to start over.
			if (entry && Math.abs(entry.contentRect.width - width) > 20) {
				({ width } = entry.contentRect);
				setCount(MAX_COLUMNS);
			}
		});
		if (box.current) {
			observer.observe(box.current);
		}
		return () => observer.disconnect();
	}, []);
	return { box, count };
}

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
	const { box, count } = useColumns(endpoints, routes);
	const columns = routes.slice(0, count);
	const tested = endpoints.some((e) => e.lastTest);
	const origins = [...new Set(endpoints.map((e) => e.origin))];
	return (
		<>
			<div className="scroll" ref={box}>
				<table className="matrix">
					<thead>
						<tr>
							<th>Endpoint</th>
							<th title="Page visits out of 100 that could break">At risk</th>
							{tested && (
								<th
									className="num"
									title="Page visits out of 100 that broke in the last test that covered most of them"
								>
									Last test
								</th>
							)}
							{columns.map((r) => (
								<th
									key={r.route}
									className="route mono"
									title={`${r.route}, ${percent(r.traffic)} of visits`}
								>
									<span>
										<Route path={r.route} />
									</span>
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
									<td colSpan={(tested ? 3 : 2) + columns.length}>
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
													<span className="path mono">
														<span className="muted">{e.method}</span> <Route path={e.path} />
													</span>
												</label>
											</td>
											<td>
												<Meter value={e.score} />
											</td>
											{tested && (
												<td className="num">
													{e.lastTest ? (
														<span
															title={`${describeFault(e.lastTest.fault)}, ${new Date(e.lastTest.at).toLocaleDateString()}`}
														>
															{e.lastTest.score}
														</span>
													) : (
														<span className="muted">–</span>
													)}
												</td>
											)}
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
			{routes.length > columns.length && (
				<p className="muted">
					Showing the {columns.length} busiest of {routes.length} pages.
				</p>
			)}
		</>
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
			<p className="muted">
				The number is the share of page visits, out of 100, that this outage could break. Pages
				without an earlier test of the same failure count as broken.
			</p>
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
		<span className="num countdown">
			{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} left
		</span>
	);
}

function Running({
	projectId,
	experiment,
	repository,
}: {
	projectId: string;
	experiment: Experiment;
	repository: string;
}) {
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
					<Countdown until={experiment.endsAt} />
				) : (
					<span className="muted">Outage over. Watching whether open pages recover…</span>
				)}
			</header>
			<Results projectId={projectId} experiment={experiment} repository={repository} />
		</section>
	);
}

const FAULTS: Array<Option<FaultType>> = [
	{ value: "down", name: "Unreachable", note: "The connection fails" },
	{ value: "http", name: "Returns an error", note: "Such as HTTP 503" },
	{ value: "latency", name: "Responds slowly", note: "Adds a delay to each response" },
	{ value: "hang", name: "Never responds", note: "Requests keep waiting" },
	{ value: "empty", name: "Returns nothing", note: "An empty response" },
	{ value: "malformed", name: "Returns broken JSON", note: "The response is cut off" },
	{
		value: "graphql",
		name: "Returns a GraphQL error",
		note: "Status 200, with errors and no data",
	},
	{ value: "partial", name: "Returns incomplete data", note: "Some of the data is missing" },
];
const STATUSES = [500, 502, 503, 504, 429, 401, 403, 404].map((value) => ({
	value,
	name: `HTTP ${value}`,
}));
const DELAYS = [1000, 3000, 5000, 10_000, 30_000].map((value) => ({
	value,
	name: `${value / 1000} ${value === 1000 ? "second" : "seconds"}`,
}));
const SHARES = [1, 0.5, 0.25, 0.1].map((value) => ({
	value,
	name: value === 1 ? "All of them" : percent(value),
}));
const MAX_STAGES = 5;
const TIMES = [30, 60, 120, 300, 900].map((value) => ({
	value,
	name: value < 60 ? `${value} s` : `${value / 60} min`,
}));

/** Endpoints that fail in the same way, or in the same stages one after another. */
interface Planned {
	targets: Array<Target>;
	faults: Array<Fault>;
}

/** How many real incidents go: a slow start, an outage, and a shaky recovery. */
const TYPICAL: { stages: Array<Fault>; last: Fault } = {
	stages: [defaultFault("latency"), defaultFault("down")],
	last: { ...defaultFault("down"), probability: 0.5 },
};

function Stages({
	stages,
	seconds,
	onChange,
}: {
	stages: Array<Fault>;
	seconds: number;
	onChange: (stages: Array<Fault>) => void;
}) {
	return (
		<div role="group" aria-label="Earlier stages">
			<h3>Stages, {seconds} s each</h3>
			<ol className="stages">
				{stages.map((stage, i) => (
					<li key={i}>
						<span>{describeFault(stage)}</span>
						<button
							type="button"
							className="link"
							aria-label={`Remove stage ${i + 1}`}
							onClick={() => onChange(stages.filter((_, at) => at !== i))}
						>
							Remove
						</button>
					</li>
				))}
				<li>The last stage, chosen below</li>
			</ol>
		</div>
	);
}

function Launch({
	projectId,
	targets,
	fault,
	setFault,
	stages,
	setStages,
	durationSec,
	setDurationSec,
	added,
	setAdded,
	failures,
	sessions,
	prediction,
	blocked,
	onClear,
}: {
	projectId: string;
	targets: Array<Target>;
	fault: Fault;
	setFault: (fault: Fault) => void;
	/** What happens to the current choice before `fault`. Often nothing. */
	stages: Array<Fault>;
	setStages: (stages: Array<Fault>) => void;
	durationSec: number;
	setDurationSec: (seconds: number) => void;
	/** Failures that are already part of the outage, besides the current choice. */
	added: Array<Planned>;
	setAdded: (added: Array<Planned>) => void;
	/** Everything that will fail. */
	failures: Array<Failure>;
	sessions: Array<LiveSession>;
	prediction: Prediction | null;
	blocked: boolean;
	onClear: () => void;
}) {
	const [picked, setPicked] = useState<Set<string>>(new Set());
	const [reload, setReload] = useState(false);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const active = sessions.filter((s) => picked.has(s.sessionId));

	let hint = "";
	if (blocked) {
		hint = "An outage is already running.";
	} else if (failures.length === 0) {
		hint = "Choose what should fail first.";
	} else if (active.length === 0) {
		hint = "Choose who sees it.";
	}

	async function start() {
		setBusy(true);
		setError("");
		try {
			await call(`/projects/${projectId}/experiments`, "POST", {
				name: describeFailures(failures),
				failures,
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
			<header>
				<h2>Your outage</h2>
				{targets.length > 0 && (
					<button type="button" className="link" onClick={onClear}>
						Clear
					</button>
				)}
			</header>
			{added.map(({ targets: others, faults }, i) => (
				<div key={i} className="added">
					<span>{describeFailures(unfoldEvenly(others, faults, durationSec))}</span>
					<button
						type="button"
						className="link"
						onClick={() => setAdded(added.filter((_, at) => at !== i))}
					>
						Remove
					</button>
				</div>
			))}
			{targets.length === 0 ? (
				<p className="muted">
					{added.length > 0
						? "Tick what else should fail, or start the outage."
						: "Nothing chosen yet. Tick what should fail in the table."}
				</p>
			) : (
				<ul className="targets mono">
					{targets.map((t) => (
						<li key={targetKey(t)}>
							<span className="muted">{t.method}</span> {t.path}
						</li>
					))}
				</ul>
			)}
			{stages.length > 0 && (
				<Stages
					stages={stages}
					seconds={Math.round(durationSec / (stages.length + 1))}
					onChange={setStages}
				/>
			)}
			<Choice
				label={stages.length > 0 ? "How it fails in the last stage" : "How it fails"}
				value={fault.type}
				options={FAULTS}
				onChange={(type) => setFault({ ...fault, type })}
			/>
			{fault.type === "http" && (
				<Choice
					label="Status code"
					value={fault.status}
					options={STATUSES}
					onChange={(status) => setFault({ ...fault, status })}
				/>
			)}
			{fault.type === "latency" && (
				<Choice
					label="Added delay"
					value={fault.latencyMs}
					options={DELAYS}
					onChange={(latencyMs) => setFault({ ...fault, latencyMs })}
				/>
			)}
			<Choice
				label="Requests affected"
				value={fault.probability}
				options={SHARES}
				onChange={(probability) => setFault({ ...fault, probability })}
			/>
			{targets.length > 0 && (
				<div className="stack" style={{ gap: 8 }}>
					{stages.length < MAX_STAGES - 1 && (
						<button type="button" className="link" onClick={() => setStages([...stages, fault])}>
							Add a later stage
						</button>
					)}
					{stages.length === 0 && (
						<button
							type="button"
							className="link"
							onClick={() => {
								setStages(TYPICAL.stages);
								setFault(TYPICAL.last);
							}}
						>
							Unfold like a real incident: slow, down, then unstable
						</button>
					)}
					<button
						type="button"
						className="link"
						onClick={() => {
							setAdded([...added, { targets, faults: [...stages, fault] }]);
							onClear();
						}}
					>
						Add something that fails differently
					</button>
				</div>
			)}
			<h3>Who sees it</h3>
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
										{s.server && " · Server effects shared across tabs"}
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
			<Segments
				label="Stops by itself after"
				value={durationSec}
				options={TIMES}
				onChange={setDurationSec}
			/>
			<label className="check">
				<input type="checkbox" checked={reload} onChange={() => setReload(!reload)} />
				Reload the pages when it starts
			</label>
			{prediction && (
				<div className="forecast">
					<span className="score">{prediction.score}</span>
					<span className="muted">of 100 page visits could break</span>
				</div>
			)}
			<button type="button" className="danger" disabled={hint !== "" || busy} onClick={start}>
				Start outage
				{active.length > 0 &&
					` in ${active.length} ${active.length === 1 ? "session" : "sessions"}`}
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
		case "check":
			return `${e.route}: a check ${e.ok ? "held" : "failed"}`;
		case "silent":
			return `${e.route}: an action failed with no visible reaction`;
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

const REASONS: Record<Suggestion["reason"], (score: number) => string> = {
	untested: (score) => `Never tested. Could break ${score} of 100 page visits.`,
	broken: (score) => `Broke ${score} of 100 page visits last time. Test it again after a fix.`,
	stale: () => "Passed over 30 days ago.",
};

function Suggestions({
	suggestions,
	onChoose,
}: {
	suggestions: Array<Suggestion>;
	onChoose: (suggestion: Suggestion) => void;
}) {
	return (
		<section className="panel" aria-label="Suggestions">
			<h2>Test next</h2>
			{suggestions.map((s) => (
				<div key={targetKey(s.target)} className="row suggestion">
					<div>
						<div>
							<span className="mono">
								{s.target.method} {s.target.path}
							</span>
							: {describeFault(s.fault).toLowerCase()}
						</div>
						<div className="muted">{REASONS[s.reason](s.score)}</div>
					</div>
					<button type="button" className="end" onClick={() => onChoose(s)}>
						Choose
					</button>
				</div>
			))}
		</section>
	);
}

export function OutageView({
	projectId,
	state,
	plan,
}: {
	projectId: string;
	state: ProjectState;
	/** Filled in when the page opens. */
	plan: Plan | null;
}) {
	const { overview, running, sessions, feed } = state;
	const [collapsed, toggleCollapsed] = useCollapsed("outage");
	const [chosen, setChosen] = useState<Set<string>>(new Set(plan?.keys));
	const [prediction, setPrediction] = useState<Prediction | null>(null);
	const [error, setError] = useState("");
	const [fault, setFault] = useState(plan?.fault ?? defaultFault("down"));
	const [stages, setStages] = useState<Array<Fault>>([]);
	const [durationSec, setDurationSec] = useState(120);
	const [added, setAdded] = useState<Array<Planned>>([]);
	const clear = () => {
		setChosen(new Set());
		setStages([]);
	};
	const endpoints = overview?.endpoints;
	const key = [...chosen].sort().join("\n");
	const targets = useMemo<Array<Target>>(
		() =>
			(endpoints ?? [])
				.filter((e) => key.split("\n").includes(targetKey(e)))
				.map(({ method, origin, path }) => ({ method, origin, path })),
		[endpoints, key],
	);
	const failures = useMemo(
		() =>
			(targets.length > 0 ? [...added, { targets, faults: [...stages, fault] }] : added).flatMap(
				(planned) => unfoldEvenly(planned.targets, planned.faults, durationSec),
			),
		[added, targets, stages, fault, durationSec],
	);
	// Runs again when new history arrives, so the prediction stays current.
	useEffect(() => {
		if (failures.length === 0) {
			return undefined;
		}
		let current = true;
		call<Prediction>(`/projects/${projectId}/predict`, "POST", { failures }).then(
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
	}, [projectId, failures]);

	if (!overview) {
		return <Loading />;
	}
	return (
		<div className="columns" data-collapsed={collapsed}>
			<div className="stack">
				{running.map((e) => (
					<Running
						key={e.id}
						projectId={projectId}
						experiment={e}
						repository={overview.settings.repository}
					/>
				))}
				{failures.length === 0 && running.length === 0 && overview.suggestions.length > 0 && (
					<Suggestions
						suggestions={overview.suggestions}
						onChoose={(s) => {
							setChosen(new Set([targetKey(s.target)]));
							setFault(s.fault);
							setStages([]);
						}}
					/>
				)}
				<section className="panel" aria-label="Endpoints">
					<header>
						<h2>What should fail?</h2>
						<span className="muted">
							How many visits to each page call these endpoints, last 30 days
						</span>
					</header>
					{overview.endpoints.length === 0 ? (
						<Empty title="No requests recorded yet">
							Add the script under Setup, then click through your app. Its requests appear here.
						</Empty>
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
				</section>
				{error && (
					<p className="error" role="alert">
						{error}
					</p>
				)}
				{failures.length > 0 && prediction && <PredictionView prediction={prediction} />}
			</div>
			<div className="stack dock">
				<button
					type="button"
					className="dock-toggle"
					aria-expanded={!collapsed}
					aria-label={collapsed ? "Expand outage panel" : "Collapse outage panel"}
					title={collapsed ? "Expand outage panel" : "Collapse outage panel"}
					onClick={toggleCollapsed}
				>
					<CollapseIcon side="right" collapsed={collapsed} />
					{collapsed && <span className="upright">Your outage</span>}
					{collapsed && targets.length > 0 && <span className="count">{targets.length}</span>}
				</button>
				<Launch
					projectId={projectId}
					targets={targets}
					sessions={sessions}
					fault={fault}
					setFault={setFault}
					stages={stages}
					setStages={setStages}
					durationSec={durationSec}
					setDurationSec={setDurationSec}
					added={added}
					setAdded={setAdded}
					failures={failures}
					prediction={failures.length > 0 ? prediction : null}
					onClear={clear}
					blocked={running.some((e) => e.status === "running")}
				/>
				<Feed feed={feed} />
			</div>
		</div>
	);
}
