// SPDX-License-Identifier: MIT
/** Types shared by the SDK (browser), the Worker, and the cockpit. */

export type FaultType = "down" | "http" | "latency" | "hang" | "empty" | "malformed" | "partial";

export const FAULT_TYPES: ReadonlyArray<FaultType> = [
	"down",
	"http",
	"latency",
	"hang",
	"empty",
	"malformed",
	"partial",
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

/** What the SDK needs in order to apply an experiment. */
export interface ActiveFault {
	experimentId: string;
	targets: Array<Target>;
	fault: Fault;
	/**
	 * Remaining time instead of a wall-clock end, so that a wrong clock on the
	 * user's machine can't extend an outage.
	 */
	remainingMs: number;
}

export type TelemetryEvent =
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

export type SdkMessage =
	| { type: "hello"; sessionId: string; route: string; browser: string; label: string }
	| { type: "events"; route: string; events: Array<TelemetryEvent> }
	| {
			type: "snapshot";
			experimentId: string;
			route: string;
			phase: "before" | "during";
			snapshot: PageSnapshot;
	  };

export type SdkCommand =
	/** The complete set of faults for this session. Replaces any earlier set. */
	| { type: "faults"; active: Array<ActiveFault>; reload: boolean }
	| { type: "identify"; code: string };

export interface LiveSession {
	sessionId: string;
	code: string;
	route: string;
	browser: string;
	label: string;
	connectedAt: number;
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
	retries: number;
	errors: Array<string>;
	/** Drop in visible text compared with before, 0 to 1. Null without a pair. */
	contentLoss: number | null;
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
}

export interface Experiment {
	id: string;
	name: string;
	targets: Array<Target>;
	fault: Fault;
	sessionIds: Array<string>;
	status: "running" | "settling" | "done";
	startedAt: number;
	endsAt: number;
	endedAt: number | null;
	prediction: Prediction;
	result: ExperimentResult | null;
}

export interface EndpointStats extends Target {
	calls: number;
	errorRate: number;
	p75: number;
	routes: Array<{ route: string; exposure: number }>;
	/** Worst-case blast radius, 0 to 100. */
	score: number;
	lastTest: { score: number; at: number } | null;
}

export interface RouteStats {
	route: string;
	visits: number;
	traffic: number;
	settleP75: number | null;
	lcpP75: number | null;
	cls: number | null;
}

export interface Overview {
	visits: number;
	since: number | null;
	routes: Array<RouteStats>;
	endpoints: Array<EndpointStats>;
	transitions: Array<{ from: string; to: string; count: number }>;
	journeys: Array<Journey>;
	/** Events ignored today because the project reached its daily limit. */
	dropped: number;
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

export interface StartExperiment {
	name: string;
	targets: Array<Target>;
	fault: Fault;
	sessionIds: Array<string>;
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
	role: "owner" | "member";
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
	id: string;
	email: string;
	expiresAt: number;
	/** Null for an invitation to a new workspace. */
	workspaceId: string | null;
}

export interface Team {
	members: Array<{ userId: string; email: string; role: "owner" | "member" }>;
	invites: Array<PendingInvite>;
}

export interface AdminOverview {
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
