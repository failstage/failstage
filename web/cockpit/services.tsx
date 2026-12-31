import { useState } from "react";
import { projectLink } from "./route.ts";
import { MIN_COVERAGE } from "../../src/shared/gaps.ts";
import type { Experiment, Overview, ServiceStats } from "../../src/shared/protocol.ts";
import { call, errorText } from "./api.ts";
import { Empty, Loading, Meter } from "./parts.tsx";

/** The share of visits that broke in each test, oldest first. Lower is better. */
function Trend({ history }: { history: ServiceStats["history"] }) {
	const width = 160;
	const height = 32;
	const x = (i: number) =>
		history.length === 1 ? width / 2 : 4 + (i / (history.length - 1)) * (width - 8);
	const y = (score: number) => height - 4 - (score / 100) * (height - 8);
	const scores = history.map((h) => h.score).join(", ");
	return (
		<svg
			className="trend"
			width={width}
			height={height}
			viewBox={`0 0 ${width} ${height}`}
			role="img"
			aria-label={`Observed blast radius of each test, oldest first: ${scores}`}
		>
			<path className="axis" d={`M0 ${height - 4}H${width}`} />
			<polyline points={history.map((h, i) => `${x(i)},${y(h.score)}`).join(" ")} />
			{history.map((h, i) => (
				<circle key={h.id} cx={x(i)} cy={y(h.score)} r="3">
					<title>{`${h.name}, ${new Date(h.at).toLocaleDateString()}: ${h.score} of 100`}</title>
				</circle>
			))}
		</svg>
	);
}

function Owner({
	projectId,
	origin,
	owners,
	onSaved,
}: {
	projectId: string;
	origin: string;
	owners: Record<string, string>;
	onSaved: () => Promise<void>;
}) {
	const [name, setName] = useState(owners[origin] ?? "");
	const [error, setError] = useState("");
	async function save() {
		if (name.trim() === (owners[origin] ?? "")) {
			return;
		}
		setError("");
		try {
			await call(`/projects/${projectId}/settings`, "PUT", {
				owners: { ...owners, [origin]: name },
			});
			await onSaved();
		} catch (error_) {
			setError(errorText(error_));
		}
	}
	return (
		<>
			<input
				aria-label={`Owner of ${origin}`}
				placeholder="Add a team"
				value={name}
				onChange={(e) => setName(e.target.value)}
				onBlur={() => void save()}
				onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
			/>
			{error && (
				<span className="error" role="alert">
					{error}
				</span>
			)}
		</>
	);
}

export function ServicesView({
	projectId,
	overview,
	onSaved,
}: {
	projectId: string;
	overview: Overview | null;
	onSaved: () => Promise<void>;
}) {
	if (!overview) {
		return <Loading />;
	}
	const { services, settings } = overview;
	return (
		<section className="panel">
			<header>
				<h2>Services</h2>
				<span className="muted">Page visits out of 100 that could break, and that did</span>
			</header>
			{services.length === 0 ? (
				<Empty title="No services yet">They appear here once your app makes requests.</Empty>
			) : (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Service</th>
								<th>Owner</th>
								<th>At risk</th>
								<th className="num">Tests</th>
								<th className="num">Latest</th>
								<th>Over time</th>
							</tr>
						</thead>
						<tbody>
							{services.map((s) => (
								<tr key={s.origin}>
									<td className="mono">{s.origin}</td>
									<td>
										<Owner
											projectId={projectId}
											origin={s.origin}
											owners={settings.owners}
											onSaved={onSaved}
										/>
									</td>
									<td>
										<Meter value={s.atRisk} />
									</td>
									<td className="num">{s.history.length}</td>
									<td className="num">{s.history.at(-1)?.score ?? "–"}</td>
									<td>
										{s.history.length > 0 ? (
											<Trend history={s.history} />
										) : (
											<span className="muted">Never tested</span>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			<p className="muted">
				A test counts when it covers at least 80% of the traffic at risk, and only one service
				fails. “At risk” is the service&apos;s most used endpoint.
			</p>
		</section>
	);
}

/** Compare the latest two well-covered runs of each identical single-service plan. */
export function regression(
	history: Array<Experiment>,
	owners: Record<string, string>,
	owner: string,
) {
	const latest = new Map<string, Experiment>();
	const compared = new Set<string>();
	for (const e of history) {
		const result = e.result;
		if (
			e.status !== "done" ||
			!result ||
			result.dropped ||
			result.missedStages?.length ||
			result.unknownExposure ||
			result.coverage < MIN_COVERAGE ||
			result.visitedCoverage === undefined
		) {
			continue;
		}
		const origins = new Set(e.failures.flatMap((f) => f.targets.map((t) => t.origin)));
		const origin = [...origins][0];
		if (origins.size !== 1 || !owner || owners[origin] !== owner) {
			continue;
		}
		const key = JSON.stringify([
			e.failures,
			e.context?.branch,
			e.context?.scenario,
			e.endsAt - e.startedAt,
		]);
		if (compared.has(key)) {
			continue;
		}
		const next = latest.get(key);
		if (!next) {
			latest.set(key, e);
			continue;
		}
		compared.add(key);
		if (next.result!.score > result.score) {
			return { origin, next, previous: result.score };
		}
	}
	return null;
}
export function RegressionAlerts({
	projectId,
	overview,
	history,
	configure,
}: {
	projectId: string;
	overview: Overview | null;
	history: Array<Experiment>;
	configure: boolean;
}) {
	const key = "failstage:watch:" + projectId;
	const [owner, setOwner] = useState(() => {
		try {
			return localStorage.getItem(key) ?? "";
		} catch {
			return "";
		}
	});
	const owners = overview?.settings.owners ?? {};
	const alert = owner && regression(history, owners, owner);
	return (
		<>
			{configure && (
				<label className="row">
					Show regression alerts in this browser
					<select
						value={owner}
						onChange={(event) => {
							setOwner(event.target.value);
							try {
								localStorage.setItem(key, event.target.value);
							} catch {
								/* Keep the preference for this visit. */
							}
						}}
					>
						<option value="">Off</option>
						{Array.from(new Set(Object.values(owners)), (name) => (
							<option key={name}>{name}</option>
						))}
					</select>
				</label>
			)}
			{alert && (
				<div role="status" className="alert">
					{owner} · {alert.origin} · Observed blast radius rose from {alert.previous} to{" "}
					{alert.next.result?.score} of 100.{" "}
					<a href={projectLink(projectId, "history") + "/" + alert.next.id}>View outage</a>
				</div>
			)}
		</>
	);
}
