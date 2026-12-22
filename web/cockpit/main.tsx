import { StrictMode, useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { createRoot } from "react-dom/client";
import type { Project } from "../../src/shared/protocol.ts";
import { ApiError, call, errorText } from "./api.ts";
import { useProject } from "./live.ts";
import { OutageView } from "./outage.tsx";
import { HistoryView, ProjectForm, SetupView, UsageView } from "./views.tsx";
import "./styles.css";

/** AGPL asks for this link. If you change Failstage, point it at your version. */
const SOURCE_URL = "https://github.com/failstage/failstage";

function SourceLink() {
	return (
		<a className="muted" href={SOURCE_URL} target="_blank" rel="noreferrer">
			Source code
		</a>
	);
}

function SignIn({ onDone }: { onDone: () => void }) {
	const [token, setToken] = useState("");
	const [error, setError] = useState("");
	async function submit(event: FormEvent) {
		event.preventDefault();
		try {
			await call("/login", "POST", { token });
			onDone();
		} catch (error_) {
			setError(errorText(error_));
		}
	}
	return (
		<form className="panel signin" onSubmit={submit}>
			<h1>Failstage</h1>
			<label className="field">
				<span>Access token</span>
				<input
					type="password"
					autoComplete="current-password"
					required
					value={token}
					onChange={(e) => setToken(e.target.value)}
				/>
			</label>
			<button type="submit" className="primary">
				Sign in
			</button>
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			<SourceLink />
		</form>
	);
}

const TABS = ["Outages", "Usage", "History", "Setup"] as const;
type Tab = (typeof TABS)[number];

function Workspace({
	project,
	projects,
	onSelect,
	onSaved,
}: {
	project: Project;
	projects: Array<Project>;
	onSelect: (id: string) => void;
	onSaved: (project: Project) => void;
}) {
	const state = useProject(project.id);
	const [picked, setPicked] = useState<Tab | null>(null);
	// A project without data starts with the instructions for getting some.
	const isNew = state.overview?.visits === 0;
	const tab = picked ?? (isNew ? "Setup" : "Outages");
	const live = state.running.filter((e) => e.status === "running");
	return (
		<>
			<header className="top">
				<h1>Failstage</h1>
				<select aria-label="Project" value={project.id} onChange={(e) => onSelect(e.target.value)}>
					{projects.map((p) => (
						<option key={p.id} value={p.id}>
							{p.name}
						</option>
					))}
					<option value="new">New project…</option>
				</select>
				<nav>
					{TABS.map((name) => (
						<button
							key={name}
							type="button"
							aria-current={tab === name ? "page" : undefined}
							onClick={() => setPicked(name)}
						>
							{name}
						</button>
					))}
				</nav>
				<SourceLink />
				{!state.connected && (
					<span className="error" role="status">
						Reconnecting…
					</span>
				)}
				{live.length > 0 && (
					<button
						type="button"
						className="danger"
						onClick={() => {
							// If this fails, outages still end on their own timer.
							call(`/projects/${project.id}/stop`, "POST", {}).catch(() => {});
						}}
					>
						Stop everything
					</button>
				)}
			</header>
			<main>
				{tab === "Outages" && <OutageView projectId={project.id} state={state} />}
				{tab === "Usage" && <UsageView overview={state.overview} />}
				{tab === "History" && <HistoryView projectId={project.id} history={state.history} />}
				{tab === "Setup" && (
					<SetupView project={project} online={state.sessions.length} onSaved={onSaved} />
				)}
			</main>
		</>
	);
}

function App() {
	const [projects, setProjects] = useState<Array<Project> | null>(null);
	const [signedOut, setSignedOut] = useState(false);
	const [selected, setSelected] = useState<string | null>(null);
	const [error, setError] = useState("");
	const load = useCallback(async () => {
		try {
			setProjects(await call<Array<Project>>("/projects"));
			setSignedOut(false);
		} catch (error_) {
			if (error_ instanceof ApiError && error_.status === 401) {
				setSignedOut(true);
			} else {
				setError(errorText(error_));
			}
		}
	}, []);
	useEffect(() => {
		// eslint-disable-next-line react/set-state-in-effect -- State changes only after the request.
		void load();
	}, [load]);

	if (signedOut) {
		return <SignIn onDone={load} />;
	}
	if (error) {
		return (
			<main className="error" role="alert">
				{error}
			</main>
		);
	}
	if (!projects) {
		return null;
	}
	const saved = (project: Project) => {
		setSelected(project.id);
		void load();
	};
	const project = projects.find((p) => p.id === selected) ?? projects[0];
	if (!project || selected === "new") {
		return (
			<main className="narrow stack">
				<ProjectForm project={null} onSaved={saved} />
				{project && (
					<button type="button" className="link" onClick={() => setSelected(null)}>
						Back to {project.name}
					</button>
				)}
			</main>
		);
	}
	return (
		<Workspace
			key={project.id}
			project={project}
			projects={projects}
			onSelect={setSelected}
			onSaved={saved}
		/>
	);
}

createRoot(document.querySelector("#root")!).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
