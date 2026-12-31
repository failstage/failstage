// SPDX-License-Identifier: MIT
/** Types shared by the SDK (browser), the Worker, and the cockpit. */

export type FaultType =
	| "down"
	| "http"
	| "latency"
	| "hang"
	| "empty"
	| "malformed"
	| "partial"
	| "graphql";

export const FAULT_TYPES: ReadonlyArray<FaultType> = [
	"down",
	"http",
	"latency",
	"hang",
	"empty",
	"malformed",
	"partial",
	"graphql",
];

export interface Fault {
	type: FaultType;
	/** Used by `http`. */
	status: number;
	/** Used by `latency`. */
	latencyMs: number;
	/** Share of matching requests that fail, 0 to 1. */
	probability: number;
}

/** An endpoint, or everything on an origin when `path` is "*". */
export interface Target {
	method: string;
	origin: string;
	path: string;
}

/** Endpoints that fail in the same way. An outage can combine several. */
export interface Failure {
	targets: Array<Target>;
	fault: Fault;
	/** Seconds into the outage, for one that unfolds in stages. */
	from?: number;
	/** Without it, the failure lasts until the outage ends. */
	to?: number;
}

/** What the SDK needs in order to apply one failure of an experiment. */
export interface ActiveFault extends Failure {
	experimentId: string;
	/**
	 * Remaining time instead of a wall-clock end, so that a wrong clock on the
	 * user's machine can't extend an outage.
	 */
	remainingMs: number;
	/** Time until it begins. Zero or less if it already has. */
	startsInMs?: number;
}

export type CheckKind = "text" | "element" | "enabled" | "absent";

/** Something that must stay true on a page while a service is down. */
export interface Check {
	id: string;
	route: string;
	kind: CheckKind;
	/** Visible text for `text` and `absent`, otherwise a CSS selector. */
	value: string;
}

export type TelemetryEvent =
	/** Only whether a check held is sent, never what the page said. */
	| {
			k: "check";
			t: number;
			route: string;
			check: string;
			phase: "during" | "after";
			ok: boolean;
			invalid?: boolean;
			exp: string | null;
	  }
	/** Someone did something that failed, and nothing on the page changed. */
	| { k: "silent"; t: number; route: string; exp: string | null }
	| { k: "visit"; t: number; visit: string; route: string; prev: string | null; exp: string | null }
	| {
			k: "request";
			t: number;
			visit: string;
			route: string;
			method: string;
			origin: string;
			path: string;
			/** 0 means that no response arrived. */
			status: number;
			ms: number;
			trigger: "load" | "interaction";
			faulted: boolean;
			stage?: number;
			exp: string | null;
	  }
	| { k: "error"; t: number; route: string; name: string; message: string; exp: string | null }
	| { k: "settle"; t: number; visit: string; route: string; ms: number; exp: string | null }
	| {
			k: "vital";
			t: number;
			route: string;
			name: "LCP" | "CLS";
			value: number;
			exp: string | null;
	  };

export interface PageSnapshot {
	html: string;
	/** Count of visible text characters. */
	text: number;
	/** Count of visible elements. */
	nodes: number;
	width: number;
	height: number;
}

export type SnapshotPhase = "before" | "during" | "after" | "baseline";

export type SdkMessage =
	| { type: "heartbeat"; route: string }
	| {
			type: "hello";
			sessionId: string;
			route: string;
			browser: string;
			label: string;
			server?: boolean;
	  }
	| { type: "events"; route: string; events: Array<TelemetryEvent> }
	| {
			type: "snapshot";
			experimentId: string;
			route: string;
			/** `baseline` belongs to no experiment. Only automated tests send it. */
			phase: SnapshotPhase;
			snapshot: PageSnapshot;
	  };

export type SdkCommand =
	| { type: "lease" }
	/** The complete set of faults for this session. Replaces any earlier set. */
	| { type: "faults"; active: Array<ActiveFault>; reload: boolean }
	| { type: "checks"; checks: Array<Check> }
	| { type: "identify"; code: string };

export interface LiveSession {
	sessionId: string;
	code: string;
	route: string;
	browser: string;
	label: string;
	connectedAt: number;
	server?: boolean;
}

export type Severity = "broken" | "degraded" | "resilient" | "unaffected" | "untested";

export interface RoutePrediction {
	route: string;
	/** Share of all page visits, 0 to 1. */
	traffic: number;
	/** Share of this route's visits that call a targeted endpoint, 0 to 1. */
	exposure: number;
	/** Outcome of the latest earlier experiment on these endpoints, if any. */
	known: Severity | null;
}

export interface Journey {
	steps: Array<string>;
	sessions: number;
	/** Only journeys that the team marked as critical have one. */
	name?: string;
}

/** A path through the app that must survive any single service failing. */
export interface CriticalJourney {
	id: string;
	name: string;
	steps: Array<string>;
}

