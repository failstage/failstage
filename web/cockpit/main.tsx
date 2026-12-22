import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Account, Project, Workspace } from "../../src/shared/protocol.ts";
import { ApiError, call, errorText } from "./api.ts";
import { useProject } from "./live.ts";
import { Menu, MenuLink } from "./menu.tsx";
import { OutageView } from "./outage.tsx";
import { AdminView, TeamView } from "./people.tsx";
import { PROJECT_PAGES, projectLink, useRoute } from "./route.ts";
import type { ProjectPage } from "./route.ts";
import { Logo, Footer, OpenLink, SignIn, takeLink } from "./sign-in.tsx";
import { HistoryView, ProjectForm, SetupView, UsageView } from "./views.tsx";
import "./styles.css";

const PAGE_NAMES: Record<ProjectPage, string> = {
	outages: "Outages",
	usage: "Usage",
	history: "History",
	setup: "Setup",
};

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

/** Names the page for browser tabs, history and screen readers. */
function PageTitle({ children }: { children: string }) {
	return (
		<>
			<title>{`${children} · Failstage`}</title>
			<h1 className="hidden">{children}</h1>
		</>
	);
}

function ProjectPages({
	project,
	page: chosen,
	onChanged,
}: {
	project: Project;
	page: ProjectPage | null;
	onChanged: () => void;
}) {
	const state = useProject(project.id);
	const isNew = state.overview?.visits === 0;
	const page = chosen ?? (isNew ? "setup" : "outages");
	const live = state.running.some((e) => e.status === "running");
	return (
		<>
			<nav className="tabs" aria-label="Project">
				{PROJECT_PAGES.map((name) => (
					<a
						key={name}
						href={projectLink(project.id, name)}
						aria-current={page === name ? "page" : undefined}
					>
						{PAGE_NAMES[name]}
					</a>
				))}
			</nav>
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
				<PageTitle>{`${PAGE_NAMES[page]}, ${project.name}`}</PageTitle>
				{page === "outages" && <OutageView projectId={project.id} state={state} />}
				{page === "usage" && <UsageView overview={state.overview} />}
				{page === "history" && <HistoryView projectId={project.id} history={state.history} />}
				{page === "setup" && (
					<SetupView project={project} online={state.sessions.length} onSaved={onChanged} />
				)}
			</main>
		</>
	);
}

function Shell({ account, reload }: { account: Account; reload: () => Promise<void> }) {
	const route = useRoute();
	const usable = account.workspaces.filter((w) => !w.suspended);
	const at = "id" in route ? route.id : "";
	const workspace: Workspace | undefined =
		usable.find((w) => w.id === at || w.projects.some((p) => p.id === at)) ??
		usable.find((w) => w.projects.length > 0) ??
		usable[0];
	const project =
		route.at === "new"
			? undefined
			: (workspace?.projects.find((p) => p.id === at) ?? workspace?.projects[0]);
	const isAdminPage = route.at === "admin" && account.isAdmin;
	const isTeamPage = route.at === "team" && workspace !== undefined;
	const name = account.email || "Administrator";

	return (
		<div className="app">
			<header className="top">
				<a className="brand" href="#/" aria-label="Failstage, start page">
					<Logo />
					<span>Failstage</span>
				</a>
				{workspace && (
					<Menu
						label={project ? `Project: ${project.name}` : "Choose a project"}
						button={
							<>
								<strong>{project?.name ?? "New project"}</strong>
								{usable.length > 1 && <span className="of">{workspace.name}</span>}
							</>
						}
					>
						{usable.map((w) => (
							<div key={w.id} role="group" aria-label={w.name}>
								<p>{w.name}</p>
								{w.projects.map((p) => (
									<MenuLink
										key={p.id}
										href={projectLink(p.id)}
										current={!isAdminPage && !isTeamPage && p.id === project?.id}
									>
										{p.name}
									</MenuLink>
								))}
								<MenuLink href={`#/new/${w.id}`}>
									<svg
										className="plus"
										viewBox="0 0 16 16"
										width="14"
										height="14"
										aria-hidden="true"
									>
										<path d="M8 3v10M3 8h10" />
									</svg>
									New project
								</MenuLink>
							</div>
						))}
					</Menu>
				)}
				<Menu
					label="Account"
					align="end"
					button={
						<span className="avatar" aria-hidden="true">
							{name.slice(0, 1).toUpperCase()}
						</span>
					}
				>
					<p>{name}</p>
					{workspace && (
						<MenuLink href={`#/team/${workspace.id}`} current={isTeamPage}>
							Team
						</MenuLink>
					)}
					{account.isAdmin && (
						<MenuLink href="#/admin" current={isAdminPage}>
							Admin
						</MenuLink>
					)}
					<hr />
					<button
						type="button"
						onClick={() => {
							history.replaceState(null, "", "/");
							call("/auth/logout", "POST", {}).then(reload, reload);
						}}
					>
						Sign out
					</button>
				</Menu>
			</header>
			{isAdminPage ? (
				<main>
					<PageTitle>Admin</PageTitle>
					<AdminView />
				</main>
			) : isTeamPage ? (
				<main>
					<PageTitle>{`Team, ${workspace.name}`}</PageTitle>
					<TeamView key={workspace.id} workspace={workspace} account={account} />
				</main>
			) : project ? (
				<ProjectPages
					key={project.id}
					project={project}
					page={route.at === "project" ? route.page : null}
					onChanged={() => void reload()}
				/>
			) : workspace ? (
				<main className="narrow">
					<PageTitle>New project</PageTitle>
					<ProjectForm
						key={workspace.id}
						project={null}
						path={`/workspaces/${workspace.id}/projects`}
						onSaved={(created) => {
							void reload().then(() => {
								if (created) {
									location.hash = projectLink(created.id);
								}
							});
						}}
					/>
				</main>
			) : (
				<main className="narrow">
					<PageTitle>No workspace</PageTitle>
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
