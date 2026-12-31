import { DurableObject } from "cloudflare:workers";
import {
	findJourneys,
	percentile,
	predict,
	suggest,
	trafficShare,
	verify,
} from "../shared/analysis.ts";
import type { Observation } from "../shared/analysis.ts";
import { MIN_COVERAGE } from "../shared/gaps.ts";
import { failuresKey, faultKey, matchesTarget, targetKey, targetsOf } from "../shared/paths.ts";
import type {
	ActiveFault,
	Check,
	CockpitMessage,
	EndpointStats,
	Experiment,
	ExperimentResult,
	Failure,
	GroupStats,
	Journey,
	LiveSession,
	Overview,
	PageSnapshot,
	Prediction,
	ProjectSettings,
	RunContext,
	SdkCommand,
	SdkMessage,
	ServiceStats,
	Severity,
	StartExperiment,
	Target,
	TelemetryEvent,
} from "../shared/protocol.ts";
import { collectFindings, journeyRisks, resilienceMap } from "../shared/resilience.ts";
import { windowOf } from "../shared/stages.ts";
import { parseSdkMessage } from "./validate.ts";

const DAY = 86_400_000;
const KEEP = 30 * DAY;
/** Time after an outage ends to see whether open pages recover by themselves. */
const SETTLING = 8000;
/** Time for the last events to arrive when no page is left to watch. */
const DRAINING = 1500;
const MAX_BASELINES = 100;
const BASELINE_WINDOW = 3_600_000;
/** Pictures are large, so each uses up more of the daily limit than an event. */
const PICTURE_COST = 20;
/** Holds for every project, also those without a limit on events. */
const PICTURES_PER_EXPERIMENT = 300;
const MAX_SOCKETS = 1000;
/** Far more than the script sends. Only a flood gets there, and is cut off. */
const MAX_MESSAGES = 100;
const MESSAGE_WINDOW = 10_000;
/** Every write costs money, so a flood of dropped events isn't written one by one. */
const DROPPED_INTERVAL = 10_000;

/** Survives hibernation, unlike fields of the class. */
type Attachment =
	| { role: "cockpit"; actor: string; expires: number }
	| { role: "sdk"; origin: string; session: LiveSession | null; maxEvents: number | null };

type Row = Record<string, SqlStorageValue>;

interface ExperimentRow extends Row {
	id: string;
	name: string;
	targets: string;
	fault: string;
	session_ids: string;
	status: string;
	started_at: number;
	ends_at: number;
	ended_at: number | null;
	prediction: string;
	result: string | null;
	failures: string | null;
	label: string | null;
	context: string | null;
}

function toExperiment(row: ExperimentRow): Experiment {
	return {
		id: row.id,
		name: row.name,
		failures:
			row.failures === null
				? [
						{
							targets: JSON.parse(row.targets) as Array<Target>,
							fault: JSON.parse(row.fault) as Failure["fault"],
						},
					]
				: (JSON.parse(row.failures) as Array<Failure>),
		label: row.label,
		context: row.context === null ? null : (JSON.parse(row.context) as RunContext),
		sessionIds: JSON.parse(row.session_ids) as Array<string>,
		status: row.status as Experiment["status"],
		startedAt: row.started_at,
		endsAt: row.ends_at,
		endedAt: row.ended_at,
		prediction: JSON.parse(row.prediction) as Prediction,
		result: row.result === null ? null : (JSON.parse(row.result) as ExperimentResult),
	};
}

const CHECK_LABEL: Record<Check["kind"], (value: string) => string> = {
	text: (value) => `Shows “${value}”`,
	absent: (value) => `Doesn't show “${value}”`,
	element: (value) => `Shows ${value}`,
	enabled: (value) => `${value} can be used`,
};

