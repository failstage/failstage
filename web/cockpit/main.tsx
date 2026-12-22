import { StrictMode, useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Account, Project, Workspace } from "../../src/shared/protocol.ts";
import { ApiError, call, errorText } from "./api.ts";
import { useProject } from "./live.ts";
import { OutageView } from "./outage.tsx";
import { AdminView, TeamView } from "./people.tsx";
import { Brand, Footer, OpenLink, SignIn, takeLink } from "./sign-in.tsx";
import { HistoryView, ProjectForm, SetupView, UsageView } from "./views.tsx";
import "./styles.css";

type Page = "Outages" | "Usage" | "History" | "Setup" | "Team" | "Admin";
const PROJECT_PAGES: Array<Page> = ["Outages", "Usage", "History", "Setup"];

/** Stays in view while scrolling, so an outage can always be stopped. */
function StopBar({ projectId }: { projectId: string }) {
	const [error, setError] = useState("");
	return (
		<div className="alert stop">
			<span role={error ? "alert" : "status"}>
				{error ? `${error} The outage still ends at its time limit.` : "An outage is running."}
			</span>
			<button
				type="button"
				className="danger"
				onClick={() => {
					setError("");
					call(`/projects/${projectId}/stop`, "POST", {}).catch((error_: unknown) =>
						setError(errorText(error_)),
					);
				}}
			>
				Stop outage
			</button>
		</div>
	);
}

function ProjectPages({
	project,
	page: chosen,
	header,
	onChanged,
}: {
	project: Project;
	/** Null until someone chooses, so that a new project can open on Setup. */
	page: Page | null;
	header: (current: Page) => ReactNode;
	onChanged: () => void;
}) {
	const state = useProject(project.id);
	const isNew = state.overview?.visits === 0;
	const page = chosen ?? (isNew ? "Setup" : "Outages");
	const live = state.running.some((e) => e.status === "running");
	return (
		<>
			{header(page)}
			{live && <StopBar projectId={project.id} />}
			{!state.connected && (
				<div className="alert" role="status">
					Reconnecting…
				</div>
			)}
			{(state.overview?.dropped ?? 0) > 0 && (
				<div className="alert">
					This project reached its daily limit, so new activity isn&apos;t recorded until tomorrow
					(UTC).
				</div>
			)}
			<main>
				{page === "Outages" && <OutageView projectId={project.id} state={state} />}
				{page === "Usage" && <UsageView overview={state.overview} />}
				{page === "History" && <HistoryView projectId={project.id} history={state.history} />}
				{page === "Setup" && (
					<SetupView project={project} online={state.sessions.length} onSaved={onChanged} />
				)}
			</main>
		</>
	);
}

function Shell({ account, reload }: { account: Account; reload: () => Promise<void> }) {
	const usable = account.workspaces.filter((w) => !w.suspended);
	const [selected, setSelected] = useState("");
	const [page, setPage] = useState<Page | null>(null);
	const newIn = usable.find((w) => selected === `new:${w.id}`);
	const owner = (id: string) => usable.find((w) => w.projects.some((p) => p.id === id));
	const workspace: Workspace | undefined =
		newIn ?? owner(selected) ?? usable.find((w) => w.projects.length > 0) ?? usable[0];
	const project = newIn
		? undefined
		: (workspace?.projects.find((p) => p.id === selected) ?? workspace?.projects[0]);
	const pages: Array<Page> = [
		...(project ? PROJECT_PAGES : []),
		...(workspace ? (["Team"] as const) : []),
		...(account.isAdmin ? (["Admin"] as const) : []),
	];
	const elsewhere = page === "Team" || page === "Admin";
	const header = (current: Page | null) => (
		<header className="top">
			<Brand />
			{workspace && (
				<select
					aria-label="Project"
					value={project?.id ?? `new:${workspace.id}`}
					onChange={(e) => {
						setSelected(e.target.value);
						setPage(null);
					}}
				>
					{usable.map((w) => (
						<optgroup key={w.id} label={w.name}>
							{w.projects.map((p) => (
								<option key={p.id} value={p.id}>
									{p.name}
								</option>
							))}
							<option value={`new:${w.id}`}>New project…</option>
						</optgroup>
					))}
				</select>
			)}
			<nav>
				{pages.map((name) => (
					<button
						key={name}
						type="button"
						className={name === "Team" ? "apart" : undefined}
						aria-current={current === name ? "page" : undefined}
						onClick={() => setPage(name)}
					>
						{name}
					</button>
				))}
			</nav>
			<span className="who">{account.email || "Administrator"}</span>
			<button
				type="button"
				onClick={() => {
					call("/auth/logout", "POST", {}).then(reload, reload);
				}}
			>
				Sign out
			</button>
		</header>
	);

	return (
		<div className="app">
			{!project || elsewhere ? header(page) : null}
			{page === "Admin" && (
				<main>
					<AdminView />
				</main>
			)}
			{page === "Team" && workspace && (
				<main>
					<TeamView key={workspace.id} workspace={workspace} account={account} />
				</main>
			)}
			{!elsewhere && project && (
				<ProjectPages
					key={project.id}
					project={project}
					page={page}
					header={header}
					onChanged={() => void reload()}
				/>
			)}
			{!elsewhere && !project && workspace && (
				<main className="narrow">
					<ProjectForm
						project={null}
						path={`/workspaces/${workspace.id}/projects`}
						onSaved={(created) => {
							void reload().then(() => created && setSelected(created.id));
						}}
					/>
				</main>
			)}
			{!workspace && page !== "Admin" && (
				<main className="narrow">
					<p>
						{account.workspaces.length > 0
							? "This workspace is suspended. Contact the person who invited you."
							: "You're not in a workspace any more. Ask for a new invitation."}
					</p>
				</main>
			)}
			<Footer />
		</div>
	);
}

function App() {
	const [link, setLink] = useState(takeLink);
	const [account, setAccount] = useState<Account | "signed-out" | null>(null);
	const [error, setError] = useState("");
	const load = useCallback(async () => {
		try {
			setAccount(await call<Account>("/me"));
		} catch (error_) {
			if (error_ instanceof ApiError && error_.status === 401) {
				setAccount("signed-out");
			} else {
				setError(errorText(error_));
			}
		}
	}, []);
	useEffect(() => {
		// eslint-disable-next-line react/set-state-in-effect -- State changes only after the request.
		void load();
		// A link can also be opened in a tab that already shows Failstage.
		const onHash = () => {
			const opened = takeLink();
			if (opened) {
				setLink(opened);
			}
		};
		addEventListener("hashchange", onHash);
		return () => removeEventListener("hashchange", onHash);
	}, [load]);

	if (link) {
		return (
			<OpenLink
				key={link.token}
				link={link}
				onDone={() => {
					setLink(null);
					void load();
				}}
			/>
		);
	}
	if (error) {
		return (
			<main className="error" role="alert">
				{error}
			</main>
		);
	}
	if (account === null) {
		return null;
	}
	return account === "signed-out" ? (
		<SignIn onDone={() => void load()} />
	) : (
		<Shell key={account.userId} account={account} reload={load} />
	);
}

createRoot(document.querySelector("#root")!).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
