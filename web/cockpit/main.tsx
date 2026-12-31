import type { ReactNode } from "react";
import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Account, Project, Workspace, Experiment } from "../../src/shared/protocol.ts";
import { ApiError, call, errorText } from "./api.ts";
import { useProject } from "./live.ts";
import { CollapseIcon, useCollapsed } from "./collapse.tsx";
import { Menu, MenuLink } from "./menu.tsx";
import { OutageView } from "./outage.tsx";
import { AdminView, TeamView } from "./people.tsx";
import { ResilienceView } from "./resilience.tsx";
import type { Plan } from "./resilience.tsx";
import { PROJECT_PAGES, projectLink, useRoute } from "./route.ts";
import type { ProjectPage } from "./route.ts";
import { useSeen } from "./seen.ts";
import { RegressionAlerts, ServicesView } from "./services.tsx";
import { ChecksView, RepositoryForm, TokensForm, TrafficForm } from "./settings.tsx";
import { Logo, Footer, OpenLink, SignIn, takeLink } from "./sign-in.tsx";
import { HistoryView } from "./history.tsx";
import { ProjectForm, SetupView, UsageView } from "./views.tsx";
import { WiringView } from "./wiring.tsx";
import "./styles.css";

const PAGE_NAMES: Record<ProjectPage, string> = {
	outages: "Outages",
	resilience: "Resilience",
	wiring: "Wiring",
	checks: "Checks",
	services: "Services",
	usage: "Usage",
	history: "History",
	setup: "Setup",
};

/** Stays in view while scrolling, so an outage can always be stopped. */
function StopBar({ projectId, running }: { projectId: string; running: Array<Experiment> }) {
	const [error, setError] = useState("");
	return (
		<div className="alert stop">
			<span role={error ? "alert" : "status"}>
				{error ? `${error} The outage still ends at its time limit.` : "An outage is running."}
			</span>
			{[...running, ...(running.length > 1 ? [null] : [])].map((e) => (
				<button
					type="button"
					className="danger"
					key={e?.id ?? "all"}
					onClick={() => {
						setError("");
						call("/projects/" + projectId + "/stop", "POST", e ? { id: e.id } : {}).catch(
							(error_: unknown) => setError(errorText(error_)),
						);
					}}
				>
					{!e
						? "Stop all outages"
						: running.length === 1
							? "Stop outage"
							: "Stop " + e.name + " · " + e.id.slice(0, 6)}
				</button>
			))}
		</div>
	);
}

const ICONS = {
	outages: "M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z",
	resilience:
		"M2.5 2.5h4.2v4.2H2.5zM9.3 2.5h4.2v4.2H9.3zM2.5 9.3h4.2v4.2H2.5zM9.3 9.3h4.2v4.2H9.3z",
	wiring: "M2 3.5h3M2 12.5h3M11 8h3M5 3.5c4 0 2 4.5 6 4.5M5 12.5c4 0 2-4.5 6-4.5",
	checks: "M3 4l1.2 1.2L6.5 3M9 4.5h5M3 11l1.2 1.2L6.5 10M9 11.5h5",
	services: "M2.5 2.5h11v4.2h-11zM2.5 9.3h11v4.2h-11zM5 4.6h.1M5 11.4h.1",
	usage: "M3 13.5V9M8 13.5v-11M13 13.5V6",
	history: "M8 4.5V8l2.5 1.5M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12z",
	setup: "M5 4.5L1.5 8 5 11.5M11 4.5L14.5 8 11 11.5",
	team: "M6 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM1.5 13.5c0-5 9-5 9 0M10.5 2.8a2.5 2.5 0 0 1 0 4.4M12.5 9.8c1.3.6 2 1.8 2 3.7",
	admin: "M8 1.5l5.5 2v4c0 3.5-2.3 5.7-5.5 7-3.2-1.3-5.5-3.5-5.5-7v-4z",
};