/** Services that would fail together, such as those in one cloud region. */
export interface ServiceGroup {
	id: string;
	name: string;
	origins: Array<string>;
}

export interface JourneyPrediction extends Journey {
	/** Index of the first step that depends on a target, or null. */
	firstHit: number | null;
}

export interface Prediction {
	visits: number;
	routes: Array<RoutePrediction>;
	journeys: Array<JourneyPrediction>;
	/** 0 to 100. Unknown outcomes count as broken, so this is a worst case. */
	score: number;
}

export interface RouteResult {
	route: string;
	severity: Severity;
	predicted: boolean;
	verdict: "as-predicted" | "surprise" | "not-hit" | "untested";
	faultedRequests: number;
	hits?: Array<Target & { stage: number; count: number }>;
	missingChecks?: Array<string>;
	invalidChecks?: Array<string>;
	retries: number;
	errors: Array<string>;
	/** Drop in visible text compared with before, 0 to 1. Null without a pair. */
	contentLoss: number | null;
	/** Whether the page healed by itself afterwards. Null if nobody stayed on it. */
	recovered?: boolean | null;
	/** An action failed without any visible reaction. */
	silent?: boolean;
	checks?: Array<{ label: string; ok: boolean }>;
	settleMs: number | null;
	baselineSettleMs: number | null;
	hasBefore: boolean;
	hasDuring: boolean;
}

export interface JourneyResult extends Journey {
	outcome: Severity;
	brokenAt: number | null;
}

export interface ExperimentResult {
	routes: Array<RouteResult>;
	journeys: Array<JourneyResult>;
	/** 0 to 100 from observed outcomes, weighted by traffic. */
	score: number;
	/** Share of the at-risk traffic that was actually exercised, 0 to 1. */
	coverage: number;
	visitedCoverage?: number;
	unknownExposure?: boolean;
	dropped?: number;
	missedStages?: Array<number>;
	baselineAt?: number | null;
}

/** Where an automated run came from. */
export interface RunContext {
	scenario: string;
	branch: string;
	commit: string;
}

export interface Experiment {
	id: string;
	name: string;
	failures: Array<Failure>;
	sessionIds: Array<string>;
	/** Sessions with this label join as they connect. Used by automated tests. */
	label: string | null;
	context: RunContext | null;
	status: "running" | "settling" | "done";
	startedAt: number;
	endsAt: number;
	endedAt: number | null;
	prediction: Prediction;
	result: ExperimentResult | null;
}

export interface EndpointTest {
	fault: Fault;
	score: number;
	at: number;
}

export interface EndpointStats extends Target {
	calls: number;
	errorRate: number;
	p75: number;
	routes: Array<{ route: string; exposure: number }>;
	/** Worst-case blast radius, 0 to 100. */
	score: number;
	/** The latest test that covered enough traffic to say something. */
	lastTest: EndpointTest | null;
	/** The latest such test for each kind of failure. */
	tests: Array<EndpointTest>;
}

export interface RouteStats {
	route: string;
	visits: number;
	traffic: number;
	settleP75: number | null;
	lcpP75: number | null;
	cls: number | null;
}

export interface Suggestion {
	target: Target;
	fault: Fault;
	reason: "untested" | "broken" | "stale";
	/** Page visits out of 100 that this could affect. */
	score: number;
}

/** Everything behind one origin, with its results over time. */
export interface ServiceStats {
	origin: string;
	owner: string;
	atRisk: number;
	history: Array<{ id: string; name: string; at: number; score: number }>;
}

/** What is known about one kind of failure of one service. */
export interface ResilienceCell {
	/** The worst of the latest results. Null if there are none. */
	severity: "broken" | "degraded" | "resilient" | null;
	at: number | null;
	experimentId: string | null;
	/** Endpoints that this failure can happen to. */
	total: number;
	untested: Array<Target>;
	/** Page visits out of 100 that the untested endpoints could break. */
	score: number;
	/** A critical journey uses one of the untested endpoints. */
	critical: boolean;
	tried: boolean;
}

export interface ServiceResilience {
	origin: string;
	atRisk: number;
	/** Without the failures that can't happen to this service. */
	cells: Partial<Record<FaultType, ResilienceCell>>;
}

export interface JourneyRisk extends CriticalJourney {
	/** Steps that nobody has visited, often because of a typing mistake. */
	unseen: Array<string>;
	services: Array<{
		origin: string;
		/** The steps that call it. */
		steps: Array<string>;
		outcomes: Array<{ type: FaultType; severity: Severity; step: string; experimentId: string }>;
		untested: Array<FaultType>;
	}>;
}

export interface GroupStats extends ServiceGroup {
	/** Page visits out of 100 that could break if all of them fail. */
	score: number;
	/** The latest outage of exactly these services. */
	lastTest: { id: string; at: number; score: number } | null;
}

