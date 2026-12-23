import { useEffect, useMemo, useState } from "react";
import { EXPOSURE_THRESHOLD } from "../../src/shared/analysis.ts";
import { defaultFault } from "../../src/shared/gaps.ts";
import { targetKey } from "../../src/shared/paths.ts";
import type { Overview, Prediction } from "../../src/shared/protocol.ts";
import { call, errorText } from "./api.ts";
import { Empty, Loading, percent, Service } from "./parts.tsx";
import type { Plan } from "./resilience.tsx";

const MAX_SERVICES = 14;
const MAX_PAGES = 14;
/** Height of a row in pixels, the same as grid-auto-rows of .wiring in styles.css. */
const ROW = 48;

interface Link {
	from: string;
	to: string;
	/** Share of the page's visits that need the service, 0 to 1. */
	strength: number;
}

interface Wiring {
	services: Array<string>;
	pages: Array<string>;
	journeys: Array<{ id: string; name: string; steps: Array<string> }>;
	calls: Array<Link>;
	steps: Array<Link>;
	hiddenServices: number;
	hiddenPages: number;
}

/** Puts what is connected close together, so that fewer lines cross. */
function byNeighbors(
	names: Array<string>,
	links: Array<Link>,
	side: "from" | "to",
	order: Array<string>,
) {
	const other = side === "from" ? "to" : "from";
	const middle = (name: string) => {
		const at = links.filter((l) => l[side] === name).map((l) => order.indexOf(l[other]));
		return at.length === 0 ? order.length : at.reduce((sum, i) => sum + i, 0) / at.length;
	};
	return names.toSorted((a, b) => middle(a) - middle(b));
}

function wire({ endpoints, routes, resilience, settings }: Overview): Wiring {
	const { journeys } = settings;
	const critical = new Set(journeys.flatMap((j) => j.steps));
	const known = routes.map((r) => r.route);
	// Critical pages always show. The busiest others fill the rest.
	const ranked = [
		...known.filter((r) => critical.has(r)),
		...known.filter((r) => !critical.has(r)),
	];
	const shown = new Set(ranked.slice(0, MAX_PAGES));
	const pages = known.filter((r) => shown.has(r));
	const origins = resilience.map((s) => s.origin);
	const visible = new Set(origins.slice(0, MAX_SERVICES));
	const strongest = new Map<string, Link>();
	for (const { origin, routes: used } of endpoints) {
		for (const { route, exposure } of used) {
			if (!visible.has(origin) || !shown.has(route) || exposure < EXPOSURE_THRESHOLD) {
				continue;
			}
			const key = `${origin} ${route}`;
			const strength = Math.max(exposure, strongest.get(key)?.strength ?? 0);
			strongest.set(key, { from: origin, to: route, strength });
		}
	}
	const calls = [...strongest.values()];
	const steps = journeys.flatMap((j) =>
		j.steps.filter((s) => shown.has(s)).map((s) => ({ from: s, to: j.id, strength: 1 })),
	);
	const order = byNeighbors(
		journeys.map((j) => j.id),
		steps,
		"to",
		pages,
	);
	return {
		services: byNeighbors([...visible], calls, "from", pages),
		pages,
		journeys: journeys.toSorted((a, b) => order.indexOf(a.id) - order.indexOf(b.id)),
		calls,
		steps,
		hiddenServices: origins.length - visible.size,
		hiddenPages: known.length - pages.length,
	};
}