function NavLink({
	icon,
	href,
	current,
	tip,
	children,
}: {
	icon: keyof typeof ICONS;
	href: string;
	current: boolean;
	/** Shows the name on hover, for when only the icon is visible. */
	tip: boolean;
	children: string;
}) {
	return (
		<a href={href} aria-current={current ? "page" : undefined} title={tip ? children : undefined}>
			<svg viewBox="0 0 16 16" width="17" height="17" aria-hidden="true">
				<path d={ICONS[icon]} />
			</svg>
			<span className="label">{children}</span>
		</a>
	);
}

/** Shows the page's name, and gives browser tabs and history one too. */
function PageTitle({
	name,
	of,
	hidden = false,
	children,
}: {
	name: string;
	of?: string;
	hidden?: boolean;
	children?: ReactNode;
}) {
	return (
		<>
			<title>{`${of ? `${name}, ${of}` : name} · Failstage`}</title>
			<div className={hidden ? "hidden" : "title"}>
				<h1>{name}</h1>
				{children}
			</div>
		</>
	);
}

/** Puts a page next to the sidebar, which marks the project page that is open. */
type Frame = (page: ProjectPage | null, children: ReactNode) => ReactNode;

function ProjectPages({
	project,
	countIn,
	isOwner,
	viewer,
	page: chosen,
	item,
	frame,
	onChanged,
}: {
	project: Project;
	/** The workspace to count page views in. Null for the administrator. */
	countIn: string | null;
	/** Whether the signed-in person owns the project's workspace. */
	isOwner: boolean;
	viewer: boolean;
	page: ProjectPage | null;
	/** The outage to show in the history. */
	item: string | null;
	frame: Frame;
	onChanged: () => void;
}) {
	const state = useProject(project.id);
	/** What another page suggested to test. It fills in the Outages page once. */
	const [plan, setPlan] = useState<Plan | null>(null);
	const prepare = (chosen: Plan) => {
		setPlan(chosen);
		location.hash = projectLink(project.id, "outages");
	};
	const isNew = state.overview?.visits === 0;
	const page =
		viewer && chosen !== "usage" && chosen !== "history"
			? "history"
			: (chosen ?? (isNew ? "setup" : "outages"));
	// Until the overview arrives, it isn't known which page opens by default.
	useSeen(countIn, chosen || state.overview ? page : null);
	const online = state.sessions.length;
	const settings = { projectId: project.id, overview: state.overview, onSaved: state.refresh };
	const live = state.running.some((e) => e.status === "running");
	return frame(
		page,
		<>
			{viewer && (
				<p role="status" className="alert">
					Read-only access
				</p>
			)}
			{live && !viewer && (
				<StopBar
					projectId={project.id}
					running={state.running.filter((e) => e.status === "running")}
				/>
			)}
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
				<PageTitle name={PAGE_NAMES[page]} of={project.name}>
					<span className="online" data-on={online > 0}>
						{online === 1 ? "1 session online" : `${online} sessions online`}
					</span>
				</PageTitle>
				<RegressionAlerts
					projectId={project.id}
					overview={state.overview}
					history={state.history}
					configure={page === "services"}
				/>
				{page === "outages" && <OutageView projectId={project.id} state={state} plan={plan} />}
				{page === "resilience" && <ResilienceView {...settings} onPlan={prepare} />}
				{page === "wiring" && (
					<WiringView projectId={project.id} overview={state.overview} onPlan={prepare} />
				)}
				{page === "usage" && <UsageView overview={state.overview} />}
				{page === "checks" && <ChecksView {...settings} />}
				{page === "services" && <ServicesView {...settings} />}
				{page === "history" && (
					<HistoryView
						sessions={state.sessions}
						viewer={viewer}
						settings={state.overview?.settings}
						onSaved={state.refresh}
						projectId={project.id}
						history={state.history}
						selected={item}
						repository={state.overview?.settings.repository ?? ""}
					/>
				)}
				{page === "setup" && (
					<SetupView
						overview={state.overview}
						project={project}
						online={online}
						isOwner={isOwner}
						onSaved={onChanged}
					>
						{isOwner && <TokensForm projectId={project.id} />}
						{state.overview && (
							<>
								<TrafficForm {...settings} />
								<RepositoryForm {...settings} />
							</>
						)}
					</SetupView>
				)}
			</main>
		</>,
	);
}