/** Live connections, history and experiments of one project. */
export class ProjectRoom extends DurableObject<Env> {
	private readonly sql: SqlStorage;
	/** Messages per connection. Hibernation clears it, but only after a quiet time. */
	private readonly received = new Map<WebSocket, { since: number; count: number }>();
	/** Events over the daily limit that aren't in the database yet. */
	private dropped = { day: 0, count: 0, savedAt: 0 };

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS visits (
				id TEXT PRIMARY KEY, session TEXT NOT NULL, route TEXT NOT NULL, prev TEXT,
				t INTEGER NOT NULL, settle_ms INTEGER, exp TEXT
			) WITHOUT ROWID;
			CREATE INDEX IF NOT EXISTS visits_baseline ON visits(route,t DESC,settle_ms) WHERE exp IS NULL AND settle_ms IS NOT NULL;
 CREATE INDEX IF NOT EXISTS visits_exp ON visits(exp) WHERE exp IS NOT NULL;
 CREATE TABLE IF NOT EXISTS requests (
				t INTEGER NOT NULL, visit TEXT NOT NULL, route TEXT NOT NULL,
				method TEXT NOT NULL, origin TEXT NOT NULL, path TEXT NOT NULL,
				status INTEGER NOT NULL, ms INTEGER NOT NULL, trigger TEXT NOT NULL,
				faulted INTEGER NOT NULL, exp TEXT
			);
			CREATE INDEX IF NOT EXISTS requests_exp ON requests (exp) WHERE exp IS NOT NULL;
			CREATE TABLE IF NOT EXISTS errors (
				t INTEGER NOT NULL, route TEXT NOT NULL, name TEXT NOT NULL,
				message TEXT NOT NULL, exp TEXT
			);
			CREATE TABLE IF NOT EXISTS vitals (
				t INTEGER NOT NULL, route TEXT NOT NULL, name TEXT NOT NULL,
				value REAL NOT NULL, exp TEXT
			);
			CREATE TABLE IF NOT EXISTS experiments (
				id TEXT PRIMARY KEY, name TEXT NOT NULL, targets TEXT NOT NULL,
				fault TEXT NOT NULL, session_ids TEXT NOT NULL, status TEXT NOT NULL,
				started_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, ended_at INTEGER,
				prediction TEXT NOT NULL, result TEXT
			);
			CREATE TABLE IF NOT EXISTS snapshots (
				exp TEXT NOT NULL, route TEXT NOT NULL, phase TEXT NOT NULL,
				html TEXT NOT NULL, text INTEGER NOT NULL, nodes INTEGER NOT NULL,
				width INTEGER NOT NULL, height INTEGER NOT NULL,
				PRIMARY KEY (exp, route, phase)
			);
			CREATE TABLE IF NOT EXISTS usage (
				day INTEGER PRIMARY KEY, events INTEGER NOT NULL, dropped INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS checks (
				exp TEXT NOT NULL, route TEXT NOT NULL, id TEXT NOT NULL, phase TEXT NOT NULL,
				label TEXT NOT NULL, ok INTEGER NOT NULL, PRIMARY KEY (exp, route, id, phase)
			);
			CREATE TABLE IF NOT EXISTS silent (
				exp TEXT NOT NULL, route TEXT NOT NULL, PRIMARY KEY (exp, route)
			);
			CREATE TABLE IF NOT EXISTS diagnostics (name TEXT PRIMARY KEY,t INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS leases (session TEXT PRIMARY KEY,origin TEXT NOT NULL,exp TEXT NOT NULL,until INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS baseline_runs (
				label TEXT PRIMARY KEY, until INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS baselines (
				route TEXT PRIMARY KEY, html TEXT NOT NULL, text INTEGER NOT NULL, nodes INTEGER NOT NULL,
				width INTEGER NOT NULL, height INTEGER NOT NULL, t INTEGER NOT NULL
			);
		`);
		for (const [table, column, definition] of [
			["requests", "stage", "INTEGER DEFAULT 0"],
			["checks", "invalid", "INTEGER DEFAULT 0"],
			["experiments", "baseline_at", "INTEGER"],
			["experiments", "dropped", "INTEGER DEFAULT 0"],
		] as const) {
			if (
				!this.sql
					.exec<{ name: string }>(`PRAGMA table_info(${table})`)
					.toArray()
					.some((r) => r.name === column)
			) {
				this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
			}
		}
		if (
			!this.sql
				.exec<{ name: string }>("PRAGMA table_info(baselines)")
				.toArray()
				.some((r) => r.name === "run")
		) {
			this.ctx.storage.transactionSync(() => {
				this.sql.exec(`ALTER TABLE baselines RENAME TO old_baselines;
 CREATE TABLE baselines (run TEXT NOT NULL, route TEXT NOT NULL,html TEXT NOT NULL,text INTEGER NOT NULL,nodes INTEGER NOT NULL,width INTEGER NOT NULL,height INTEGER NOT NULL,t INTEGER NOT NULL,PRIMARY KEY(run,route));
 INSERT INTO baselines SELECT 'legacy',* FROM old_baselines;
 DROP TABLE old_baselines;`);
			});
		}
		const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(experiments)").toArray();
		for (const name of ["failures", "label", "context"]) {
			if (!columns.some((column) => column.name === name)) {
				this.sql.exec(`ALTER TABLE experiments ADD COLUMN ${name} TEXT`);
			}
		}
	}

	// --- Connections --------------------------------------------------------

	override async fetch(request: Request): Promise<Response> {
		const { searchParams } = new URL(request.url);
		const role = searchParams.get("role");
		if (role === "sdk" && this.ctx.getWebSockets("sdk").length >= MAX_SOCKETS) {
			return new Response("Too many sessions", { status: 429 });
		}
		const { 0: client, 1: server } = new WebSocketPair();
		if (role === "cockpit") {
			this.ctx.acceptWebSocket(server, ["cockpit"]);
			const expires = Math.min(Number(searchParams.get("expires")), Date.now() + 15 * 60_000);
			server.serializeAttachment({
				role,
				actor: searchParams.get("actor") ?? "",
				expires,
			} satisfies Attachment);
			await this.scheduleAlarm();
			this.sendTo(server, { type: "sessions", sessions: this.sessions() });
			this.sendTo(server, { type: "experiments", running: this.running() });
		} else {
			this.ctx.acceptWebSocket(server, ["sdk"]);
			const limit = searchParams.get("events");
			const maxEvents = limit === null ? null : Number(limit);
			server.serializeAttachment({
				role: "sdk",
				origin: request.headers.get("origin") ?? "",
				session: null,
				maxEvents,
			} satisfies Attachment);
		}
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
		const attachment = ws.deserializeAttachment() as Attachment;
		// The cockpit only listens. It acts through the authenticated API.
		if (attachment.role !== "sdk" || this.isFlooding(ws) || typeof raw !== "string") {
			return;
		}
		if (raw.length > 900_000) {
			ws.close(1009, "Message too large");
			return;
		}
		let message: SdkMessage;
		try {
			message = parseSdkMessage(raw, Date.now());
		} catch (error) {
			console.warn({ message: "Dropped an invalid SDK message", error: String(error) });
			return;
		}
		if (message.type === "hello") {
			const session: LiveSession = {
				sessionId: message.sessionId,
				code: message.sessionId.slice(0, 4).toUpperCase(),
				route: message.route,
				browser: message.browser,
				server: message.server,
				label: message.label,
				connectedAt: Date.now(),
			};
			ws.serializeAttachment({ ...attachment, session } satisfies Attachment);
			const checks = this.settings().checks.filter((c) => c.route === session.route);
			if (checks.length > 0) {
				this.sendTo(ws, { type: "checks", checks });
			}
			this.join(session);
			this.sendFaults(ws, session.sessionId, false);
			this.broadcast({ type: "sessions", sessions: this.sessions() });
			return;
		}
		const { session } = attachment;
		if (!session) {
			return;
		}
		if (message.type === "heartbeat") {
			const active = this.experiments("status='running' AND ends_at>?", Date.now()).find((e) =>
				e.sessionIds.includes(session.sessionId),
			);
			if (active) {
				if (session.server) {
					this.renewServer(session.sessionId, attachment.origin, active.id);
				}
				this.sendTo(ws, { type: "lease" });
			} else {
				this.sendTo(ws, { type: "faults", active: [], reload: false });
			}
			return;
		}
		if (message.type === "snapshot") {
			const isExpected =
				message.phase !== "baseline" || (session.label !== "" && this.isBaseline(session.label));
			if (!isExpected || !this.withinDailyLimit(PICTURE_COST, attachment.maxEvents)) {
				return;
			}
			if (message.phase !== "baseline" && !this.assigned(session.sessionId, message.experimentId)) {
				return;
			}
			this.saveSnapshot(
				message.experimentId,
				message.route,
				message.phase,
				message.snapshot,
				session.label,
			);
			await this.ensureAlarm();
			this.broadcastExperiments();
			return;
		}
		if (
			message.events.length === 0 ||
			!this.withinDailyLimit(message.events.length, attachment.maxEvents)
		) {
			return;
		}
		this.saveEvents(session.sessionId, message.events);
		if (message.route !== session.route) {
			const moved = { ...session, route: message.route };
			this.sendTo(ws, {
				type: "checks",
				checks: this.settings().checks.filter((c) => c.route === message.route),
			});
			ws.serializeAttachment({ ...attachment, session: moved } satisfies Attachment);
			this.broadcast({ type: "sessions", sessions: this.sessions() });
		}
		this.broadcast({ type: "feed", code: session.code, events: message.events });
		if (message.events.some((event) => event.exp !== null)) {
			this.broadcastExperiments();
		}
		await this.ensureAlarm();
	}

	/** Disconnects whoever sends too much. What was already on its way is ignored. */
	private isFlooding(ws: WebSocket): boolean {
		const now = Date.now();
		let received = this.received.get(ws);
		if (!received || (received.count <= MAX_MESSAGES && now - received.since >= MESSAGE_WINDOW)) {
			received = { since: now, count: 0 };
			this.received.set(ws, received);
		}
		received.count++;
		if (received.count === MAX_MESSAGES + 1) {
			console.warn({ message: "Disconnected a session that sent too many messages" });
			ws.close(1008, "Too many messages");
		}
		return received.count > MAX_MESSAGES;
	}

	/** Without one, nothing would delete old activity. */
	private async ensureAlarm(): Promise<void> {
		if ((await this.ctx.storage.getAlarm()) === null) {
			await this.scheduleAlarm();
		}
	}

	/**
	 * Automated tests compare pages with these pictures. Only a run that an
	 * access token announced may record them, since project keys are public.
	 */
	expectBaseline(label: string): void {
		this.sql.exec("DELETE FROM baseline_runs WHERE until < ?", Date.now());
		this.sql.exec(
			"INSERT OR REPLACE INTO baseline_runs VALUES (?, ?)",
			label,
			Date.now() + BASELINE_WINDOW,
		);
	}

	private isBaseline(label: string): boolean {
		return (
			this.sql
				.exec("SELECT 1 FROM baseline_runs WHERE label = ? AND until > ?", label, Date.now())
				.toArray().length > 0
		);
	}

	/** Adds a session to the running experiments that wait for its label. */
	private join(session: LiveSession): void {
		if (!session.label) {
			return;
		}
		for (const e of this.experiments("status = 'running' AND label = ?", session.label)) {
			if (!e.sessionIds.includes(session.sessionId)) {
				this.sql.exec(
					"UPDATE experiments SET session_ids = ? WHERE id = ?",
					JSON.stringify([...e.sessionIds, session.sessionId]),
					e.id,
				);
			}
		}
	}

	/** Events from a customer's server, for a session in one of its browsers. */
	private diagnostic(name: string) {
		return (
			this.sql.exec<{ t: number }>("SELECT t FROM diagnostics WHERE name=?", name).toArray()[0]
				?.t ?? null
		);
	}
	async collect(
		sessionId: string,
		events: Array<TelemetryEvent>,
		maxEvents: number | null,
	): Promise<void> {
		if (events.length === 0 || !this.withinDailyLimit(events.length, maxEvents)) {
			return;
		}
		this.sql.exec("INSERT OR REPLACE INTO diagnostics VALUES ('server',?)", Date.now());
		this.saveEvents(sessionId, events);
		const code = sessionId.slice(0, 4).toUpperCase();
		this.broadcast({ type: "feed", code, events });
		if (events.some((event) => event.exp !== null)) {
			this.broadcastExperiments();
		}
		await this.ensureAlarm();
	}

	override webSocketClose(ws: WebSocket): void {
		this.received.delete(ws);
		ws.close();
		this.broadcast({ type: "sessions", sessions: this.sessions(ws) });
	}

	override webSocketError(ws: WebSocket): void {
		this.received.delete(ws);
		this.broadcast({ type: "sessions", sessions: this.sessions(ws) });
	}

	private sdkSockets(): Array<{ ws: WebSocket; session: LiveSession }> {
		return this.ctx.getWebSockets("sdk").flatMap((ws) => {
			const attachment = ws.deserializeAttachment() as Attachment;
			return attachment.role === "sdk" && attachment.session
				? [{ ws, session: attachment.session }]
				: [];
		});
	}

	private sessions(closing?: WebSocket): Array<LiveSession> {
		const byId = new Map<string, LiveSession>();
		for (const { ws, session } of this.sdkSockets()) {
			if (ws !== closing) {
				byId.set(session.sessionId, session);
			}
		}
		return [...byId.values()].sort((a, b) => a.connectedAt - b.connectedAt);
	}

	private sendTo(ws: WebSocket, message: CockpitMessage | SdkCommand): void {
		try {
			ws.send(JSON.stringify(message));
		} catch {
			// The socket is closing. Its close handler updates the session list.
		}
	}

	private broadcastExperiments() {
		if (this.ctx.getWebSockets("cockpit").length > 0) {
			this.broadcast({ type: "experiments", running: this.running() });
		}
	}
	private broadcast(message: CockpitMessage): void {
		for (const ws of this.ctx.getWebSockets("cockpit")) {
			const a = ws.deserializeAttachment() as Attachment;
			if (a.role === "cockpit" && !(a.expires > Date.now())) {
				ws.close(4001, "Renew access");
				continue;
			}
			this.sendTo(ws, message);
		}
	}

	/** Sends a session its complete list of faults, which is often empty. */
	private sendFaults(ws: WebSocket, sessionId: string, reload: boolean): void {
		const now = Date.now();
		const active: Array<ActiveFault> = this.experiments("status = 'running' AND ends_at > ?", now)
			.filter((e) => e.sessionIds.includes(sessionId))
			.flatMap((e) =>
				e.failures.map((failure) => {
					const { since, until } = windowOf(failure, e.startedAt, e.endsAt);
					return {
						...failure,
						experimentId: e.id,
						remainingMs: until - now,
						...(failure.from === undefined ? null : { startsInMs: since - now }),
					};
				}),
			)
			// Stages that are over.
			.filter((fault) => fault.remainingMs > 0);
		const a = ws.deserializeAttachment() as Attachment;
		if (active[0] && a.role === "sdk" && a.session?.server) {
			this.renewServer(sessionId, a.origin, active[0].experimentId);
		}
		this.sendTo(ws, { type: "faults", active, reload });
	}

	/** Distinct browser sessions connected now. */
	online(): number {
		return this.sessions().length;
	}

	/** Disconnects cockpits, whose access is checked again as they reconnect. */
	limitOrigins(origins: Array<string>) {
		for (const ws of this.ctx.getWebSockets("sdk")) {
			const a = ws.deserializeAttachment() as Attachment;
			if (a.role === "sdk" && !origins.includes(a.origin)) {
				ws.close(4001, "Origin changed");
			}
		}
	}
	closeCockpits(actor?: string): void {
		for (const ws of this.ctx.getWebSockets("cockpit")) {
			const a = ws.deserializeAttachment() as Attachment;
			if (actor && a.role === "cockpit" && a.actor !== actor) {
				continue;
			}
			ws.close(4001, "Access changed");
		}
	}

	closeAll(): void {
		for (const ws of this.ctx.getWebSockets()) {
			ws.close(4001, "Access changed");
		}
	}

	/** Deletes everything this project has recorded. */
	async destroy(): Promise<void> {
		this.closeAll();
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}

	private renewServer(session: string, origin: string, exp: string) {
		this.sql.exec(
			"INSERT OR REPLACE INTO leases VALUES(?,?,?,?)",
			session,
			origin,
			exp,
			Date.now() + 5000,
		);
	}
	/** A server receives only the live plan for this project, origin and assigned browser. */
	assignment(session: string, origin: string, exp: string, label: string) {
		const now = Date.now();
		const [e] = this.experiments("id=? AND status='running' AND ends_at>?", exp, now);
		if (!e) {
			return [];
		}
		const granted =
			this.sql
				.exec(
					"SELECT 1 FROM leases WHERE session=? AND origin=? AND exp=? AND until>?",
					session,
					origin,
					exp,
					now,
				)
				.toArray().length > 0;
		if (!granted) {
			if (
				e.sessionIds.includes(session) ||
				!label ||
				label !== e.label ||
				!e.context ||
				!label.startsWith("ci-") ||
				label.length < 32
			) {
				return [];
			}
			this.join({
				sessionId: session,
				route: "",
				code: "",
				label,
				browser: "Server",
				connectedAt: now,
			});
			this.renewServer(session, origin, exp);
		}
		return e.failures.flatMap((f) => {
			const { since, until } = windowOf(f, e.startedAt, e.endsAt);
			return since <= now && until > now
				? [{ ...f, experimentId: e.id, remainingMs: until - now }]
				: [];
		});
	}
	clearPictures() {
		this.sql.exec("DELETE FROM snapshots;DELETE FROM baselines;DELETE FROM baseline_runs;");
	}
	private withinDailyLimit(count: number, max: number | null): boolean {
		const day = Math.floor(Date.now() / DAY);
		const [row] = this.sql
			.exec<{ events: number; dropped: number }>("SELECT * FROM usage WHERE day = ?", day)
			.toArray();
		const allowed = max === null || (row?.events ?? 0) + count <= max;
		if (allowed) {
			this.sql.exec(
				`INSERT INTO usage VALUES (?, ?, 0)
				ON CONFLICT (day) DO UPDATE SET events = events + excluded.events`,
				day,
				count,
			);
		} else {
			this.countDropped(day, count, row?.dropped ?? 0);
			this.sql.exec("UPDATE experiments SET dropped=dropped+? WHERE status!='done'", count);
		}
		return allowed;
	}

	/**
	 * Whatever isn't saved is lost when the server goes to sleep. Saving also when
	 * the number doubles keeps more than half of it, with few extra writes.
	 */
	private countDropped(day: number, count: number, saved: number): void {
		const now = Date.now();
		if (this.dropped.day !== day) {
			this.dropped = { day, count: 0, savedAt: 0 };
		}
		this.dropped.count += count;
		if (this.dropped.count < saved && now - this.dropped.savedAt < DROPPED_INTERVAL) {
			return;
		}
		this.sql.exec(
			`INSERT INTO usage VALUES (?, 0, ?)
			ON CONFLICT (day) DO UPDATE SET dropped = dropped + excluded.dropped`,
			day,
			this.dropped.count,
		);
		this.dropped = { day, count: 0, savedAt: now };
	}

	private droppedToday(): number {
		const day = Math.floor(Date.now() / DAY);
		const [row] = this.sql
			.exec<{ dropped: number }>("SELECT dropped FROM usage WHERE day = ?", day)
			.toArray();
		return (row?.dropped ?? 0) + (this.dropped.day === day ? this.dropped.count : 0);
	}

	// --- Settings -----------------------------------------------------------

	settings(): ProjectSettings {
		const saved = Object.fromEntries(
			this.sql
				.exec<{ key: string; value: string }>("SELECT key, value FROM settings")
				.toArray()
				.map(({ key, value }) => [key, JSON.parse(value) as unknown]),
		) as Partial<ProjectSettings>;
		return {
			checks: [],
			traffic: null,
			owners: {},
			journeys: [],
			groups: [],
			repository: "",
			...saved,
		};
	}

	updateSettings(changes: Partial<ProjectSettings>): ProjectSettings {
		for (const [key, value] of Object.entries(changes)) {
			this.sql.exec("INSERT OR REPLACE INTO settings VALUES (?, ?)", key, JSON.stringify(value));
		}
		if (changes.checks) {
			for (const { ws, session } of this.sdkSockets()) {
				this.sendTo(ws, {
					type: "checks",
					checks: changes.checks.filter((c) => c.route === session.route),
				});
			}
		}
		return this.settings();
	}

	private weights(): Map<string, number> | null {
		const { traffic } = this.settings();
		return traffic && new Map(Object.entries(traffic));
	}

	// --- History ------------------------------------------------------------

	private assigned(session: string, id: string) {
		return (
			this.sql
				.exec(
					"SELECT 1 FROM experiments, json_each(session_ids) AS s WHERE experiments.id=? AND status!='done' AND s.value=? LIMIT 1",
					id,
					session,
				)
				.toArray().length > 0
		);
	}
	private saveEvents(session: string, events: Array<TelemetryEvent>): void {
		const assigned = new Set(events.flatMap((e) => (e.exp === null ? [] : [e.exp])));
		for (const id of assigned) {
			if (!this.assigned(session, id)) {
				assigned.delete(id);
			}
		}
		const checks = events.some((e) => e.k === "check") ? this.settings().checks : [];
		for (const e of events) {
			if (e.exp !== null && !assigned.has(e.exp)) {
				continue;
			}
			switch (e.k) {
				case "visit":
					this.sql.exec(
						"INSERT OR IGNORE INTO visits (id, session, route, prev, t, exp) VALUES (?, ?, ?, ?, ?, ?)",
						e.visit,
						session,
						e.route,
						e.prev,
						e.t,
						e.exp,
					);
					break;
				case "settle":
					this.sql.exec(
						"UPDATE visits SET settle_ms = ? WHERE id = ? AND session = ?",
						e.ms,
						e.visit,
						session,
					);
					break;
				case "request":
					this.sql.exec(
						"INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
						e.t,
						e.visit,
						e.route,
						e.method,
						e.origin,
						e.path,
						e.status,
						e.ms,
						e.trigger,
						e.faulted ? 1 : 0,
						e.exp,
						e.stage ?? 0,
					);
					break;
				case "error":
					this.sql.exec(
						"INSERT INTO errors VALUES (?, ?, ?, ?, ?)",
						e.t,
						e.route,
						e.name,
						e.message,
						e.exp,
					);
					break;
				case "check": {
					const check = checks.find((c) => c.id === e.check);
					// One session where a check fails is enough to count.
					if (check && check.route === e.route && e.exp !== null) {
						this.sql.exec(
							`INSERT INTO checks VALUES (?, ?, ?, ?, ?, ?, ?)
							ON CONFLICT DO UPDATE SET ok = MIN(ok, excluded.ok),invalid=MAX(invalid,excluded.invalid)`,
							e.exp,
							e.route,
							check.id,
							e.phase,
							CHECK_LABEL[check.kind](check.value),
							e.ok ? 1 : 0,
							e.invalid ? 1 : 0,
						);
					}
					break;
				}
				case "silent":
					if (e.exp !== null) {
						this.sql.exec("INSERT OR IGNORE INTO silent VALUES (?, ?)", e.exp, e.route);
					}
					break;
				case "vital":
					this.sql.exec(
						"INSERT INTO vitals VALUES (?, ?, ?, ?, ?)",
						e.t,
						e.route,
						e.name,
						e.value,
						e.exp,
					);
					break;
			}
		}
	}

	private saveSnapshot(
		exp: string,
		route: string,
		phase: string,
		s: PageSnapshot,
		run: string,
	): void {
		if (phase === "baseline") {
			this.sql.exec(
				"INSERT OR REPLACE INTO baselines VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				run,
				route,
				s.html,
				s.text,
				s.nodes,
				s.width,
				s.height,
				Date.now(),
			);
			this.sql.exec(
				"DELETE FROM baselines WHERE run=? AND route NOT IN (SELECT route FROM baselines WHERE run=? ORDER BY t DESC LIMIT ?)",
				run,
				run,
				MAX_BASELINES,
			);
			return;
		}
		// Pictures are accepted only for an experiment that really exists.
		const [experiment] = this.experiments("id = ? AND status != 'done'", exp);
		if (!experiment) {
			return;
		}
		// Later stages can be milder. The page at its worst is what counts.
		if (phase === "during" && experiment.failures.some((f) => f.from !== undefined)) {
			const worst = this.snapshot(exp, route, phase);
			if (worst && worst.text <= s.text) {
				return;
			}
		}
		const saved = this.sql
			.exec<{ n: number }>(
				"SELECT COUNT(*) AS n FROM snapshots WHERE exp = ? AND NOT (route = ? AND phase = ?)",
				exp,
				route,
				phase,
			)
			.one().n;
		if (saved >= PICTURES_PER_EXPERIMENT) {
			return;
		}
		this.sql.exec(
			"INSERT OR REPLACE INTO snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			exp,
			route,
			phase,
			s.html,
			s.text,
			s.nodes,
			s.width,
			s.height,
		);
	}

	private routeVisits(): Map<string, number> {
		return new Map(
			this.sql
				.exec<{ route: string; n: number }>(
					"SELECT route, COUNT(*) AS n FROM visits WHERE exp IS NULL GROUP BY route",
				)
				.toArray()
				.map((row) => [row.route, row.n]),
		);
	}

	private journeys(): Array<Journey> {
		const paths: Array<Array<string>> = [];
		/** The path being built for each session, from its last page to its first. */
		const open = new Map<string, { path: Array<string>; t: number }>();
		for (const { session, route, t } of this.sql.exec<{
			session: string;
			route: string;
			t: number;
		}>("SELECT session, route, t FROM visits WHERE exp IS NULL ORDER BY t DESC LIMIT 20000")) {
			const current = open.get(session);
			// A long break separates two journeys.
			if (current && current.t - t <= 30 * 60_000) {
				current.path.unshift(route);
				current.t = t;
			} else {
				const path = [route];
				paths.push(path);
				open.set(session, { path, t });
			}
		}
		return findJourneys(paths);
	}

	/** The outcome of each route when the same endpoints failed in the same way. */
	private knownOutcomes(failures: Array<Failure>): Map<string, Severity> {
		const known = new Map<string, Severity>();
		const wanted = failuresKey(failures);
		for (const e of this.experiments("status = 'done' ORDER BY started_at")) {
			if (failuresKey(e.failures) !== wanted) {
				continue;
			}
			for (const { route, severity, faultedRequests } of e.result?.routes ?? []) {
				if (faultedRequests > 0) {
					known.set(route, severity);
				}
			}
		}
		return known;
	}

	predict(failures: Array<Failure>): Prediction {
		const targets = targetsOf(failures);
		const visitsByRoute = new Map<string, Set<string>>();
		for (const row of this.sql.exec<{
			route: string;
			visit: string;
			method: string;
			origin: string;
			path: string;
		}>("SELECT DISTINCT route, visit, method, origin, path FROM requests WHERE exp IS NULL")) {
			if (!targets.some((target) => matchesTarget(target, row))) {
				continue;
			}
			const visits = visitsByRoute.get(row.route) ?? new Set();
			visits.add(row.visit);
			visitsByRoute.set(row.route, visits);
		}
		return predict({
			visits: this.routeVisits(),
			exposed: new Map([...visitsByRoute].map(([route, visits]) => [route, visits.size])),
			known: this.knownOutcomes(failures),
			weights: this.weights(),
			journeys: this.watchedJourneys(),
		});
	}

	/** Critical journeys first, then the common ones that aren't among them. */
	private watchedJourneys(): Array<Journey> {
		const critical = this.settings().journeys.map(({ name, steps }) => ({
			name,
			steps,
			sessions: 0,
		}));
		const known = new Set(critical.map((j) => j.steps.join("\n")));
		return [...critical, ...this.journeys().filter((j) => !known.has(j.steps.join("\n")))];
	}

	/** The combined risk of services that would fail together. */
	private groupStats(
		visits: Map<string, number>,
		share: (route: string) => number,
		finished: Array<Experiment>,
	): Array<GroupStats> {
		const { groups } = this.settings();
		if (groups.length === 0) {
			return [];
		}
		const exposed = groups.map(() => new Map<string, Set<string>>());
		for (const { route, visit, origin } of this.sql.exec<{
			route: string;
			visit: string;
			origin: string;
		}>("SELECT DISTINCT route, visit, origin FROM requests WHERE exp IS NULL")) {
			for (const [i, group] of groups.entries()) {
				if (group.origins.includes(origin)) {
					const routes = exposed[i];
					routes.set(route, (routes.get(route) ?? new Set()).add(visit));
				}
			}
		}
		return groups.map((group, i) => {
			let score = 0;
			for (const [route, calling] of exposed[i]) {
				const total = visits.get(route) ?? 0;
				score += total === 0 ? 0 : share(route) * Math.min(1, calling.size / total);
			}
			const test = finished.findLast((e) => {
				const origins = new Set(targetsOf(e.failures).map((t) => t.origin));
				return (
					e.result !== null &&
					e.result.coverage >= MIN_COVERAGE &&
					e.result.routes.length > 0 &&
					origins.size === group.origins.length &&
					group.origins.every((origin) => origins.has(origin))
				);
			});
			return {
				...group,
				score: Math.round(score * 100),
				lastTest: test?.result
					? { id: test.id, at: test.startedAt, score: test.result.score }
					: null,
			};
		});
	}

	overview(): Overview {
		const visits = this.routeVisits();
		const total = [...visits.values()].reduce((sum, n) => sum + n, 0);
		const settings = this.settings();
		const share = trafficShare(visits, this.weights());
		const group = (query: string) => {
			const groups = new Map<string, Array<number>>();
			for (const { route, value } of this.sql.exec<{ route: string; value: number }>(query)) {
				groups.set(route, [...(groups.get(route) ?? []), value]);
			}
			return groups;
		};
		const settle = group(
			"SELECT route, settle_ms AS value FROM visits WHERE exp IS NULL AND settle_ms IS NOT NULL ORDER BY t DESC LIMIT 5000",
		);
		const vitals = (name: "LCP" | "CLS") =>
			group(
				`SELECT route, value FROM vitals WHERE exp IS NULL AND name = '${name}' ORDER BY t DESC LIMIT 5000`,
			);
		const lcp = vitals("LCP");
		const cls = vitals("CLS");

		const endpoints = new Map<string, EndpointStats>();
		for (const row of this.sql.exec<{
			method: string;
			origin: string;
			path: string;
			route: string;
			calls: number;
			failed: number;
			exposed: number;
		}>(`
			SELECT method, origin, path, route, COUNT(*) AS calls,
				SUM(status = 0 OR status >= 500) AS failed, COUNT(DISTINCT visit) AS exposed
			FROM requests WHERE exp IS NULL GROUP BY method, origin, path, route
		`)) {
			const target: Target = { method: row.method, origin: row.origin, path: row.path };
			const stats = endpoints.get(targetKey(target)) ?? {
				...target,
				calls: 0,
				errorRate: 0,
				p75: 0,
				routes: [],
				score: 0,
				lastTest: null,
				tests: [],
			};
			const routeVisits = visits.get(row.route) ?? 0;
			const exposure = routeVisits === 0 ? 0 : Math.min(1, row.exposed / routeVisits);
			stats.routes.push({ route: row.route, exposure });
			stats.calls += row.calls;
			// Holds a count until every route has been added.
			stats.errorRate += row.failed;
			stats.score += share(row.route) * exposure * 100;
			endpoints.set(targetKey(target), stats);
		}
		const durations = new Map<string, Array<number>>();
		for (const row of this.sql.exec<{ method: string; origin: string; path: string; ms: number }>(
			"SELECT method, origin, path, ms FROM requests WHERE exp IS NULL ORDER BY rowid DESC LIMIT 20000",
		)) {
			const key = targetKey(row);
			const values = durations.get(key);
			if (values) {
				values.push(row.ms);
			} else {
				durations.set(key, [row.ms]);
			}
		}
		const tested = new Map<string, ServiceStats["history"]>();
		const finished = this.experiments("status = 'done' ORDER BY started_at");
		for (const e of finished) {
			// An outage that few people ran into says little about resilience.
			if (!e.result || e.result.coverage < MIN_COVERAGE || e.result.routes.length === 0) {
				continue;
			}
			const targets = targetsOf(e.failures);
			const origins = new Set(targets.map((t) => t.origin));
			for (const origin of origins.size === 1 ? origins : []) {
				const list = tested.get(origin) ?? [];
				list.push({ id: e.id, name: e.name, at: e.startedAt, score: e.result.score });
				tested.set(origin, list);
			}
			const [failure] = e.failures;
			const [target] = targets;
			const stats =
				targets.length === 1 && e.failures.length === 1 && target
					? endpoints.get(targetKey(target))
					: undefined;
			if (stats && failure) {
				const { fault } = failure;
				stats.lastTest = { fault, score: e.result.score, at: e.startedAt };
				stats.tests = [
					...stats.tests.filter((t) => faultKey(t.fault) !== faultKey(fault)),
					stats.lastTest,
				];
			}
		}
		for (const [key, stats] of endpoints) {
			stats.errorRate /= stats.calls;
			stats.score = Math.round(stats.score);
			stats.p75 = percentile(durations.get(key) ?? [], 0.75) ?? 0;
			stats.routes.sort((a, b) => b.exposure - a.exposure);
		}
		const list = [...endpoints.values()].sort((a, b) => b.score - a.score || b.calls - a.calls);
		const findings = collectFindings(list, finished);
		const origins = new Set([...list.map((e) => e.origin), ...tested.keys()]);
		const seen = [...visits.keys()].reduce((sum, route) => sum + share(route), 0);
		return {
			settings,
			unseenTraffic: settings.traffic ? Math.max(0, 1 - seen) : 0,
			suggestions: suggest(list, Date.now()),
			services: [...origins].map((origin) => ({
				origin,
				owner: settings.owners[origin] ?? "",
				atRisk: Math.max(0, ...list.filter((e) => e.origin === origin).map((e) => e.score)),
				history: (tested.get(origin) ?? []).slice(-50),
			})),
			resilience: resilienceMap(list, findings, settings.journeys),
			journeyRisks: journeyRisks(settings.journeys, list, findings, new Set(visits.keys())),
			groups: this.groupStats(visits, share, finished),
			visits: total,
			since: this.sql
				.exec<{ t: number | null }>("SELECT MIN(t) AS t FROM visits WHERE exp IS NULL")
				.one().t,
			routes: [...visits]
				.map(([route, n]) => ({
					route,
					visits: n,
					traffic: share(route),
					settleP75: percentile(settle.get(route) ?? [], 0.75),
					lcpP75: percentile(lcp.get(route) ?? [], 0.75),
					cls: percentile(cls.get(route) ?? [], 0.75),
				}))
				.sort((a, b) => b.visits - a.visits),
			endpoints: list,
			transitions: this.sql
				.exec<{ from: string; to: string; count: number }>(`
					SELECT prev AS "from", route AS "to", COUNT(*) AS count FROM visits
					WHERE exp IS NULL AND prev IS NOT NULL GROUP BY prev, route ORDER BY count DESC LIMIT 100
				`)
				.toArray(),
			journeys: this.journeys(),
			dropped: this.droppedToday(),
			storageBytes: this.ctx.storage.sql.databaseSize,
			serverAt: this.diagnostic("server"),
			cleanupAt: this.diagnostic("cleanup"),
		};
	}

	// --- Experiments --------------------------------------------------------

	private experiments(where: string, ...params: Array<SqlStorageValue>): Array<Experiment> {
		return this.sql
			.exec<ExperimentRow>(`SELECT * FROM experiments WHERE ${where}`, ...params)
			.toArray()
			.map(toExperiment);
	}

	/** Unfinished experiments, with results so far. */
	private running(): Array<Experiment> {
		return this.experiments("status != 'done' ORDER BY started_at").map((e) => ({
			...e,
			result: this.evaluate(e),
		}));
	}

	/** The latest experiments, optionally only a scenario's or a branch's. */
	listExperiments(scenario: string | null = null, branch: string | null = null, offset = 0) {
		return this.experiments(
			`(?1 IS NULL OR context ->> 'scenario' = ?1) AND (?2 IS NULL OR context ->> 'branch' = ?2)
			ORDER BY started_at DESC,id DESC LIMIT 100 OFFSET ?3`,
			scenario,
			branch,
			offset,
		).map((e) => this.withResult(e));
	}

	experiment(id: string): Experiment | null {
		const [found] = this.experiments("id = ?", id);
		return found ? this.withResult(found) : null;
	}

	private withResult(e: Experiment): Experiment {
		return e.status === "done" ? e : { ...e, result: this.evaluate(e) };
	}

	snapshot(experimentId: string, route: string, phase: string): PageSnapshot | null {
		const [row] = this.sql
			.exec<Row & PageSnapshot>(
				"SELECT html, text, nodes, width, height FROM snapshots WHERE exp = ? AND route = ? AND phase = ?",
				experimentId,
				route,
				phase,
			)
			.toArray();
		return row ?? null;
	}

	private evaluate(e: Experiment): ExperimentResult {
		const observations = new Map<
			string,
			Observation & { hasBefore: boolean; hasDuring: boolean }
		>();
		const at = (route: string) => {
			let o = observations.get(route);
			if (!o) {
				o = {
					visited: false,
					faultedRequests: 0,
					retries: 0,
					errors: [],
					textBefore: null,
					textDuring: null,
					settleMs: null,
					baselineSettleMs: null,
					textAfter: null,
					silent: false,
					checks: [],
					hasBefore: false,
					hasDuring: false,
				};
				observations.set(route, o);
			}
			return o;
		};
		const settled = new Map<string, Array<number>>();
		for (const { route, settle_ms } of this.sql.exec<{ route: string; settle_ms: number | null }>(
			"SELECT route, settle_ms FROM visits WHERE exp = ?",
			e.id,
		)) {
			at(route).visited = true;
			if (settle_ms !== null) {
				settled.set(route, [...(settled.get(route) ?? []), settle_ms]);
			}
		}
		for (const { route, n, method, origin, path, stage } of this.sql.exec<{
			route: string;
			n: number;
			method: string;
			origin: string;
			path: string;
			stage: number;
		}>(
			"SELECT route,method,origin,path,stage,COUNT(*) AS n FROM requests WHERE exp = ? AND faulted = 1 GROUP BY visit,route,method,origin,path,stage",
			e.id,
		)) {
			const o = at(route);
			o.visited = true;
			const hit = { method, origin, path, stage, count: n };
			if (
				!e.failures.some(
					(f) => (f.from ?? 0) === stage && f.targets.some((t) => matchesTarget(t, hit)),
				)
			) {
				continue;
			}
			const hits = (o.hits ??= []);
			const existing = hits.find((h) => h.stage === stage && targetKey(h) === targetKey(hit));
			if (existing) {
				existing.count += n;
			} else {
				hits.push(hit);
			}
			o.faultedRequests += n;
			o.retries = Math.max(o.retries, n - 1);
		}
		for (const { route, error } of this.sql.exec<{ route: string; error: string }>(
			`SELECT DISTINCT route, name || ': ' || message AS error FROM errors AS e WHERE exp = ?
			AND NOT EXISTS (
				SELECT 1 FROM errors AS b
				WHERE b.exp IS NULL AND b.route = e.route AND b.name = e.name AND b.message = e.message
			)`,
			e.id,
		)) {
			at(route).errors.push(error);
		}
		for (const { route, phase, text } of this.sql.exec<{
			route: string;
			phase: string;
			text: number;
		}>("SELECT route, phase, text FROM snapshots WHERE exp = ? ORDER BY phase DESC", e.id)) {
			// A picture from before says nothing about pages that nobody opened.
			if (phase !== "during" && !observations.has(route)) {
				continue;
			}
			const o = at(route);
			if (phase === "before") {
				o.textBefore = text;
				o.hasBefore = true;
			} else if (phase === "after") {
				o.textAfter = text;
			} else {
				o.textDuring = text;
				o.hasDuring = true;
			}
		}
		const expected = this.settings().checks;
		const seen = new Map<string, Set<string>>();
		for (const { route, label, phase, ok, id, invalid } of this.sql.exec<{
			id: string;
			invalid: number;
			route: string;
			label: string;
			phase: string;
			ok: number;
		}>("SELECT route, label, phase, ok,id,invalid FROM checks WHERE exp = ?", e.id)) {
			if (phase === "during") {
				const reported = seen.get(route) ?? new Set<string>();
				reported.add(id);
				seen.set(route, reported);
			}
			if (invalid) {
				(at(route).invalidChecks ??= []).push(label);
				continue;
			}
			at(route).checks.push({ label, ok: ok === 1, phase: phase === "after" ? "after" : "during" });
		}
		for (const { route } of this.sql.exec<{ route: string }>(
			"SELECT route FROM silent WHERE exp = ?",
			e.id,
		)) {
			at(route).silent = true;
		}
		for (const [route, o] of observations) {
			if (o.faultedRequests) {
				o.missingChecks = expected
					.filter((c) => c.route === route && !seen.get(route)?.has(c.id))
					.map((c) => CHECK_LABEL[c.kind](c.value));
			}
			o.settleMs = percentile(settled.get(route) ?? [], 0.5);
			o.baselineSettleMs = percentile(
				this.sql
					.exec<{ ms: number }>(
						"SELECT settle_ms AS ms FROM visits WHERE exp IS NULL AND route = ? AND settle_ms IS NOT NULL ORDER BY t DESC LIMIT 500",
						route,
					)
					.toArray()
					.map((row) => row.ms),
				0.5,
			);
		}
		const result = verify(e.prediction, observations);
		const meta = this.sql
			.exec<{ baseline_at: number | null; dropped: number }>(
				"SELECT baseline_at,dropped FROM experiments WHERE id=?",
				e.id,
			)
			.one();
		const missedStages = [...new Set(e.failures.map((f) => f.from ?? 0))].filter(
			(s) => !result.routes.some((r) => r.hits?.some((h) => h.stage === s)),
		);
		return { ...result, baselineAt: meta.baseline_at, dropped: meta.dropped, missedStages };
	}

	async start(input: StartExperiment): Promise<Experiment | { error: string }> {
		const connected = this.sdkSockets().filter(({ session }) =>
			input.sessionIds.includes(session.sessionId),
		);
		if (connected.length === 0 && !input.label) {
			return { error: "None of the chosen sessions are connected any more." };
		}
		const busy = this.experiments("status = 'running'").some(
			(e) =>
				(e.label !== null && e.label === input.label) ||
				e.sessionIds.some((id) => input.sessionIds.includes(id)),
		);
		// Overlapping outages would make it unclear which one caused a result.
		if (busy) {
			return { error: "A chosen session already has an outage running. Stop it first." };
		}
		const now = Date.now();
		const id = crypto.randomUUID();
		this.sql.exec(
			`INSERT INTO experiments (id, name, targets, fault, session_ids, status, started_at, ends_at,
			prediction, failures, label, context) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)`,
			id,
			input.name,
			// Older versions read these two columns.
			JSON.stringify(input.failures.flatMap((f) => f.targets)),
			JSON.stringify(input.failures[0]?.fault),
			JSON.stringify(input.sessionIds),
			now,
			now + input.durationSec * 1000,
			JSON.stringify(this.predict(input.failures)),
			JSON.stringify(input.failures),
			input.label,
			input.context && JSON.stringify(input.context),
		);
		if (input.label && input.baselineId) {
			// New tabs have no picture from before, so automated tests use the last baseline.
			this.sql.exec(
				`INSERT INTO snapshots
				SELECT ?, route, 'before', html, text, nodes, width, height FROM baselines WHERE run=?`,
				id,
				input.baselineId,
			);
			this.sql.exec(
				"UPDATE experiments SET baseline_at=(SELECT MAX(t) FROM baselines WHERE run=?) WHERE id=?",
				input.baselineId,
				id,
			);
		}
		await this.scheduleAlarm();
		for (const { ws, session } of connected) {
			this.sendFaults(ws, session.sessionId, input.reload);
		}
		this.broadcastExperiments();
		return this.experiments("id = ?", id)[0];
	}

	/** Stops one experiment, or all of them when `id` is null. */
	async stop(id: string | null): Promise<void> {
		const running = this.experiments("status = 'running'");
		this.end(running.filter((e) => id === null || e.id === id));
		await this.scheduleAlarm();
	}

	private end(ending: Array<Experiment>): void {
		if (ending.length === 0) {
			return;
		}
		for (const e of ending) {
			this.sql.exec(
				"UPDATE experiments SET status = 'settling', ended_at = ? WHERE id = ?",
				Date.now(),
				e.id,
			);
		}
		const affected = new Set(ending.flatMap((e) => e.sessionIds));
		for (const { ws, session } of this.sdkSockets()) {
			if (affected.has(session.sessionId)) {
				this.sendFaults(ws, session.sessionId, false);
			}
		}
		this.broadcastExperiments();
	}

	identify(sessionId: string): void {
		for (const { ws, session } of this.sdkSockets()) {
			if (session.sessionId === sessionId) {
				this.sendTo(ws, { type: "identify", code: session.code });
			}
		}
	}

	// --- Scheduled work -----------------------------------------------------

	/** When the result of an experiment that has ended becomes final. */
	private finalAt(e: Experiment): number {
		const watched = this.sdkSockets().some(({ session }) =>
			e.sessionIds.includes(session.sessionId),
		);
		return (e.endedAt ?? 0) + (watched ? SETTLING : DRAINING);
	}

	private async scheduleAlarm(): Promise<void> {
		const times = this.experiments("status != 'done'").map((e) =>
			e.status === "running" ? e.endsAt : this.finalAt(e),
		);
		for (const ws of this.ctx.getWebSockets("cockpit")) {
			const a = ws.deserializeAttachment() as Attachment;
			if (a.role !== "cockpit" || !(a.expires > Date.now())) {
				ws.close(4001, "Renew access");
			} else {
				times.push(a.expires);
			}
		}
		await this.ctx.storage.setAlarm(Math.min(Date.now() + DAY, ...times));
	}

	override async alarm(): Promise<void> {
		const now = Date.now();
		this.end(this.experiments("status = 'running' AND ends_at <= ?", now));
		const finished = this.experiments("status = 'settling'").filter((e) => this.finalAt(e) <= now);
		for (const e of finished) {
			this.sql.exec(
				"UPDATE experiments SET status = 'done', result = ? WHERE id = ?",
				JSON.stringify(this.evaluate(e)),
				e.id,
			);
		}
		if (finished.length > 0) {
			this.broadcastExperiments();
		}
		for (const table of ["visits", "requests", "errors", "vitals"]) {
			this.sql.exec(`DELETE FROM ${table} WHERE t < ?`, now - KEEP);
		}
		this.sql.exec(
			"DELETE FROM snapshots WHERE exp IN (SELECT id FROM experiments WHERE started_at < ?)",
			now - KEEP,
		);
		this.sql.exec("DELETE FROM baselines WHERE t < ?", now - KEEP);
		this.sql.exec("DELETE FROM baseline_runs WHERE until < ?", now);
		this.sql.exec("DELETE FROM leases WHERE until<?", now);
		this.sql.exec("INSERT OR REPLACE INTO diagnostics VALUES ('cleanup',?)", now);
		const keepResults = Math.max(1, Number(this.env.RESULT_DAYS) || 30) * DAY;
		this.sql.exec(
			"DELETE FROM experiments WHERE status = 'done' AND started_at < ?",
			now - keepResults,
		);
		for (const table of ["checks", "silent", "snapshots"]) {
			this.sql.exec(`DELETE FROM ${table} WHERE exp NOT IN (SELECT id FROM experiments)`);
		}
		this.sql.exec("DELETE FROM usage WHERE day < ?", Math.floor((now - KEEP) / DAY));
		await this.scheduleAlarm();
	}
}
