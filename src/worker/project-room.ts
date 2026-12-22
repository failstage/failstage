import { DurableObject } from "cloudflare:workers";
import { findJourneys, percentile, predict, verify } from "../shared/analysis.ts";
import type { Observation } from "../shared/analysis.ts";
import { matchesTarget, targetKey } from "../shared/paths.ts";
import type {
	ActiveFault,
	CockpitMessage,
	EndpointStats,
	Experiment,
	ExperimentResult,
	Journey,
	LiveSession,
	Overview,
	PageSnapshot,
	Prediction,
	SdkCommand,
	SdkMessage,
	Severity,
	StartExperiment,
	Target,
	TelemetryEvent,
} from "../shared/protocol.ts";
import { parseSdkMessage } from "./validate.ts";

const DAY = 86_400_000;
const KEEP = 30 * DAY;
/** Time for the last events to arrive after an outage ends. */
const SETTLING = 4000;
const MAX_SOCKETS = 1000;

/** Survives hibernation, unlike fields of the class. */
type Attachment =
	| { role: "cockpit" }
	| { role: "sdk"; session: LiveSession | null; maxEvents: number | null };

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
}

function toExperiment(row: ExperimentRow): Experiment {
	return {
		id: row.id,
		name: row.name,
		targets: JSON.parse(row.targets) as Array<Target>,
		fault: JSON.parse(row.fault) as Experiment["fault"],
		sessionIds: JSON.parse(row.session_ids) as Array<string>,
		status: row.status as Experiment["status"],
		startedAt: row.started_at,
		endsAt: row.ends_at,
		endedAt: row.ended_at,
		prediction: JSON.parse(row.prediction) as Prediction,
		result: row.result === null ? null : (JSON.parse(row.result) as ExperimentResult),
	};
}

