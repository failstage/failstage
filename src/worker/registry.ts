import { DurableObject } from "cloudflare:workers";
import { APP_USAGE_DAYS } from "../shared/protocol.ts";
import type {
	Account,
	AdminOverview,
	ApiToken,
	AppPage,
	AppUsage,
	Limits,
	LinkInfo,
	PendingInvite,
	Project,
	Team,
	Workspace,
} from "../shared/protocol.ts";
import { hashToken, SESSION_DAYS } from "./auth.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;
const LOGIN_LIFETIME = 15 * MINUTE;
const INVITE_LIFETIME = 7 * DAY;
/** Limits how much email one address or workspace can cause. */
const LOGINS_PER_HOUR = 5;
const INVITES_PER_DAY = 20;
/** Wrong administrator tokens from one address before it has to wait. */
const MAX_FAILURES = 10;
const FAILURE_WINDOW = 15 * MINUTE;

/** The built-in administrator, who signs in with ADMIN_TOKEN. */
const ADMIN = "admin";
const MAIN = "main";

const TOKENS_PER_PROJECT = 10;

const dayOf = (time: number) => Math.floor(time / DAY);

const NEW_WORKSPACE: Limits = { projects: 3, members: 5, sessions: 200, events: 200_000 };

type Row = Record<string, SqlStorageValue>;

interface ProjectRow extends Row {
	id: string;
	name: string;
	key: string;
	origins: string;
}

interface WorkspaceRow extends Row {
	id: string;
	name: string;
	suspended: number;
	max_projects: number | null;
	max_members: number | null;
	max_sessions: number | null;
	max_events: number | null;
}

interface InviteRow extends Row {
	viewer: number;
	id: string;
	email: string;
	workspace_id: string | null;
	expires_at: number;
}

export type Failure = { error: string };

function toProject({ id, name, key, origins }: ProjectRow): Project {
	return { id, name, key, origins: JSON.parse(origins) as Array<string> };
}

function toLimits(row: WorkspaceRow): Limits {
	return {
		projects: row.max_projects,
		members: row.max_members,
		sessions: row.max_sessions,
		events: row.max_events,
	};
}

