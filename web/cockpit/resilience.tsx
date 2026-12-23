import { useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { defaultFault, findGaps } from "../../src/shared/gaps.ts";
import { targetKey } from "../../src/shared/paths.ts";
import { FAULT_TYPES } from "../../src/shared/protocol.ts";
import type {
	EndpointStats,
	Fault,
	FaultType,
	JourneyRisk,
	Overview,
	ResilienceCell,
	ServiceResilience,
} from "../../src/shared/protocol.ts";
import { ConfirmButton } from "./menu.tsx";
import { Empty, JourneyLine, Loading, Meter, Service, Status } from "./parts.tsx";
import { projectLink } from "./route.ts";
import { useSave } from "./settings.tsx";

/** An outage to prepare on the Outages page. */
export interface Plan {
	/** Keys of the endpoints that fail. */
	keys: Array<string>;
	fault: Fault;
}

interface Props {
	projectId: string;
	overview: Overview | null;
	onSaved: () => Promise<void>;
	onPlan: (plan: Plan) => void;
}

const FAULT_NAMES: Record<FaultType, string> = {
	down: "Unreachable",
	http: "HTTP error",
	latency: "Slow",
	hang: "Never responds",
	empty: "Empty",
	malformed: "Broken JSON",
	partial: "Missing data",
	graphql: "GraphQL error",
};

const listOf = (types: Array<FaultType>) => types.map((type) => FAULT_NAMES[type]).join(", ");

function Cell({
	projectId,
	origin,
	type,
	cell,
	onPlan,
}: {
	projectId: string;
	origin: string;
	type: FaultType;
	cell: ResilienceCell | undefined;
	onPlan: Props["onPlan"];
}) {
	if (!cell) {
		return (
			<span className="muted" title="This can't happen to this service">
				–
			</span>
		);
	}
	const { severity, untested, total, at, experimentId } = cell;
	const what = `${origin}: ${FAULT_NAMES[type]}`;
	return (
		<div className="outcome">
			{severity && experimentId && (
				<a
					href={`${projectLink(projectId, "history")}/${experimentId}`}
					title={at === null ? undefined : `Tested ${new Date(at).toLocaleDateString()}`}
				>
					<Status severity={severity} />
				</a>
			)}
			{untested.length > 0 && (
				<button
					type="button"
					className={severity ? "link" : "link gap"}
					aria-label={`Test ${what}`}
					title={`${untested.length} of ${total} endpoints have no result yet`}
					onClick={() => onPlan({ keys: untested.map(targetKey), fault: defaultFault(type) })}
				>
					{severity ? `Test ${untested.length} more` : "Test"}
				</button>
			)}
		</div>
	);
}

function ResilienceMap({
	projectId,
	services,
	onPlan,
}: {
	projectId: string;
	services: Array<ServiceResilience>;
	onPlan: Props["onPlan"];
}) {
	const types = FAULT_TYPES.filter((type) => services.some((s) => s.cells[type]));
	const cells = services.flatMap((s) => Object.values(s.cells));
	const count = (severity: ResilienceCell["severity"]) =>
		cells.filter((c) => c.severity === severity).length;
	const [next] = findGaps(services);
	return (
		<section className="panel" aria-label="Resilience map">
			<header>
				<h2>What each service&apos;s failure does to your pages</h2>
				<span className="muted">
					{cells.length - count(null)} of {cells.length} tried, {count("broken")} broke a page
				</span>
			</header>
			{next && (
				<div className="row next">
					<span>
						Try next: <Service origin={next.origin} /> ({FAULT_NAMES[next.fault.type]}).{" "}
						<span className="muted">
							{next.critical ? "A critical journey needs it, and it" : "It"} could break{" "}
							{next.score} of 100 page visits.
						</span>
					</span>
					<button
						type="button"
						className="primary end"
						onClick={() => onPlan({ keys: next.targets.map(targetKey), fault: next.fault })}
					>
						Prepare outage
					</button>
				</div>
			)}
			{services.length === 0 ? (
				<Empty title="No services yet">They appear here once your app makes requests.</Empty>
			) : (
				<div className="scroll">
					<table className="map">
						<thead>
							<tr>
								<th>Service</th>
								<th title="Page visits out of 100 that could break">At risk</th>
								{types.map((type) => (
									<th key={type}>{FAULT_NAMES[type]}</th>
								))}
							</tr>
						</thead>
						<tbody>
							{services.map((s) => (
								<tr key={s.origin}>
									<th scope="row" title={s.origin}>
										<Service origin={s.origin} />
									</th>
									<td>
										<Meter value={s.atRisk} />
									</td>
									{types.map((type) => (
										<td key={type} data-severity={s.cells[type]?.severity ?? undefined}>
											<Cell
												projectId={projectId}
												origin={s.origin}
												type={type}
												cell={s.cells[type]}
												onPlan={onPlan}
											/>
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			<p className="muted">
				Each result is the worst of the latest tests of that service&apos;s endpoints. Only outages
				where one service failed in one way, for all requests, count here. To fill the gaps with
				your Playwright tests, run <code>npx failstage sweep</code>.
			</p>
		</section>
	);
}

function JourneyCard({
	projectId,
	risk,
	endpoints,
	onPlan,
	onRemove,
}: {
	projectId: string;
	risk: JourneyRisk;
	endpoints: Array<EndpointStats>;
	onPlan: Props["onPlan"];
	onRemove: () => void;
}) {
	const stopping = risk.services.filter((s) => s.outcomes.some((o) => o.severity === "broken"));
	const open = risk.services.filter((s) => !stopping.includes(s) && s.untested.length > 0);
	let summary = "Survives every common failure of a single service.";
	if (stopping.length > 0) {
		summary = `${stopping.length} of ${risk.services.length} services can stop it.`;
	} else if (open.length > 0) {
		summary = `Nothing is known to stop it, but ${open.length} of ${risk.services.length} services aren't fully tested.`;
	} else if (risk.services.length === 0) {
		summary = "No recorded service is needed for it.";
	}
	return (
		<div className="finding journey-card">
			<div className="row">
				<h3>{risk.name}</h3>
				<span className="muted">{summary}</span>
				<ConfirmButton
					className="link end"
					title={`Remove the journey ${risk.name}?`}
					text="Test runs no longer fail when it breaks. Finished outages are kept."
					action="Remove journey"
					onConfirm={onRemove}
				>
					Remove
				</ConfirmButton>
			</div>
			<JourneyLine
				journey={{ steps: risk.steps, sessions: 0, name: "" }}
				hitAt={null}
				blocks={false}
			/>
			{risk.unseen.length > 0 && (
				<p className="error">
					Nobody has visited {risk.unseen.join(", ")} yet, so its services are unknown.
				</p>
			)}
			{risk.services.length > 0 && (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Service</th>
								<th>Needed on</th>
								<th>Tested</th>
								<th>Not tested</th>
							</tr>
						</thead>
						<tbody>
							{risk.services.map(({ origin, steps, outcomes, untested }) => {
								const [first] = untested;
								const copes = outcomes.filter((o) => o.severity === "resilient").map((o) => o.type);
								return (
									<tr key={origin}>
										<td title={origin}>
											<Service origin={origin} />
										</td>
										<td className="mono">{steps.join(", ")}</td>
										<td>
											{outcomes.length === 0 && <span className="muted">–</span>}
											{outcomes
												.filter((o) => o.severity !== "resilient")
												.sort((a, b) => a.severity.localeCompare(b.severity))
												.map((o) => (
													<div key={o.type} className="row">
														<a href={`${projectLink(projectId, "history")}/${o.experimentId}`}>
															<Status severity={o.severity} />
														</a>
														<span>
															{FAULT_NAMES[o.type]}, at <span className="mono">{o.step}</span>
														</span>
													</div>
												))}
											{copes.length > 0 && (
												<div className="row">
													<Status severity="resilient" />
													<span>{listOf(copes)}</span>
												</div>
											)}
										</td>
										<td>
											{first ? (
												<div className="row">
													{listOf(untested)}
													<button
														type="button"
														className="link"
														aria-label={`Test ${origin} for ${risk.name}: ${FAULT_NAMES[first]}`}
														onClick={() =>
															onPlan({
																keys: endpoints
																	.filter(
																		(e) =>
																			e.origin === origin &&
																			e.routes.some((r) => steps.includes(r.route)),
																	)
																	.map(targetKey),
																fault: defaultFault(first),
															})
														}
													>
														Test
													</button>
												</div>
											) : (
												<span className="muted">–</span>
											)}
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
		</div>
	);
}

function Journeys(props: Props & { overview: Overview }) {
	const { projectId, overview, onPlan } = props;
	const { save, note } = useSave(props);
	const [name, setName] = useState("");
	const [steps, setSteps] = useState("");
	const { journeys } = overview.settings;
	const marked = new Set(journeys.map((j) => j.steps.join("\n")));
	const common = overview.journeys.filter((j) => !marked.has(j.steps.join("\n")));
	async function add(event: FormEvent) {
		event.preventDefault();
		const journey = { name, steps: steps.split("\n") };
		if (await save({ journeys: [...journeys, journey] }, "Added.")) {
			setName("");
			setSteps("");
		}
	}
	return (
		<section className="panel" aria-label="Critical journeys">
			<h2>Critical journeys</h2>
			<p className="muted">
				Mark the paths that must survive, such as buying something. You then see every service that
				can stop them, and <code>npx failstage run</code> fails when one breaks.
			</p>
			{overview.journeyRisks.map((risk) => (
				<JourneyCard
					key={risk.id}
					projectId={projectId}
					risk={risk}
					endpoints={overview.endpoints}
					onPlan={onPlan}
					onRemove={() =>
						void save({ journeys: journeys.filter((j) => j.id !== risk.id) }, "Removed.")
					}
				/>
			))}
			<details className="adder" open={journeys.length === 0}>
				<summary>Add a critical journey</summary>
				<form className="stack form" onSubmit={add}>
					{common.length > 0 && (
						<div>
							<p className="muted">Start from one that people often take:</p>
							{common.map((j) => (
								<div key={j.steps.join()} className="row">
									<JourneyLine journey={j} hitAt={null} blocks={false} />
									<button
										type="button"
										className="link"
										aria-label={`Use ${j.steps.join(", ")}`}
										onClick={() => setSteps(j.steps.join("\n"))}
									>
										Use
									</button>
								</div>
							))}
						</div>
					)}
					<label className="field">
						<span>Journey name</span>
						<input
							required
							placeholder="Buy something"
							value={name}
							onChange={(e) => setName(e.target.value)}
						/>
					</label>
					<label className="field">
						<span>Its pages in order, one per line</span>
						<textarea
							required
							rows={4}
							className="mono"
							placeholder={"/products/:id\n/cart\n/checkout"}
							value={steps}
							onChange={(e) => setSteps(e.target.value)}
						/>
					</label>
					<div className="row">
						<button type="submit">Add journey</button>
					</div>
				</form>
			</details>
			{note}
		</section>
	);
}

function Groups(props: Props & { overview: Overview }) {
	const { projectId, overview, onPlan } = props;
	const { save, note } = useSave(props);
	const [name, setName] = useState("");
	const [origins, setOrigins] = useState<Array<string>>([]);
	const { groups } = overview.settings;
	const known = overview.resilience.map((s) => s.origin);
	async function add(event: FormEvent) {
		event.preventDefault();
		if (await save({ groups: [...groups, { name, origins }] }, "Added.")) {
			setName("");
			setOrigins([]);
		}
	}
	let content: ReactNode = null;
	if (overview.groups.length > 0) {
		content = (
			<div className="scroll">
				<table>
					<thead>
						<tr>
							<th>Shared cause</th>
							<th>Services</th>
							<th title="Page visits out of 100 that could break">At risk together</th>
							<th className="num">Last test</th>
							<th />
						</tr>
					</thead>
					<tbody>
						{overview.groups.map((g) => (
							<tr key={g.id}>
								<td>{g.name}</td>
								<td>
									{g.origins.map((origin, i) => (
										<span key={origin} title={origin}>
											{i > 0 && ", "}
											<Service origin={origin} />
										</span>
									))}
								</td>
								<td>
									<Meter value={g.score} />
								</td>
								<td className="num">
									{g.lastTest ? (
										<a
											href={`${projectLink(projectId, "history")}/${g.lastTest.id}`}
											title={`Page visits out of 100 that broke, ${new Date(g.lastTest.at).toLocaleDateString()}`}
										>
											{g.lastTest.score}
										</a>
									) : (
										<span className="muted">Never</span>
									)}
								</td>
								<td>
									<div className="row">
										<button
											type="button"
											className="link"
											aria-label={`Test ${g.name}`}
											onClick={() =>
												onPlan({
													keys: overview.endpoints
														.filter((e) => g.origins.includes(e.origin))
														.map(targetKey),
													fault: defaultFault("down"),
												})
											}
										>
											Test
										</button>
										<ConfirmButton
											className="link"
											title={`Remove the group ${g.name}?`}
											text="Its services and finished outages are kept."
											action="Remove group"
											onConfirm={() =>
												void save({ groups: groups.filter((o) => o.id !== g.id) }, "Removed.")
											}
										>
											Remove
										</ConfirmButton>
									</div>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		);
	}
	return (
		<section className="panel" aria-label="Shared failures">
			<h2>Services that fail together</h2>
			<p className="muted">
				Group services with a shared cause, such as one cloud region or login provider, to see their
				combined blast radius.
			</p>
			{content}
			{known.length < 2 ? (
				<p>Your app has to call at least two services before you can group them.</p>
			) : (
				<details className="adder" open={groups.length === 0}>
					<summary>Add a group</summary>
					<form className="stack form" onSubmit={add}>
						<label className="field">
							<span>What they share</span>
							<input
								required
								placeholder="Cloud region eu-west-1"
								value={name}
								onChange={(e) => setName(e.target.value)}
							/>
						</label>
						<div role="group" aria-label="Services in the group">
							{known.map((origin) => (
								<label key={origin} className="check">
									<input
										type="checkbox"
										checked={origins.includes(origin)}
										onChange={(e) =>
											setOrigins(
												e.target.checked
													? [...origins, origin]
													: origins.filter((o) => o !== origin),
											)
										}
									/>
									<Service origin={origin} />
								</label>
							))}
						</div>
						<div className="row">
							<button type="submit" disabled={origins.length < 2}>
								Add group
							</button>
						</div>
					</form>
				</details>
			)}
			{note}
		</section>
	);
}

export function ResilienceView(props: Props) {
	const { projectId, overview, onPlan } = props;
	if (!overview) {
		return <Loading />;
	}
	return (
		<div className="stack">
			<ResilienceMap projectId={projectId} services={overview.resilience} onPlan={onPlan} />
			<Journeys {...props} overview={overview} />
			<Groups {...props} overview={overview} />
		</div>
	);
}