function Shell({ account, reload }: { account: Account; reload: () => Promise<void> }) {
	const route = useRoute();
	const [collapsed, toggleCollapsed] = useCollapsed("menu");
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
	const countIn = account.isAdmin ? null : (workspace?.id ?? null);
	useSeen(countIn, isTeamPage ? "team" : project || workspace?.role === "viewer" ? null : "new");

	const frame: Frame = (page, children) => (
		<div className="app" data-collapsed={collapsed}>
			<header className="side">
				<a className="brand" href="#/" aria-label="Failstage, start page">
					<Logo />
					<span>Failstage</span>
				</a>
				{workspace && (
					<Menu
						label={project ? `Project: ${project.name}` : "Choose a project"}
						button={
							<>
								<span className="initial" aria-hidden="true">
									{project?.name.slice(0, 1).toUpperCase() ?? "+"}
								</span>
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
								{w.role !== "viewer" && (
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
								)}
							</div>
						))}
					</Menu>
				)}
				<nav aria-label="Main">
					{project &&
						PROJECT_PAGES.filter(
							(p) => workspace?.role !== "viewer" || p === "usage" || p === "history",
						).map((p) => (
							<NavLink
								key={p}
								icon={p}
								href={projectLink(project.id, p)}
								current={page === p}
								tip={collapsed}
							>
								{PAGE_NAMES[p]}
							</NavLink>
						))}
					{project && <hr />}
					{workspace && (
						<NavLink
							icon="team"
							href={`#/team/${workspace.id}`}
							current={isTeamPage}
							tip={collapsed}
						>
							Team
						</NavLink>
					)}
					{account.isAdmin && (
						<NavLink icon="admin" href="#/admin" current={isAdminPage} tip={collapsed}>
							Admin
						</NavLink>
					)}
				</nav>
				<button
					type="button"
					className="collapse"
					aria-expanded={!collapsed}
					title={collapsed ? "Expand menu" : undefined}
					onClick={toggleCollapsed}
				>
					<CollapseIcon side="left" collapsed={collapsed} />
					<span className="label">{collapsed ? "Expand menu" : "Collapse menu"}</span>
				</button>
				<Menu
					label="Account"
					button={
						<>
							<span className="avatar" aria-hidden="true">
								{name.slice(0, 1).toUpperCase()}
							</span>
							<span className="name">{name}</span>
						</>
					}
				>
					<p>{name}</p>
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
			<div className="body">
				{children}
				<Footer />
			</div>
		</div>
	);

	if (isAdminPage) {
		return frame(
			null,
			<main>
				<PageTitle name="Admin" />
				<AdminView />
			</main>,
		);
	}
	if (isTeamPage) {
		return frame(
			null,
			<main>
				<PageTitle name="Team" of={workspace.name} />
				<TeamView key={workspace.id} workspace={workspace} account={account} onRenamed={reload} />
			</main>,
		);
	}
	if (project) {
		return (
			<ProjectPages
				key={project.id}
				project={project}
				countIn={countIn}
				isOwner={workspace?.role === "owner"}
				viewer={workspace?.role === "viewer"}
				page={route.at === "project" ? route.page : null}
				item={(route.at === "project" && route.item) || null}
				frame={frame}
				onChanged={() => void reload()}
			/>
		);
	}
	if (workspace?.role === "viewer") {
		return frame(null, <main>Ask an owner to create a project.</main>);
	}
	if (workspace) {
		return frame(
			null,
			<main className="narrow">
				<PageTitle name="New project" hidden />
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
			</main>,
		);
	}
	return frame(
		null,
		<main className="narrow">
			<PageTitle name="No workspace" />
			<p>
				{account.workspaces.length > 0
					? "This workspace is suspended. Contact the person who invited you."
					: "You're not in a workspace any more. Ask for a new invitation."}
			</p>
		</main>,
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
