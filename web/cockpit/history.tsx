import { useEffect, useState } from "react";
import { exportConfig } from "../../packages/playwright/scenario.ts";
import type {
	Experiment,
	LiveSession,
	ProjectSettings,
	SavedPlan,
} from "../../src/shared/protocol.ts";
import { describeFailures } from "../../src/shared/report.ts";
import { ApiError, call, errorText } from "./api.ts";
import { projectLink } from "./route.ts";
import { CopyButton, Empty, Loading, percent, Results } from "./parts.tsx";

interface Props {
	projectId: string;
	history: Array<Experiment>;
	selected: string | null;
	repository: string;
	viewer: boolean;
	sessions: Array<LiveSession>;
	settings?: ProjectSettings;
	onSaved: () => Promise<void>;
}

function RunPlan({
	plan,
	sessions,
	projectId,
}: {
	plan: SavedPlan;
	sessions: Array<LiveSession>;
	projectId: string;
}) {
	const [chosen, setChosen] = useState<Array<string>>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const sessionIds = sessions.filter((s) => chosen.includes(s.sessionId)).map((s) => s.sessionId);
	async function launch() {
		setBusy(true);
		try {
			await call("/projects/" + projectId + "/experiments", "POST", { ...plan, sessionIds });
			location.hash = projectLink(projectId, "outages");
		} catch (error_) {
			setError(errorText(error_));
		} finally {
			setBusy(false);
		}
	}
	return (
		<details>
			<summary>Run again · {plan.durationSec} s</summary>
			<p>{describeFailures(plan.failures)}</p>
			<p>Choose current sessions. Server effects apply across tabs in the same browser profile.</p>
			{sessions.length === 0 && <p>No sessions connected.</p>}
			{sessions.map((s) => (
				<label key={s.sessionId} className="row">
					<input
						type="checkbox"
						checked={chosen.includes(s.sessionId)}
						onChange={(e) =>
							setChosen(
								e.target.checked
									? [...chosen, s.sessionId]
									: chosen.filter((id) => id !== s.sessionId),
							)
						}
					/>
					{s.code} · {s.browser} · {s.route}
				</label>
			))}
			<button type="button" disabled={busy || !sessionIds.length} onClick={() => void launch()}>
				Start outage
			</button>
			{error && <p role="alert">{error}</p>}
		</details>
	);
}
function Comparison({ a, b }: { a: Experiment; b: Experiment }) {
	const routes = new Set([a, b].flatMap((e) => e.result?.routes.map((r) => r.route) ?? []));
	return (
		<div className="scroll">
			<table>
				<thead>
					<tr>
						<th>Page · outcome and hits</th>
						{[a, b].map((e) => (
							<th key={e.id}>
								{e.name} · {new Date(e.startedAt).toLocaleString()}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{Array.from(routes, (route) => (
						<tr key={route}>
							<td>{route}</td>
							{[a, b].map((e) => {
								const result = e.result?.routes.find((r) => r.route === route);
								return (
									<td key={e.id}>
										{result ? result.severity + " · " + result.faultedRequests : "No evidence"}
									</td>
								);
							})}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

export function HistoryView({
	projectId,
	history,
	selected,
	repository,
	viewer,
	sessions,
	settings,
	onSaved,
}: Props) {
	const [offset, setOffset] = useState(0);
	const [query, setQuery] = useState("");
	const [page, setPage] = useState<Array<Experiment> | null>(null);
	const [detail, setDetail] = useState<Experiment | null>(null);
	const [comparison, setComparison] = useState<Experiment | null>(null);
	const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
	const invalid = selected && !/^[a-zA-Z0-9_-]+$/.test(selected);
	const problem = invalid
		? "Invalid outage link."
		: failure?.id === selected
			? failure?.message
			: "";
	const [error, setError] = useState("");
	const [status, setStatus] = useState("");
	const base = "/projects/" + projectId;
	const filtered = !!query || offset > 0;
	const rows = filtered ? (page ?? []) : history;
	const done = rows.filter((e) => e.status === "done");
	const match = selected ? done.find((e) => e.id === selected) : done[0];
	const open = match ?? (detail?.id === selected ? detail : null);
	useEffect(() => {
		let current = true;

		if (filtered) {
			call<Array<Experiment>>(base + "/experiments?offset=" + offset + "&" + query).then(
				(data) => {
					if (current) {
						setPage(data);
					}
				},
				(error_: unknown) => {
					if (current) {
						setError(errorText(error_));
					}
				},
			);
		}
		return () => {
			current = false;
		};
	}, [base, offset, query, filtered]);
	useEffect(() => {
		let current = true;
		if (selected && !match && !invalid) {
			call<Experiment>(base + "/experiments/" + selected).then(
				(data) => {
					if (current) {
						setDetail(data);
					}
				},
				(error_: unknown) => {
					if (current) {
						setFailure({
							id: selected,
							message:
								error_ instanceof ApiError && error_.status === 404
									? "This outage has expired or does not exist."
									: errorText(error_),
						});
					}
				},
			);
		}
		return () => {
			current = false;
		};
	}, [base, selected, match, invalid]);
	const plans = settings?.plans ?? [];
	async function save(next: Array<SavedPlan>) {
		try {
			await call(base + "/settings", "PUT", { plans: next });
			await onSaved();
			setStatus("Saved plans updated.");
		} catch (error_) {
			setStatus(errorText(error_));
		}
	}
	const plan = open
		? {
				name: open.name,
				failures: open.failures,
				durationSec: Math.round((open.endsAt - open.startedAt) / 1000),
			}
		: null;
	const config = open && exportConfig(open);
	const link = projectLink(projectId, "history");
	function go(n: number) {
		if (n !== offset) {
			setPage(null);
			setError("");
		}
		setOffset(n);
		location.hash = link;
	}
	return (
		<div className="stack">
			{!viewer && plans.length > 0 && (
				<section className="panel">
					<h2>Saved plans</h2>
					{plans.map((p, i) => (
						<div className="row" key={JSON.stringify(p)}>
							<strong>{p.name}</strong>
							<RunPlan plan={p} sessions={sessions} projectId={projectId} />
							<button
								type="button"
								onClick={() => void save(plans.filter((_, index) => index !== i))}
							>
								Remove plan
							</button>
						</div>
					))}
				</section>
			)}
			{status && <p role="status">{status}</p>}
			<section className="panel">
				<h2>Finished outages</h2>
				<form
					className="row"
					onSubmit={(event) => {
						event.preventDefault();
						const q = new URLSearchParams();
						for (const [key, value] of new FormData(event.currentTarget)) {
							if (String(value).trim()) {
								q.set(key, String(value).trim());
							}
						}
						if (q.toString() !== query || offset) {
							setPage(null);
							setError("");
						}
						setQuery(q.toString());
						go(0);
					}}
				>
					<input name="scenario" placeholder="Exact scenario" aria-label="Scenario" />
					<input name="branch" placeholder="Exact branch" aria-label="Branch" />
					<button type="submit">Filter</button>
					<button
						type="reset"
						onClick={() => {
							setError("");
							setQuery("");
							go(0);
						}}
					>
						Clear
					</button>
				</form>
				{error ? (
					<p role="alert">{error}</p>
				) : !done.length && rows.some((e) => e.status === "settling") ? (
					<p role="status">Checking recovery before saving the result…</p>
				) : filtered && !page ? (
					<Loading />
				) : !done.length ? (
					<Empty title={filtered ? "No matching results" : "No finished outages yet"}>
						Start one under Outages or adjust the filters.
					</Empty>
				) : (
					<div className="scroll">
						<table>
							<thead>
								<tr>
									<th>Outage</th>
									<th>When</th>
									<th className="num">Predicted</th>
									<th className="num">Observed</th>
									<th className="num">Tested</th>
									<th>Compare</th>
								</tr>
							</thead>
							<tbody>
								{done.map((e) => (
									<tr key={e.id} data-on={e.id === open?.id}>
										<td>
											<button
												type="button"
												className="link"
												aria-pressed={e.id === open?.id}
												onClick={() => {
													location.hash = link + "/" + e.id;
												}}
											>
												{e.name}
											</button>
											{e.context && (
												<div className="muted">
													{e.context.scenario} · {e.context.branch}
												</div>
											)}
										</td>
										<td>{new Date(e.startedAt).toLocaleString()}</td>
										<td className="num">{e.prediction.score}</td>
										<td className="num">{e.result?.score ?? "–"}</td>
										<td className="num">
											{e.result && !e.result.unknownExposure ? percent(e.result.coverage) : "–"}
										</td>
										<td>
											<button
												type="button"
												aria-pressed={comparison?.id === e.id}
												onClick={() => setComparison(comparison?.id === e.id ? null : e)}
											>
												{comparison?.id === e.id ? "Unpin" : "Pin"}
											</button>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
				{(offset > 0 || rows.length === 100) && (
					<div className="row">
						<button type="button" disabled={!offset} onClick={() => go(offset - 100)}>
							Newer
						</button>
						Page {offset / 100 + 1}
						<button type="button" disabled={rows.length < 100} onClick={() => go(offset + 100)}>
							Older
						</button>
					</div>
				)}
			</section>
			{comparison && (
				<section className="panel">
					<header>
						<h2>Compare with {comparison.name}</h2>
						<button type="button" onClick={() => setComparison(null)}>
							Clear comparison
						</button>
					</header>
					{open && open.id !== comparison.id ? (
						<Comparison a={comparison} b={open} />
					) : (
						<p>Select a different outage to see both results.</p>
					)}
				</section>
			)}
			{selected && !open && (problem ? <p role="alert">{problem}</p> : <Loading />)}
			{open && plan && (
				<section className="panel">
					<header>
						<h2>{open.name}</h2>
						<span className="muted">{new Date(open.startedAt).toLocaleString()}</span>
					</header>
					<div className="row">
						{!viewer && (
							<>
								<RunPlan key={open.id} plan={plan} sessions={sessions} projectId={projectId} />
								<button
									type="button"
									disabled={
										!settings ||
										plans.length >= 20 ||
										plans.some((p) => JSON.stringify(p) === JSON.stringify(plan))
									}
									onClick={() => void save([...plans, plan])}
								>
									Save plan
								</button>
							</>
						)}
						{config ? (
							<CopyButton text={config}>Copy failstage.json</CopyButton>
						) : (
							<span>Cannot represent this plan exactly in Playwright.</span>
						)}
					</div>
					<Results key={open.id} projectId={projectId} experiment={open} repository={repository} />
				</section>
			)}
		</div>
	);
}