/** Live connections, history and experiments of one project. */
export class ProjectRoom extends DurableObject<Env> {
	private readonly sql: SqlStorage;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS visits (
				id TEXT PRIMARY KEY, session TEXT NOT NULL, route TEXT NOT NULL, prev TEXT,
				t INTEGER NOT NULL, settle_ms INTEGER, exp TEXT
			) WITHOUT ROWID;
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
		`);
	}

	// --- Connections --------------------------------------------------------

	override fetch(request: Request): Response {
		const { searchParams } = new URL(request.url);
		const role = searchParams.get("role");
		if (role === "sdk" && this.ctx.getWebSockets("sdk").length >= MAX_SOCKETS) {
			return new Response("Too many sessions", { status: 429 });
		}
		const { 0: client, 1: server } = new WebSocketPair();
		if (role === "cockpit") {
			this.ctx.acceptWebSocket(server, ["cockpit"]);
			server.serializeAttachment({ role } satisfies Attachment);
			this.sendTo(server, { type: "sessions", sessions: this.sessions() });
			this.sendTo(server, { type: "experiments", running: this.running() });
		} else {
			this.ctx.acceptWebSocket(server, ["sdk"]);
			const limit = searchParams.get("events");
			const maxEvents = limit === null ? null : Number(limit);
			server.serializeAttachment({ role: "sdk", session: null, maxEvents } satisfies Attachment);
		}
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
		const attachment = ws.deserializeAttachment() as Attachment;
		// The cockpit only listens. It acts through the authenticated API.
		if (attachment.role !== "sdk" || typeof raw !== "string") {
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
				label: message.label,
				connectedAt: Date.now(),
			};
			ws.serializeAttachment({ ...attachment, session } satisfies Attachment);
			this.sendFaults(ws, session.sessionId, false);
			this.broadcast({ type: "sessions", sessions: this.sessions() });
			return;
		}
		const { session } = attachment;
		if (!session) {
			return;
		}
		if (message.type === "snapshot") {
			this.saveSnapshot(message.experimentId, message.route, message.phase, message.snapshot);
			this.broadcast({ type: "experiments", running: this.running() });
			return;
		}
		if (!this.withinDailyLimit(message.events.length, attachment.maxEvents)) {
			return;
		}
		this.saveEvents(session.sessionId, message.events);
		if (message.route !== session.route) {
			const moved = { ...session, route: message.route };
			ws.serializeAttachment({ ...attachment, session: moved } satisfies Attachment);
			this.broadcast({ type: "sessions", sessions: this.sessions() });
		}
		this.broadcast({ type: "feed", code: session.code, events: message.events });
		if (message.events.some((event) => event.exp !== null)) {
			this.broadcast({ type: "experiments", running: this.running() });
		}
		if ((await this.ctx.storage.getAlarm()) === null) {
			await this.scheduleAlarm();
		}
	}

	override webSocketClose(ws: WebSocket): void {
		ws.close();
		this.broadcast({ type: "sessions", sessions: this.sessions(ws) });
	}

	override webSocketError(ws: WebSocket): void {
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

	private broadcast(message: CockpitMessage): void {
		for (const ws of this.ctx.getWebSockets("cockpit")) {
			this.sendTo(ws, message);
		}
	}

	/** Sends a session its complete list of faults, which is often empty. */
	private sendFaults(ws: WebSocket, sessionId: string, reload: boolean): void {
		const now = Date.now();
		const active: Array<ActiveFault> = this.experiments("status = 'running' AND ends_at > ?", now)
			.filter((e) => e.sessionIds.includes(sessionId))
			.map((e) => ({
				experimentId: e.id,
				targets: e.targets,
				fault: e.fault,
				remainingMs: e.endsAt - now,
			}));
		this.sendTo(ws, { type: "faults", active, reload });
	}

	/** Distinct browser sessions connected now. */
	online(): number {
		return this.sessions().length;
	}

	/** Disconnects cockpits, whose access is checked again as they reconnect. */
	closeCockpits(): void {
		for (const ws of this.ctx.getWebSockets("cockpit")) {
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

	private withinDailyLimit(count: number, max: number | null): boolean {
		const day = Math.floor(Date.now() / DAY);
		const [row] = this.sql
			.exec<{ events: number }>("SELECT events FROM usage WHERE day = ?", day)
			.toArray();
		const allowed = max === null || (row?.events ?? 0) + count <= max;
		this.sql.exec(
			`INSERT INTO usage VALUES (?, ?, ?) ON CONFLICT (day) DO UPDATE SET
			events = events + excluded.events, dropped = dropped + excluded.dropped`,
			day,
			allowed ? count : 0,
			allowed ? 0 : count,
		);
		return allowed;
	}

	// --- History ------------------------------------------------------------

	private saveEvents(session: string, events: Array<TelemetryEvent>): void {
		for (const e of events) {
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
						"INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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

	private saveSnapshot(exp: string, route: string, phase: string, s: PageSnapshot): void {
		// Pictures are accepted only for an experiment that really exists.
		if (this.experiments("id = ? AND status != 'done'", exp).length === 0) {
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

	/** The outcome of each route in earlier experiments on the same endpoints. */
	private knownOutcomes(targets: Array<Target>): Map<string, Severity> {
		const known = new Map<string, Severity>();
		const wanted = targets.map(targetKey).sort().join();
		for (const e of this.experiments("status = 'done' ORDER BY started_at")) {
			if (e.targets.map(targetKey).sort().join() !== wanted) {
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

	predict(targets: Array<Target>): Prediction {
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
			known: this.knownOutcomes(targets),
			journeys: this.journeys(),
		});
	}

	overview(): Overview {
		const visits = this.routeVisits();
		const total = [...visits.values()].reduce((sum, n) => sum + n, 0);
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
			};
			const routeVisits = visits.get(row.route) ?? 0;
			const exposure = routeVisits === 0 ? 0 : Math.min(1, row.exposed / routeVisits);
			stats.routes.push({ route: row.route, exposure });
			stats.calls += row.calls;
			// Holds a count until every route has been added.
			stats.errorRate += row.failed;
			stats.score += total === 0 ? 0 : (routeVisits / total) * exposure * 100;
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
		for (const e of this.experiments("status = 'done' ORDER BY started_at")) {
			const [only, ...others] = e.targets;
			const stats = only && others.length === 0 ? endpoints.get(targetKey(only)) : undefined;
			// An outage that nobody ran into says nothing about resilience.
			if (stats && e.result && e.result.coverage > 0) {
				stats.lastTest = { score: e.result.score, at: e.startedAt };
			}
		}
		for (const [key, stats] of endpoints) {
			stats.errorRate /= stats.calls;
			stats.score = Math.round(stats.score);
			stats.p75 = percentile(durations.get(key) ?? [], 0.75) ?? 0;
			stats.routes.sort((a, b) => b.exposure - a.exposure);
		}
		return {
			visits: total,
			since: this.sql
				.exec<{ t: number | null }>("SELECT MIN(t) AS t FROM visits WHERE exp IS NULL")
				.one().t,
			routes: [...visits]
				.map(([route, n]) => ({
					route,
					visits: n,
					traffic: n / total,
					settleP75: percentile(settle.get(route) ?? [], 0.75),
					lcpP75: percentile(lcp.get(route) ?? [], 0.75),
					cls: percentile(cls.get(route) ?? [], 0.75),
				}))
				.sort((a, b) => b.visits - a.visits),
			endpoints: [...endpoints.values()].sort((a, b) => b.score - a.score || b.calls - a.calls),
			transitions: this.sql
				.exec<{ from: string; to: string; count: number }>(`
					SELECT prev AS "from", route AS "to", COUNT(*) AS count FROM visits
					WHERE exp IS NULL AND prev IS NOT NULL GROUP BY prev, route ORDER BY count DESC LIMIT 100
				`)
				.toArray(),
			journeys: this.journeys(),
			dropped:
				this.sql
					.exec<{ dropped: number }>(
						"SELECT dropped FROM usage WHERE day = ?",
						Math.floor(Date.now() / DAY),
					)
					.toArray()[0]?.dropped ?? 0,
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

	listExperiments(): Array<Experiment> {
		return this.experiments("1 ORDER BY started_at DESC LIMIT 100").map((e) =>
			e.status === "done" ? e : { ...e, result: this.evaluate(e) },
		);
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
		for (const { route, n } of this.sql.exec<{ route: string; n: number }>(
			"SELECT route, COUNT(*) AS n FROM requests WHERE exp = ? AND faulted = 1 GROUP BY visit, route, method, origin, path",
			e.id,
		)) {
			const o = at(route);
			o.visited = true;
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
		}>("SELECT route, phase, text FROM snapshots WHERE exp = ?", e.id)) {
			const o = at(route);
			if (phase === "before") {
				o.textBefore = text;
				o.hasBefore = true;
			} else {
				o.textDuring = text;
				o.hasDuring = true;
			}
		}
		for (const [route, o] of observations) {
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
		return verify(e.prediction, observations);
	}

	async start(input: StartExperiment): Promise<Experiment | { error: string }> {
		const connected = this.sdkSockets().filter(({ session }) =>
			input.sessionIds.includes(session.sessionId),
		);
		if (connected.length === 0) {
			return { error: "None of the chosen sessions are connected any more." };
		}
		const busy = this.experiments("status = 'running'").some((e) =>
			e.sessionIds.some((id) => input.sessionIds.includes(id)),
		);
		// Overlapping outages would make it unclear which one caused a result.
		if (busy) {
			return { error: "A chosen session already has an outage running. Stop it first." };
		}
		const now = Date.now();
		const id = crypto.randomUUID();
		this.sql.exec(
			"INSERT INTO experiments VALUES (?, ?, ?, ?, ?, 'running', ?, ?, NULL, ?, NULL)",
			id,
			input.name,
			JSON.stringify(input.targets),
			JSON.stringify(input.fault),
			JSON.stringify(input.sessionIds),
			now,
			now + input.durationSec * 1000,
			JSON.stringify(this.predict(input.targets)),
		);
		await this.scheduleAlarm();
		for (const { ws, session } of connected) {
			this.sendFaults(ws, session.sessionId, input.reload);
		}
		this.broadcast({ type: "experiments", running: this.running() });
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
		this.broadcast({ type: "experiments", running: this.running() });
	}

	identify(sessionId: string): void {
		for (const { ws, session } of this.sdkSockets()) {
			if (session.sessionId === sessionId) {
				this.sendTo(ws, { type: "identify", code: session.code });
			}
		}
	}

	// --- Scheduled work -----------------------------------------------------

	private async scheduleAlarm(): Promise<void> {
		const times = this.experiments("status != 'done'").map((e) =>
			e.status === "running" ? e.endsAt : (e.endedAt ?? 0) + SETTLING,
		);
		await this.ctx.storage.setAlarm(Math.min(Date.now() + DAY, ...times));
	}

	override async alarm(): Promise<void> {
		const now = Date.now();
		this.end(this.experiments("status = 'running' AND ends_at <= ?", now));
		const finished = this.experiments("status = 'settling' AND ended_at <= ?", now - SETTLING);
		for (const e of finished) {
			this.sql.exec(
				"UPDATE experiments SET status = 'done', result = ? WHERE id = ?",
				JSON.stringify(this.evaluate(e)),
				e.id,
			);
		}
		if (finished.length > 0) {
			this.broadcast({ type: "experiments", running: this.running() });
		}
		for (const table of ["visits", "requests", "errors", "vitals"]) {
			this.sql.exec(`DELETE FROM ${table} WHERE t < ?`, now - KEEP);
		}
		this.sql.exec(
			"DELETE FROM snapshots WHERE exp IN (SELECT id FROM experiments WHERE started_at < ?)",
			now - KEEP,
		);
		this.sql.exec("DELETE FROM experiments WHERE status = 'done' AND started_at < ?", now - KEEP);
		this.sql.exec("DELETE FROM usage WHERE day < ?", Math.floor((now - KEEP) / DAY));
		await this.scheduleAlarm();
	}
}