export type SavedPlan = Pick<StartExperiment, "name" | "failures" | "durationSec">;
export interface ProjectSettings {
	plans?: Array<SavedPlan>;
	journeys: Array<CriticalJourney>;
	groups: Array<ServiceGroup>;
	checks: Array<Check>;
	/** Page visits in production, by route. Null to use the recorded visits. */
	traffic: Record<string, number> | null;
	/** The person or team responsible for each origin. */
	owners: Record<string, string>;
	/** Such as https://github.com/acme/shop, for creating issues. */
	repository: string;
}

export interface Overview {
	settings: ProjectSettings;
	/** Share of the imported traffic on pages that were never recorded, 0 to 1. */
	unseenTraffic: number;
	suggestions: Array<Suggestion>;
	services: Array<ServiceStats>;
	resilience: Array<ServiceResilience>;
	journeyRisks: Array<JourneyRisk>;
	groups: Array<GroupStats>;
	visits: number;
	since: number | null;
	routes: Array<RouteStats>;
	endpoints: Array<EndpointStats>;
	transitions: Array<{ from: string; to: string; count: number }>;
	journeys: Array<Journey>;
	/** Events ignored today because the project reached its daily limit. */
	dropped: number;
	serverAt?: number | null;
	storageBytes?: number;
	cleanupAt?: number | null;
}

export interface Project {
	id: string;
	name: string;
	key: string;
	origins: Array<string>;
}

export type CockpitMessage =
	| { type: "sessions"; sessions: Array<LiveSession> }
	| { type: "experiments"; running: Array<Experiment> }
	| { type: "feed"; code: string; events: Array<TelemetryEvent> };

export interface AuditEntry {
	at: number;
	actor: string;
	action: string;
	detail: string;
}
export interface ApiToken {
	id: string;
	name: string;
	createdAt: number;
	usedAt: number | null;
	expiresAt?: number | null;
}

export interface StartExperiment {
	name: string;
	failures: Array<Failure>;
	sessionIds: Array<string>;
	label: string | null;
	context: RunContext | null;
	baselineId?: string;
	durationSec: number;
	reload: boolean;
}

/** Null means no limit. */
export interface Limits {
	projects: number | null;
	members: number | null;
	/** Browser sessions online at once, across the workspace. */
	sessions: number | null;
	/** Recorded events per project and day. */
	events: number | null;
}

export interface Workspace {
	id: string;
	name: string;
	role: "owner" | "member" | "viewer";
	suspended: boolean;
	limits: Limits;
	projects: Array<Project>;
}

export interface Account {
	userId: string;
	/** Empty for the built-in administrator. */
	email: string;
	isAdmin: boolean;
	workspaces: Array<Workspace>;
}

export interface PendingInvite {
	viewer?: boolean;
	id: string;
	email: string;
	expiresAt: number;
	/** Null for an invitation to a new workspace. */
	workspaceId: string | null;
}

export interface Team {
	members: Array<{ userId: string; email: string; role: "owner" | "member" | "viewer" }>;
	invites: Array<PendingInvite>;
}

/** The pages of the cockpit whose use is counted. */
export const APP_PAGES = [
	"outages",
	"resilience",
	"wiring",
	"checks",
	"services",
	"usage",
	"history",
	"setup",
	"team",
	"new",
] as const;
export type AppPage = (typeof APP_PAGES)[number];

/** How many days it is kept who used the app, and how often its pages opened. */
export const APP_USAGE_DAYS = 30;

/** Who uses the app itself. Days are counted from 1 January 1970, in UTC. */
export interface AppUsage {
	today: number;
	/** The first day that was counted. */
	since: number;
	/** People who used the app today, and in the last 7 and 30 days. */
	active: { day: number; week: number; month: number };
	/** Leaves out days on which nobody used the app. */
	days: Array<{ day: number; people: number }>;
	/** Everyone except the administrator, once for each of their workspaces. */
	people: Array<{
		userId: string;
		email: string;
		workspaceId: string;
		workspace: string;
		lastDay: number | null;
		days: number;
	}>;
	/** Totals, without who opened the page. */
	pages: Array<{ page: string; views: number }>;
}

export interface AdminOverview {
	usage: AppUsage;
	workspaces: Array<{
		id: string;
		name: string;
		suspended: boolean;
		limits: Limits;
		projects: number;
		members: Team["members"];
	}>;
	invites: Array<PendingInvite>;
}

/** What a link is for, shown before it is used. */
export interface LinkInfo {
	email: string;
	/** The workspace to join. Null when signing in or starting a new one. */
	workspace: string | null;
	/** The email already has an account. */
	existing: boolean;
}

/** What the sign-in page needs to know. */
export interface PublicConfig {
	email: boolean;
	termsUrl: string | null;
	privacyUrl: string | null;
}
