import { useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { Experiment, Overview, Project } from "../../src/shared/protocol.ts";
import { call, errorText } from "./api.ts";
import { ConfirmButton } from "./menu.tsx";
import { duration, Empty, JourneyLine, percent, Results, Loading, CopyButton } from "./parts.tsx";

export function UsageView({ overview }: { overview: Overview | null }) {
	if (!overview) {
		return <Loading />;
	}
	if (overview.visits === 0) {
		return (
			<div className="panel">
				<Empty title="No page visits yet">They appear here as people use your app.</Empty>
			</div>
		);
	}
	return (
		<div className="stack">
			<section className="panel">
				<header>
					<h2>Common journeys</h2>
					<span className="muted">
						Learned from {overview.visits} visits
						{overview.since !== null && ` since ${new Date(overview.since).toLocaleDateString()}`}
					</span>
				</header>
				{overview.journeys.length === 0 && (
					<p className="muted">Nobody has moved between pages yet.</p>
				)}
				{overview.journeys.map((j) => (
					<JourneyLine key={j.steps.join()} journey={j} hitAt={null} blocks={false} />
				))}
			</section>
			<section className="panel">
				<h2>Pages</h2>
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Page</th>
								<th className="num">Visits</th>
								<th className="num">Share</th>
								<th className="num">Ready in (p75)</th>
								<th className="num">LCP (p75)</th>
								<th className="num">CLS (p75)</th>
								<th>Next page</th>
							</tr>
						</thead>
						<tbody>
							{overview.routes.map((r) => (
								<tr key={r.route}>
									<td className="mono">{r.route}</td>
									<td className="num">{r.visits}</td>
									<td className="num">{percent(r.traffic)}</td>
									<td className="num">{duration(r.settleP75)}</td>
									<td className="num">{duration(r.lcpP75)}</td>
									<td className="num">{r.cls === null ? "–" : r.cls.toFixed(2)}</td>
									<td className="mono">
										{overview.transitions
											.filter((t) => t.from === r.route)
											.slice(0, 3)
											.map((t) => `${t.to} (${t.count})`)
											.join(", ") || "–"}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</section>
			<section className="panel">
				<h2>Endpoints</h2>
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Endpoint</th>
								<th className="num">Calls</th>
								<th className="num">Real failures</th>
								<th className="num">Response time (p75)</th>
							</tr>
						</thead>
						<tbody>
							{overview.endpoints.map((e) => (
								<tr key={`${e.method} ${e.origin}${e.path}`}>
									<td className="mono">
										<span className="muted">
											{e.method} {e.origin}
										</span>
										{e.path}
									</td>
									<td className="num">{e.calls}</td>
									<td className="num">{(e.errorRate * 100).toFixed(1)}%</td>
									<td className="num">{duration(e.p75)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</section>
		</div>
	);
}

export function HistoryView({
	projectId,
	history,
	selected,
	repository,
}: {
	projectId: string;
	history: Array<Experiment>;
	selected: string | null;
	repository: string;
}) {
	const [openId, setOpenId] = useState(selected);
	const done = history.filter((e) => e.status === "done");
	const open = done.find((e) => e.id === openId) ?? done[0];
	if (!open) {
		return (
			<div className="panel">
				<Empty title="No finished outages yet">
					Start one under Outages. Results are kept here, so you can compare fixes.
				</Empty>
			</div>
		);
	}
	return (
		<div className="stack">
			<section className="panel">
				<h2>Finished outages</h2>
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Outage</th>
								<th>When</th>
								<th className="num">Predicted</th>
								<th className="num">Observed</th>
								<th className="num">Tested</th>
							</tr>
						</thead>
						<tbody>
							{done.map((e) => (
								<tr key={e.id} data-on={e.id === open.id}>
									<td>
										<button
											type="button"
											className="link"
											aria-pressed={e.id === open.id}
											onClick={() => setOpenId(e.id)}
										>
											{e.name}
										</button>
									</td>
									<td>{new Date(e.startedAt).toLocaleString()}</td>
									<td className="num">{e.prediction.score}</td>
									<td className="num">{e.result?.score ?? "–"}</td>
									<td className="num">{e.result ? percent(e.result.coverage) : "–"}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</section>
			<section className="panel">
				<header>
					<h2>{open.name}</h2>
					<span className="muted">{new Date(open.startedAt).toLocaleString()}</span>
				</header>
				<Results key={open.id} projectId={projectId} experiment={open} repository={repository} />
			</section>
		</div>
	);
}

export function ProjectForm({
	project,
	path,
	canDelete = false,
	onSaved,
}: {
	/** Null to create one. */
	project: Project | null;
	path: string;
	canDelete?: boolean;
	/** Gets null after the project was deleted. */
	onSaved: (project: Project | null) => void;
}) {
	const [name, setName] = useState(project?.name ?? "");
	const [origins, setOrigins] = useState(project?.origins.join(", ") ?? "");
	const [message, setMessage] = useState("");
	const [error, setError] = useState("");
	async function save(event: FormEvent) {
		event.preventDefault();
		setError("");
		setMessage("");
		const body = { name, origins: origins.split(/[\s,]+/).filter(Boolean) };
		try {
			const saved = await call<Project>(path, project ? "PUT" : "POST", body);
			setMessage("Saved.");
			onSaved(saved);
		} catch (error_) {
			setError(errorText(error_));
		}
	}
	return (
		<form className="panel" onSubmit={save}>
			<h2>{project ? "Project settings" : "New project"}</h2>
			<label className="field">
				<span>Name</span>
				<input required value={name} onChange={(e) => setName(e.target.value)} />
			</label>
			<label className="field">
				<span>Allowed origins, separated by commas</span>
				<input
					required
					placeholder="https://staging.example.com, http://localhost:3000"
					readOnly={Boolean(project) && !canDelete}
					value={origins}
					onChange={(e) => setOrigins(e.target.value)}
				/>
			</label>
			<p className="muted">The script does nothing on other sites, so leave production out.</p>
			<div className="row">
				<button type="submit" className="primary">
					{project ? "Save changes" : "Create project"}
				</button>
				{project && !canDelete && (
					<span className="muted end">Only an owner can delete this project.</span>
				)}
				{project && canDelete && (
					<ConfirmButton
						className="danger-quiet end"
						title={`Delete ${project.name}?`}
						text="Its history and outage results are deleted too. This can't be undone."
						action="Delete project"
						onConfirm={() => {
							call(path, "DELETE").then(
								() => onSaved(null),
								(error_: unknown) => setError(errorText(error_)),
							);
						}}
					>
						Delete project
					</ConfirmButton>
				)}
				{message && <span role="status">{message}</span>}
				{error && (
					<span className="error" role="alert">
						{error}
					</span>
				)}
			</div>
		</form>
	);
}

export function SetupView({
	project,
	overview,
	online,
	isOwner,
	onSaved,
	children,
}: {
	project: Project;
	online: number;
	overview: Overview | null;
	isOwner: boolean;
	onSaved: () => void;
	children: ReactNode;
}) {
	const [mode, setMode] = useState("live");
	const [metrics, setMetrics] = useState(false);
	const [exclude, setExclude] = useState("");
	const [status, setStatus] = useState("");
	const attrs = [
		metrics ? "data-metrics-only" : "",
		mode === "live" ? "" : "data-" + mode,
		exclude
			? 'data-exclude="' +
				exclude.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;") +
				'"'
			: "",
	].filter(Boolean);
	const snippet =
		'<script src="' +
		location.origin +
		'/sdk.js" data-key="' +
		project.key +
		'"' +
		attrs.map((s) => " " + s).join("") +
		"></script>";
	async function clearPictures() {
		try {
			await call("/projects/" + project.id + "/pictures", "DELETE");
			setStatus("Stored pictures deleted.");
			onSaved();
		} catch (error) {
			setStatus(errorText(error));
		}
	}
	return (
		<div className="setup">
			<div className="stack">
				<section className="panel">
					<h2>Add one line to your page</h2>
					<p>
						Put it first in <code>&lt;head&gt;</code>, before your own scripts, so it sees every
						request.
					</p>
					<div className="row">
						<label>
							Browser capture{" "}
							<select value={mode} onChange={(e) => setMode(e.target.value)}>
								<option value="live">Live</option>
								<option value="preview">Local preview</option>
								<option value="paused">Paused</option>
							</select>
						</label>
						<label>
							<input
								type="checkbox"
								checked={metrics}
								onChange={(e) => setMetrics(e.target.checked)}
							/>{" "}
							Metrics only
						</label>
					</div>
					{!metrics && (
						<label>
							Skip pictures on these routes{" "}
							<input
								placeholder="/account*, /checkout"
								value={exclude}
								onChange={(e) => setExclude(e.target.value)}
							/>
						</label>
					)}
					<p className="muted">
						Metrics include paths and check results. Selectors and expected text are visible to
						browsers. Keep secrets out of both.
					</p>
					{mode === "preview" && (
						<p>
							Run <code>window.__failstage.preview()</code> in your staging console to inspect the
							route and layout locally. The script will stay offline.
						</p>
					)}
					<pre>
						<code>{snippet}</code>
					</pre>
					<div className="row">
						<CopyButton text={snippet} className="primary">
							Copy script tag
						</CopyButton>
						<span className="muted" role="status">
							{online > 0
								? `Connected: ${online} ${online === 1 ? "session" : "sessions"} online.`
								: "Waiting for the first page to connect…"}
						</span>
					</div>
					{project.key === "pk_demo" && (
						<p>
							This is the sample project.{" "}
							<a href="/demo/" target="_blank" rel="noreferrer">
								Open the demo shop
							</a>{" "}
							in another tab and click around.
						</p>
					)}
					<h3>If your site uses a Content Security Policy</h3>
					<p className="muted">
						Allow <code>{location.origin}</code> in <code>script-src</code>, and{" "}
						<code>{location.origin.replace("http", "ws")}</code> in <code>connect-src</code>.
					</p>
					<h3>If your URLs contain readable names</h3>
					<p className="muted">
						Numbers and ids are grouped automatically. For slugs, add{" "}
						<code>{'data-routes="/products/:slug, /blog/:slug"'}</code>.
					</p>
					<h3>If your server makes requests while it renders pages</h3>
					<p className="muted">
						Add <code>data-server</code> to the script tag, and install <code>@failstage/node</code>{" "}
						on isolated staging. The server verifies each assignment. All tabs sharing the cookie
						can experience the same server outage.
					</p>
					<p>
						Last server report{" "}
						{overview?.serverAt ? new Date(overview.serverAt).toLocaleString() : "—"}
					</p>
					<p>
						Project storage {overview?.storageBytes?.toLocaleString() ?? "—"} bytes · Last cleanup{" "}
						{overview?.cleanupAt ? new Date(overview.cleanupAt).toLocaleString() : "—"}
					</p>
					{isOwner && (
						<ConfirmButton
							className="danger"
							title="Delete stored pictures?"
							text="Deletes every picture and baseline in this project. Active browsers may still send new pictures."
							action="Delete pictures"
							onConfirm={() => void clearPictures()}
						>
							Delete stored pictures
						</ConfirmButton>
					)}
					<p role="status">{status}</p>
				</section>
				<ProjectForm
					key={project.id}
					project={project}
					path={`/projects/${project.id}`}
					canDelete={isOwner}
					onSaved={onSaved}
				/>
			</div>
			<div className="stack">{children}</div>
		</div>
	);
}