/** The lines between two columns. The text beside them says the same in words. */
function Lines({
	links,
	from,
	to,
	rows,
	isOn,
}: {
	links: Array<Link>;
	from: Array<string>;
	to: Array<string>;
	rows: number;
	/** Null when nothing is chosen. */
	isOn: ((link: Link) => boolean) | null;
}) {
	const y = (names: Array<string>, name: string) =>
		((rows - names.length) / 2 + names.indexOf(name) + 0.5) * ROW;
	// Chosen lines are drawn last, on top of the others.
	const ordered = isOn ? links.toSorted((a, b) => Number(isOn(a)) - Number(isOn(b))) : links;
	return (
		<svg
			height={rows * ROW}
			viewBox={`0 0 100 ${rows * ROW}`}
			preserveAspectRatio="none"
			aria-hidden="true"
		>
			{ordered.map((link) => {
				const [start, end] = [y(from, link.from), y(to, link.to)];
				return (
					<path
						key={`${link.from} ${link.to}`}
						d={`M0 ${start}C50 ${start} 50 ${end} 100 ${end}`}
						data-on={isOn?.(link)}
						strokeWidth={1 + link.strength * 2.5}
						vectorEffect="non-scaling-stroke"
					/>
				);
			})}
		</svg>
	);
}

type Choice = { kind: "services"; names: Array<string> } | { kind: "page"; name: string } | null;

/** What the choice means, in words. */
function Meaning({
	wiring,
	choice,
	hitPages,
	hitJourneys,
	prediction,
	onTest,
	onClear,
}: {
	wiring: Wiring;
	choice: Choice;
	hitPages: Set<string>;
	hitJourneys: Wiring["journeys"];
	prediction: Prediction | null;
	onTest: () => void;
	onClear: () => void;
}) {
	if (!choice) {
		return (
			<p className="muted">
				Choose a service to see what it would take down with it. Choose several to see them fail
				together, or a page to see what it needs.
			</p>
		);
	}
	const clear = (
		<button type="button" className="link" onClick={onClear}>
			Clear
		</button>
	);
	if (choice.kind === "page") {
		const needs = wiring.calls.filter((l) => l.to === choice.name);
		return (
			<>
				<p>
					<strong className="mono">{choice.name}</strong>{" "}
					{needs.length === 0 ? "calls no service that is shown here." : "needs "}
					{needs.map((l, i) => (
						<span key={l.from}>
							{i > 0 && ", "}
							<Service origin={l.from} /> ({percent(l.strength)} of visits)
						</span>
					))}
				</p>
				<div className="row">{clear}</div>
			</>
		);
	}
	const one = choice.names.length === 1;
	return (
		<>
			<p>
				If{" "}
				{choice.names.map((name, i) => (
					<span key={name}>
						{i > 0 && (i === choice.names.length - 1 ? " and " : ", ")}
						<Service origin={name} />
					</span>
				))}{" "}
				{one ? "fails" : "fail together"}, up to{" "}
				<strong>{prediction ? `${prediction.score} of 100` : "…"}</strong> page visits could break,
				on {hitPages.size} of {wiring.pages.length} pages
				{hitJourneys.length > 0 && (
					<>
						. It touches the critical {hitJourneys.length === 1 ? "journey " : "journeys "}
						<strong>{hitJourneys.map((j) => j.name).join(", ")}</strong>
					</>
				)}
				.
			</p>
			<div className="row">
				<button type="button" className="primary" onClick={onTest}>
					Prepare this outage
				</button>
				{clear}
			</div>
		</>
	);
}