/** Accounts, workspaces and projects. There is one instance, named "main". */
export class Registry extends DurableObject<Env> {
	private readonly sql: SqlStorage;
	/** Only in memory, so that addresses are never stored. */
	private readonly ingestion = new Map<string, { until: number; count: number }>();
	allowIngestion(address: string): boolean {
		const now = Date.now();
		const old = this.ingestion.get(address);
		if (old && old.until > now) {
			return ++old.count <= 1200;
		}
		if (this.ingestion.size >= 5000) {
			for (const [key, value] of this.ingestion) {
				if (value.until <= now) {
					this.ingestion.delete(key);
				}
			}
			if (this.ingestion.size >= 5000) {
				return false;
			}
		}
		this.ingestion.set(address, { until: now + 60_000, count: 1 });
		return true;
	}
	private readonly failures = new Map<string, { count: number; until: number }>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS projects (
				id TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE,
				origins TEXT NOT NULL, created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS users (
				id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
				is_admin INTEGER NOT NULL, created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS workspaces (
				id TEXT PRIMARY KEY, name TEXT NOT NULL, suspended INTEGER NOT NULL DEFAULT 0,
				max_projects INTEGER, max_members INTEGER, max_sessions INTEGER, max_events INTEGER,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS members (
				workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL,
				PRIMARY KEY (workspace_id, user_id)
			);
			CREATE TABLE IF NOT EXISTS invites (
				id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, email TEXT NOT NULL,
				workspace_id TEXT, open INTEGER NOT NULL, created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS logins (
				hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, open INTEGER NOT NULL,
				created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS sessions (
				hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS tokens (
				id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL,
				name TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER
			);
			CREATE TABLE IF NOT EXISTS audit (workspace TEXT NOT NULL,at INTEGER NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,detail TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS workspace_audit ON audit(workspace,at DESC);
 CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS activity (
				day INTEGER NOT NULL, workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
				PRIMARY KEY (day, workspace_id, user_id)
			);
			CREATE TABLE IF NOT EXISTS page_views (
				day INTEGER NOT NULL, page TEXT NOT NULL, views INTEGER NOT NULL,
				PRIMARY KEY (day, page)
			);
		`);
		const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(projects)").toArray();
		if (!columns.some(({ name }) => name === "workspace_id")) {
			// Projects from before accounts existed belong to the administrator.
			this.sql.exec(`ALTER TABLE projects ADD COLUMN workspace_id TEXT NOT NULL DEFAULT '${MAIN}'`);
		}
		if (
			!this.sql
				.exec<{ name: string }>("PRAGMA table_info(invites)")
				.toArray()
				.some((c) => c.name === "viewer")
		) {
			this.sql.exec("ALTER TABLE invites ADD COLUMN viewer INTEGER DEFAULT 0");
		}
		const tokenColumns = this.sql.exec<{ name: string }>("PRAGMA table_info(tokens)").toArray();
		if (!tokenColumns.some((c) => c.name === "expires_at")) {
			this.sql.exec("ALTER TABLE tokens ADD COLUMN expires_at INTEGER");
		}
		if (!tokenColumns.some(({ name }) => name === "created_by")) {
			this.sql.exec("ALTER TABLE tokens ADD COLUMN created_by TEXT");
		}
		const now = Date.now();
		this.sql.exec("INSERT OR IGNORE INTO users VALUES (?, '', 1, ?)", ADMIN, now);
		this.sql.exec(
			"INSERT OR IGNORE INTO workspaces (id, name, created_at) VALUES (?, 'Main', ?)",
			MAIN,
			now,
		);
		this.sql.exec("INSERT OR IGNORE INTO members VALUES (?, ?, 'owner')", MAIN, ADMIN);
		this.sql.exec("INSERT OR IGNORE INTO meta VALUES ('usage-since', ?)", String(dayOf(now)));
		void ctx.blockConcurrencyWhile(async () => {
			await this.endSessionsOfOldAdminToken(env.ADMIN_TOKEN);
			if ((await ctx.storage.getAlarm()) === null) {
				await ctx.storage.setAlarm(now + DAY);
			}
		});
	}

	/** A new administrator token must also end sessions that began with the old one. */
	private async endSessionsOfOldAdminToken(token: string): Promise<void> {
		const hash = await hashToken(`admin-session:${token}`);
		const known = this.first<{ value: string }>("SELECT value FROM meta WHERE key = 'admin'");
		if (known?.value !== hash) {
			this.sql.exec("DELETE FROM sessions WHERE user_id = ?", ADMIN);
			this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('admin', ?)", hash);
		}
	}

	/** Once a day, deletes email addresses and links that are no longer needed. */
	override async alarm(): Promise<void> {
		this.cleanUp(Date.now());
		await this.ctx.storage.setAlarm(Date.now() + DAY);
	}

	cleanUp(now: number): void {
		// Recent ones still count towards the limits on sending email.
		this.sql.exec(
			"DELETE FROM invites WHERE (open = 0 OR expires_at < ?) AND created_at < ?",
			now,
			now - DAY,
		);
		this.sql.exec("DELETE FROM logins WHERE expires_at < ?", now - DAY);
		this.deletePeopleWithoutWorkspace();
		this.sql.exec("DELETE FROM audit WHERE at<?", now - 30 * DAY);
		const oldest = dayOf(now) - APP_USAGE_DAYS;
		this.sql.exec("DELETE FROM activity WHERE day <= ?", oldest);
		this.sql.exec("DELETE FROM page_views WHERE day <= ?", oldest);
		this.sql.exec("DELETE FROM tokens WHERE expires_at<=?", now);
		this.sql.exec("DELETE FROM sessions WHERE expires_at < ?", now);
	}

	private deletePeopleWithoutWorkspace(): void {
		this.sql.exec(
			"DELETE FROM users WHERE is_admin = 0 AND id NOT IN (SELECT user_id FROM members)",
		);
		this.sql.exec("DELETE FROM sessions WHERE user_id NOT IN (SELECT id FROM users)");
		this.sql.exec("DELETE FROM logins WHERE user_id NOT IN (SELECT id FROM users)");
		this.sql.exec(
			"DELETE FROM activity WHERE (workspace_id, user_id) NOT IN (SELECT workspace_id, user_id FROM members)",
		);
	}

	private first<T extends Row>(query: string, ...params: Array<SqlStorageValue>): T | null {
		return this.sql.exec<T>(query, ...params).toArray()[0] ?? null;
	}

	private count(query: string, ...params: Array<SqlStorageValue>): number {
		return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${query}`, ...params).one().n;
	}

	// --- Signing in ---------------------------------------------------------

	private openSession(userId: string, sessionHash: string): void {
		const now = Date.now();
		this.sql.exec("DELETE FROM sessions WHERE expires_at < ?", now);
		this.sql.exec("DELETE FROM logins WHERE expires_at < ?", now - DAY);
		this.sql.exec(
			"INSERT INTO sessions VALUES (?, ?, ?)",
			sessionHash,
			userId,
			now + SESSION_DAYS * DAY,
		);
	}

	/** Whether an address has guessed the administrator token too often. */
	isBlocked(address: string): boolean {
		const entry = this.failures.get(address);
		return entry !== undefined && entry.until > Date.now() && entry.count >= MAX_FAILURES;
	}

	recordFailure(address: string): void {
		const now = Date.now();
		for (const [key, { until }] of this.failures) {
			if (until <= now) {
				this.failures.delete(key);
			}
		}
		const entry = this.failures.get(address) ?? { count: 0, until: now + FAILURE_WINDOW };
		entry.count++;
		this.failures.set(address, entry);
	}

	signInAdmin(sessionHash: string): void {
		this.openSession(ADMIN, sessionHash);
	}

	signOut(sessionHash: string): void {
		this.sql.exec("DELETE FROM sessions WHERE hash = ?", sessionHash);
	}

	/** Stores a sign-in link. Returns false if none should be sent. */
	startLogin(email: string, hash: string): boolean {
		const user = this.first<{ id: string }>(
			"SELECT id FROM users WHERE email = ? AND email != ''",
			email,
		);
		if (!user) {
			return false;
		}
		const now = Date.now();
		const recent = this.count(
			"logins WHERE user_id = ? AND created_at > ?",
			user.id,
			now - 60 * MINUTE,
		);
		if (recent >= LOGINS_PER_HOUR) {
			return false;
		}
		this.sql.exec(
			"INSERT INTO logins VALUES (?, ?, 1, ?, ?)",
			hash,
			user.id,
			now,
			now + LOGIN_LIFETIME,
		);
		return true;
	}

	inspectLogin(hash: string): LinkInfo | null {
		const row = this.first<{ email: string }>(
			`SELECT email FROM logins JOIN users ON users.id = user_id
			WHERE hash = ? AND open = 1 AND expires_at > ?`,
			hash,
			Date.now(),
		);
		return row ? { email: row.email, workspace: null, existing: true } : null;
	}

	confirmLogin(hash: string, sessionHash: string): boolean {
		const row = this.first<{ user_id: string }>(
			"UPDATE logins SET open = 0 WHERE hash = ? AND open = 1 AND expires_at > ? RETURNING user_id",
			hash,
			Date.now(),
		);
		if (!row) {
			return false;
		}
		this.openSession(row.user_id, sessionHash);
		return true;
	}

	account(sessionHash: string): Account | null {
		const user = this.first<{ id: string; email: string; is_admin: number }>(
			`SELECT users.id, email, is_admin FROM sessions JOIN users ON users.id = user_id
			WHERE hash = ? AND expires_at > ?`,
			sessionHash,
			Date.now(),
		);
		if (!user) {
			return null;
		}
		const workspaces = this.sql
			.exec<WorkspaceRow & { role: string }>(
				`SELECT workspaces.*, role FROM members JOIN workspaces ON workspaces.id = workspace_id
				WHERE user_id = ? ORDER BY created_at`,
				user.id,
			)
			.toArray()
			.map((row): Workspace => ({
				id: row.id,
				name: row.name,
				role: row.role === "viewer" ? "viewer" : row.role === "owner" ? "owner" : "member",
				suspended: row.suspended === 1,
				limits: toLimits(row),
				projects: this.projectsOf(row.id),
			}));
		return { userId: user.id, email: user.email, isAdmin: user.is_admin === 1, workspaces };
	}

	// --- Invitations --------------------------------------------------------

	/** Invites to a workspace, or to a new one when `workspaceId` is null. */
	invite(
		email: string,
		workspaceId: string | null,
		hash: string,
		viewer = false,
	): PendingInvite | Failure {
		const now = Date.now();
		// An earlier invitation to the same place is replaced.
		this.sql.exec(
			"UPDATE invites SET open = 0 WHERE email = ? AND workspace_id IS ? AND open = 1",
			email,
			workspaceId,
		);
		if (workspaceId !== null) {
			const member = this.count(
				"members JOIN users ON users.id = user_id WHERE workspace_id = ? AND email = ?",
				workspaceId,
				email,
			);
			if (member > 0) {
				return { error: "That person is already in this workspace." };
			}
			const workspace = this.first<WorkspaceRow>(
				"SELECT * FROM workspaces WHERE id = ?",
				workspaceId,
			);
			const taken =
				this.count("members WHERE workspace_id = ?", workspaceId) +
				this.count(
					"invites WHERE workspace_id = ? AND open = 1 AND expires_at > ?",
					workspaceId,
					now,
				);
			const max = workspace?.max_members ?? null;
			if (max !== null && taken >= max) {
				return {
					error: `This workspace can have ${max} people, including open invitations.`,
				};
			}
			const today = this.count(
				"invites WHERE workspace_id = ? AND created_at > ?",
				workspaceId,
				now - DAY,
			);
			if (today >= INVITES_PER_DAY) {
				return { error: "This workspace has sent too many invitations today. Try again tomorrow." };
			}
		}
		const invite = {
			id: crypto.randomUUID(),
			email,
			workspaceId,
			expiresAt: now + INVITE_LIFETIME,
		};
		this.sql.exec(
			"INSERT INTO invites VALUES (?, ?, ?, ?, 1, ?, ?,?)",
			invite.id,
			hash,
			email,
			workspaceId,
			now,
			invite.expiresAt,
			viewer ? 1 : 0,
		);
		return invite;
	}

	private invites(where: string, ...params: Array<SqlStorageValue>): Array<PendingInvite> {
		return this.sql
			.exec<InviteRow>(
				`SELECT id, email, workspace_id, expires_at,viewer FROM invites
				WHERE open = 1 AND expires_at > ? AND ${where} ORDER BY created_at DESC`,
				Date.now(),
				...params,
			)
			.toArray()
			.map((r) => ({
				id: r.id,
				email: r.email,
				workspaceId: r.workspace_id,
				expiresAt: r.expires_at,
				viewer: r.viewer === 1,
			}));
	}

	revokeInvite(id: string, workspaceId: string | null): void {
		this.sql.exec(
			"UPDATE invites SET open = 0 WHERE id = ? AND workspace_id IS ?",
			id,
			workspaceId,
		);
	}

	inspectInvite(hash: string): LinkInfo | null {
		const [invite] = this.invites("hash = ?", hash);
		if (!invite) {
			return null;
		}
		const workspace =
			invite.workspaceId === null
				? null
				: (this.first<{ name: string }>(
						"SELECT name FROM workspaces WHERE id = ?",
						invite.workspaceId,
					)?.name ?? null);
		return {
			email: invite.email,
			workspace,
			existing: this.count("users WHERE email = ?", invite.email) > 0,
		};
	}

	acceptInvite(
		hash: string,
		workspaceName: string,
		currentUser: string | null,
		sessionHash: string,
	): { newSession: boolean } | Failure {
		const [invite] = this.invites("hash = ?", hash);
		if (!invite) {
			return { error: "This invitation has expired or was already used. Ask for a new one." };
		}
		const user = this.first<{ id: string }>("SELECT id FROM users WHERE email = ?", invite.email);
		// An invitation proves nothing about an existing account, because the
		// person who sent it may have seen the link.
		if (user && user.id !== currentUser) {
			return { error: `Sign in as ${invite.email} first, then open the invitation again.` };
		}
		const now = Date.now();
		const userId = user?.id ?? crypto.randomUUID();
		if (!user) {
			this.sql.exec("INSERT INTO users VALUES (?, ?, 0, ?)", userId, invite.email, now);
		}
		if (invite.workspaceId === null) {
			const id = crypto.randomUUID();
			const { projects, members, sessions, events } = NEW_WORKSPACE;
			this.sql.exec(
				"INSERT INTO workspaces VALUES (?, ?, 0, ?, ?, ?, ?, ?)",
				id,
				workspaceName,
				projects,
				members,
				sessions,
				events,
				now,
			);
			this.sql.exec("INSERT INTO members VALUES (?, ?, 'owner')", id, userId);
		} else {
			this.sql.exec(
				"INSERT OR IGNORE INTO members VALUES (?, ?, ?)",
				invite.workspaceId,
				userId,
				invite.viewer ? "viewer" : "member",
			);
		}
		this.sql.exec("UPDATE invites SET open = 0 WHERE id = ?", invite.id);
		if (!user) {
			this.openSession(userId, sessionHash);
		}
		return { newSession: !user };
	}

	// --- Teams --------------------------------------------------------------

	private membersOf(workspaceId: string): Team["members"] {
		return this.sql
			.exec<{ id: string; email: string; role: string }>(
				`SELECT users.id, email, role FROM members JOIN users ON users.id = user_id
				WHERE workspace_id = ? ORDER BY role DESC, email`,
				workspaceId,
			)
			.toArray()
			.map((r) => ({
				userId: r.id,
				email: r.email,
				role: r.role === "viewer" ? "viewer" : r.role === "owner" ? "owner" : "member",
			}));
	}

	team(workspaceId: string): Team {
		return {
			members: this.membersOf(workspaceId),
			invites: this.invites("workspace_id = ?", workspaceId),
		};
	}

	renameWorkspace(id: string, name: string): void {
		this.sql.exec("UPDATE workspaces SET name = ? WHERE id = ?", name, id);
	}

	/** Why someone has to stay an owner, if they do. */
	private mustStayOwner(workspaceId: string, userId: string): Failure | null {
		if (userId === ADMIN) {
			return { error: "The administrator always owns this workspace." };
		}
		const owners = this.membersOf(workspaceId).filter((m) => m.role === "owner");
		return owners.length === 1 && owners[0]?.userId === userId
			? { error: "A workspace needs an owner. Make someone else an owner first." }
			: null;
	}

	setRole(
		workspaceId: string,
		userId: string,
		role: "owner" | "member" | "viewer",
	): Failure | null {
		if (!this.membersOf(workspaceId).some((m) => m.userId === userId)) {
			return { error: "This person isn't in the workspace any more." };
		}
		const failure = role !== "owner" ? this.mustStayOwner(workspaceId, userId) : null;
		if (!failure) {
			if (role !== "owner") {
				this.sql.exec(
					"DELETE FROM tokens WHERE created_by=? AND project_id IN (SELECT id FROM projects WHERE workspace_id=?)",
					userId,
					workspaceId,
				);
			}
			this.sql.exec(
				"UPDATE members SET role = ? WHERE workspace_id = ? AND user_id = ?",
				role,
				workspaceId,
				userId,
			);
		}
		return failure;
	}

	removeMember(workspaceId: string, userId: string): Failure | null {
		const failure = this.mustStayOwner(workspaceId, userId);
		if (failure) {
			return failure;
		}
		this.sql.exec(
			"DELETE FROM members WHERE workspace_id = ? AND user_id = ?",
			workspaceId,
			userId,
		);
		this.sql.exec(
			"DELETE FROM activity WHERE workspace_id = ? AND user_id = ?",
			workspaceId,
			userId,
		);
		// Whoever leaves may still have a copy of the tokens they created.
		this.sql.exec(
			`DELETE FROM tokens WHERE created_by = ?
			AND project_id IN (SELECT id FROM projects WHERE workspace_id = ?)`,
			userId,
			workspaceId,
		);
		return null;
	}

	// --- Use of the app -----------------------------------------------------

	/** Counts a page that someone opened. Totals aren't linked to the person. */
	seen(userId: string, workspaceId: string, page: AppPage, now = Date.now()): void {
		const day = dayOf(now);
		this.sql.exec("INSERT OR IGNORE INTO activity VALUES (?, ?, ?)", day, workspaceId, userId);
		this.sql.exec(
			`INSERT INTO page_views VALUES (?, ?, 1)
			ON CONFLICT (day, page) DO UPDATE SET views = views + 1`,
			day,
			page,
		);
	}

	usage(now: number): AppUsage {
		const today = dayOf(now);
		const after = today - APP_USAGE_DAYS;
		const activeSince = (day: number) =>
			this.sql
				.exec<{ n: number }>("SELECT COUNT(DISTINCT user_id) AS n FROM activity WHERE day > ?", day)
				.one().n;
		return {
			today,
			since: Number(
				this.first<{ value: string }>("SELECT value FROM meta WHERE key = 'usage-since'")?.value ??
					today,
			),
			active: {
				day: activeSince(today - 1),
				week: activeSince(today - 7),
				month: activeSince(after),
			},
			days: this.sql
				.exec<{ day: number; people: number }>(
					`SELECT day, COUNT(DISTINCT user_id) AS people FROM activity
					WHERE day > ? GROUP BY day ORDER BY day`,
					after,
				)
				.toArray(),
			people: this.sql
				.exec<AppUsage["people"][number]>(
					`SELECT users.id AS userId, email, workspaces.id AS workspaceId,
						workspaces.name AS workspace, MAX(day) AS lastDay, COUNT(day) AS days
					FROM members
					JOIN users ON users.id = members.user_id
					JOIN workspaces ON workspaces.id = members.workspace_id
					LEFT JOIN activity ON activity.user_id = members.user_id
						AND activity.workspace_id = members.workspace_id AND day > ?
					WHERE is_admin = 0
					GROUP BY users.id, workspaces.id
					ORDER BY lastDay DESC, days DESC, email`,
					after,
				)
				.toArray(),
			pages: this.sql
				.exec<{ page: string; views: number }>(
					`SELECT page, SUM(views) AS views FROM page_views
					WHERE day > ? GROUP BY page ORDER BY views DESC, page`,
					after,
				)
				.toArray(),
		};
	}

	// --- Administration -----------------------------------------------------

	adminOverview(): AdminOverview {
		return {
			usage: this.usage(Date.now()),
			workspaces: this.sql
				.exec<WorkspaceRow>("SELECT * FROM workspaces ORDER BY created_at")
				.toArray()
				.map((row) => ({
					id: row.id,
					name: row.name,
					suspended: row.suspended === 1,
					limits: toLimits(row),
					projects: this.count("projects WHERE workspace_id = ?", row.id),
					members: this.membersOf(row.id),
				})),
			invites: this.invites("workspace_id IS NULL"),
		};
	}

	updateWorkspace(id: string, limits: Limits, suspended: boolean): Failure | null {
		if (id === MAIN && suspended) {
			return { error: "The main workspace can't be suspended." };
		}
		this.sql.exec(
			`UPDATE workspaces SET max_projects = ?, max_members = ?, max_sessions = ?, max_events = ?,
			suspended = ? WHERE id = ?`,
			limits.projects,
			limits.members,
			limits.sessions,
			limits.events,
			suspended ? 1 : 0,
			id,
		);
		return null;
	}

	/** Deletes a workspace and any people who are in no other one. */
	deleteWorkspace(id: string): Failure | null {
		if (id === MAIN) {
			return { error: "The main workspace can't be deleted." };
		}
		this.sql.exec(
			"DELETE FROM tokens WHERE project_id IN (SELECT id FROM projects WHERE workspace_id = ?)",
			id,
		);
		this.sql.exec("DELETE FROM projects WHERE workspace_id = ?", id);
		this.sql.exec("DELETE FROM members WHERE workspace_id = ?", id);
		this.sql.exec("DELETE FROM invites WHERE workspace_id = ?", id);
		this.sql.exec("DELETE FROM audit WHERE workspace=?", id);
		this.sql.exec("DELETE FROM workspaces WHERE id = ?", id);
		this.deletePeopleWithoutWorkspace();
		return null;
	}

	emailOf(userId: string): string | null {
		return (
			this.first<{ email: string }>("SELECT email FROM users WHERE id = ? AND email != ''", userId)
				?.email ?? null
		);
	}

	// --- Projects -----------------------------------------------------------

	projectsOf(workspaceId: string): Array<Project> {
		return this.sql
			.exec<ProjectRow>(
				"SELECT * FROM projects WHERE workspace_id = ? ORDER BY created_at",
				workspaceId,
			)
			.toArray()
			.map(toProject);
	}

	/** Finds the project of a script tag, with what limits its use. */
	connection(key: string): { project: Project; limits: Limits; siblings: Array<string> } | null {
		const row = this.first<ProjectRow & { workspace_id: string }>(
			"SELECT * FROM projects WHERE key = ?",
			key,
		);
		const workspace =
			row &&
			this.first<WorkspaceRow>(
				"SELECT * FROM workspaces WHERE id = ? AND suspended = 0",
				row.workspace_id,
			);
		if (!row || !workspace) {
			return null;
		}
		return {
			project: toProject(row),
			limits: toLimits(workspace),
			siblings: this.projectsOf(workspace.id).map((p) => p.id),
		};
	}

	createProject(workspaceId: string, name: string, origins: Array<string>): Project | Failure {
		const workspace = this.first<WorkspaceRow>(
			"SELECT * FROM workspaces WHERE id = ?",
			workspaceId,
		);
		const max = workspace?.max_projects ?? null;
		if (max !== null && this.projectsOf(workspaceId).length >= max) {
			return { error: `This workspace can have ${max} projects.` };
		}
		const project: Project = {
			id: crypto.randomUUID(),
			name,
			key: `pk_${crypto.randomUUID().replaceAll("-", "")}`,
			origins,
		};
		this.insertProject(project, workspaceId);
		return project;
	}

	private insertProject(project: Project, workspaceId: string): void {
		this.sql.exec(
			"INSERT INTO projects (id, name, key, origins, created_at, workspace_id) VALUES (?, ?, ?, ?, ?, ?)",
			project.id,
			project.name,
			project.key,
			JSON.stringify(project.origins),
			Date.now(),
			workspaceId,
		);
	}

	/** Adds the sample project, and allows it on the current address. */
	ensureDemo(key: string, origin: string): void {
		const row = this.first<ProjectRow>("SELECT * FROM projects WHERE key = ?", key);
		if (!row) {
			this.insertProject(
				{ id: crypto.randomUUID(), name: "Demo shop", key, origins: [origin] },
				MAIN,
			);
			return;
		}
		const project = toProject(row);
		if (!project.origins.includes(origin)) {
			this.updateProject(project.id, project.name, [...project.origins, origin]);
		}
	}

	updateProject(id: string, name: string, origins: Array<string>): Project | null {
		const row = this.first<ProjectRow>(
			"UPDATE projects SET name = ?, origins = ? WHERE id = ? RETURNING *",
			name,
			JSON.stringify(origins),
			id,
		);
		return row && toProject(row);
	}

	deleteProject(id: string): void {
		this.sql.exec("DELETE FROM tokens WHERE project_id = ?", id);
		this.sql.exec("DELETE FROM projects WHERE id = ?", id);
	}

	// --- Access tokens ------------------------------------------------------

	record(workspace: string, actor: string, action: string, detail: string) {
		this.sql.exec(
			"INSERT INTO audit VALUES (?,?,?,?,?)",
			workspace,
			Date.now(),
			actor,
			action,
			detail.slice(0, 200),
		);
	}
	audit(workspace: string) {
		return this.sql
			.exec<{ at: number; actor: string; action: string; detail: string }>(
				"SELECT at, actor,action,detail FROM audit WHERE workspace=? ORDER BY at DESC,rowid DESC LIMIT 200",
				workspace,
			)
			.toArray();
	}
	sessionExpiry(hash: string) {
		return (
			this.first<{ expires_at: number }>("SELECT expires_at FROM sessions WHERE hash=?", hash)
				?.expires_at ?? 0
		);
	}
	tokens(projectId: string): Array<ApiToken> {
		return this.sql
			.exec<{
				id: string;
				name: string;
				created_at: number;
				expires_at: number | null;
				used_at: number | null;
			}>(
				"SELECT id, name, created_at, used_at,expires_at FROM tokens WHERE project_id = ? ORDER BY created_at",
				projectId,
			)
			.toArray()
			.map((r) => ({
				id: r.id,
				name: r.name,
				createdAt: r.created_at,
				usedAt: r.used_at,
				expiresAt: r.expires_at,
			}));
	}

	createToken(
		projectId: string,
		name: string,
		hash: string,
		createdBy: string,
		days = 90,
		rotate = "",
	): ApiToken | Failure {
		if (!Number.isInteger(days) || days < 1 || days > 365) {
			return { error: "Choose 1 to 365 days." };
		}
		if (rotate) {
			if (!this.tokens(projectId).some((t) => t.id === rotate)) {
				return { error: "Token not found." };
			}
			this.deleteToken(projectId, rotate);
		}
		if (this.tokens(projectId).length >= TOKENS_PER_PROJECT) {
			return { error: `A project can have ${TOKENS_PER_PROJECT} tokens. Delete one first.` };
		}
		const token = {
			id: crypto.randomUUID(),
			name,
			createdAt: Date.now(),
			usedAt: null,
			expiresAt: Date.now() + days * DAY,
		};
		this.sql.exec(
			`INSERT INTO tokens (id, hash, project_id, name, created_at, created_by,expires_at)
 VALUES (?, ?, ?, ?, ?, ?,?)`,
			token.id,
			hash,
			projectId,
			name,
			token.createdAt,
			createdBy,
			token.expiresAt,
		);
		return token;
	}

	deleteToken(projectId: string, id: string): void {
		this.sql.exec("DELETE FROM tokens WHERE id = ? AND project_id = ?", id, projectId);
	}

	/** The project that a token belongs to, unless its workspace is suspended. */
	projectOfToken(hash: string): Project | null {
		return this.tokenAccess(hash)?.project ?? null;
	}
	tokenAccess(hash: string) {
		const row = this.first<
			ProjectRow & { workspace_id: string; token_id: string; expires_at: number | null }
		>(
			`SELECT projects.*,tokens.id AS token_id,tokens.expires_at FROM tokens
			JOIN projects ON projects.id = project_id
			JOIN workspaces ON workspaces.id = workspace_id
			WHERE hash = ? AND suspended = 0 AND (expires_at IS NULL OR expires_at>?)`,
			hash,
			Date.now(),
		);
		if (!row) {
			return null;
		}
		this.sql.exec("UPDATE tokens SET used_at = ? WHERE hash = ?", Date.now(), hash);
		return {
			project: toProject(row),
			workspace: row.workspace_id,
			id: row.token_id,
			expires: row.expires_at,
		};
	}
}