export function WiringView({
	projectId,
	overview,
	onPlan,
}: {
	projectId: string;
	overview: Overview | null;
	onPlan: (plan: Plan) => void;
}) {
	const [choice, setChoice] = useState<Choice>(null);
	const [found, setFound] = useState<{ key: string; prediction: Prediction } | null>(null);
	const [error, setError] = useState("");
	const wiring = useMemo(() => overview && wire(overview), [overview]);
	const key = choice?.kind === "services" ? choice.names.join("\n") : "";
	useEffect(() => {
		if (!key) {
			return undefined;
		}
		let current = true;
		const targets = key.split("\n").map((origin) => ({ method: "*", origin, path: "*" }));
		call<Prediction>(`/projects/${projectId}/predict`, "POST", { targets }).then(
			(prediction) => {
				if (current) {
					setFound({ key, prediction });
					setError("");
				}
			},
			(error_: unknown) => current && setError(errorText(error_)),
		);
		return () => {
			current = false;
		};
	}, [projectId, key]);

	if (!overview || !wiring) {
		return <Loading />;
	}
	const { services, pages, journeys, calls, steps } = wiring;
	if (calls.length === 0) {
		return (
			<section className="panel">
				<Empty title="Nothing is connected yet">
					Add the script under Setup, then click through your app. Its pages and services appear
					here.
				</Empty>
			</section>
		);
	}
	const isCallOn = (link: Link) =>
		choice?.kind === "page" ? link.to === choice.name : !!choice?.names.includes(link.from);
	const on = calls.filter(isCallOn);
	const hitPages = new Set(choice?.kind === "page" ? [choice.name] : on.map((l) => l.to));
	const onServices = new Set(on.map((l) => l.from));
	const hitJourneys = journeys.filter((j) => j.steps.some((s) => hitPages.has(s)));
	const rows = Math.max(services.length, pages.length, journeys.length);
	const state = (isOn: boolean) => (choice ? (isOn ? "on" : "off") : undefined);
	const toggle = (name: string) => {
		const names = choice?.kind === "services" ? choice.names : [];
		const next = names.includes(name) ? names.filter((n) => n !== name) : [...names, name];
		setChoice(next.length > 0 ? { kind: "services", names: next } : null);
	};
	const hidden = [
		wiring.hiddenServices > 0 && `${wiring.hiddenServices} low-risk services`,
		wiring.hiddenPages > 0 && `${wiring.hiddenPages} quieter pages`,
	].filter(Boolean);
	return (
		<section className="panel" aria-label="Wiring">
			<div className="meaning" aria-live="polite">
				<Meaning
					wiring={wiring}
					choice={choice}
					hitPages={hitPages}
					hitJourneys={hitJourneys}
					prediction={found?.key === key ? found.prediction : null}
					onTest={() =>
						onPlan({
							keys: overview.endpoints
								.filter((e) => choice?.kind === "services" && choice.names.includes(e.origin))
								.map(targetKey),
							fault: defaultFault("down"),
						})
					}
					onClear={() => setChoice(null)}
				/>
				{error && (
					<p className="error" role="alert">
						{error}
					</p>
				)}
			</div>
			<div className="scroll">
				<div className="wiring" data-journeys={journeys.length > 0}>
					<h2>Services</h2>
					<span />
					<h2>Pages</h2>
					{journeys.length > 0 && (
						<>
							<span />
							<h2>Critical journeys</h2>
						</>
					)}
					<div role="group" aria-label="Services">
						{services.map((name) => (
							<button
								key={name}
								type="button"
								className="node mono"
								title={name}
								aria-pressed={choice?.kind === "services" && choice.names.includes(name)}
								data-state={state(onServices.has(name))}
								onClick={() => toggle(name)}
							>
								<Service origin={name} />
							</button>
						))}
					</div>
					<Lines links={calls} from={services} to={pages} rows={rows} isOn={choice && isCallOn} />
					<div role="group" aria-label="Pages">
						{pages.map((name) => (
							<button
								key={name}
								type="button"
								className="node mono"
								title={name}
								aria-pressed={choice?.kind === "page" && choice.name === name}
								data-state={state(hitPages.has(name))}
								onClick={() =>
									setChoice(
										choice?.kind === "page" && choice.name === name ? null : { kind: "page", name },
									)
								}
							>
								<span>{name}</span>
							</button>
						))}
					</div>
					{journeys.length > 0 && (
						<>
							<Lines
								links={steps}
								from={pages}
								to={journeys.map((j) => j.id)}
								rows={rows}
								isOn={choice && ((link) => hitPages.has(link.from))}
							/>
							<div role="group" aria-label="Critical journeys">
								{journeys.map((j) => (
									<div
										key={j.id}
										className="node"
										title={j.steps.join(", ")}
										data-state={state(hitJourneys.includes(j))}
									>
										<span>{j.name}</span>
									</div>
								))}
							</div>
						</>
					)}
				</div>
			</div>
			<p className="muted">
				Thicker lines mean that more of a page&apos;s visits call the service.
				{hidden.length > 0 && ` Not shown: ${hidden.join(" and ")}.`}
			</p>
		</section>
	);
}
