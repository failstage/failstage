import { useState } from "react";
import type { AppPage, AppUsage } from "../../src/shared/protocol.ts";
import { APP_USAGE_DAYS } from "../../src/shared/protocol.ts";
import { Empty } from "./parts.tsx";

const NAMES: Record<AppPage, string> = {
	outages: "Outages",
	resilience: "Resilience",
	wiring: "Wiring",
	checks: "Checks",
	services: "Services",
	usage: "Usage",
	history: "History",
	setup: "Setup",
	team: "Team",
	new: "New project",
};

const date = (day: number) =>
	new Date(day * 86_400_000).toLocaleDateString(undefined, {
		day: "numeric",
		month: "short",
		timeZone: "UTC",
	});

const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);

/** When any of these people last used the app. The administrator isn't counted. */
export function lastActive(usage: AppUsage, group: AppUsage["people"]): string {
	if (group.length === 0) {
		return "–";
	}
	const last = Math.max(...group.map((p) => p.lastDay ?? 0));
	if (last === 0) {
		return usage.today - usage.since >= APP_USAGE_DAYS
			? `Over ${APP_USAGE_DAYS} days ago`
			: `Not since ${date(usage.since)}`;
	}
	const ago = usage.today - last;
	return ago <= 0 ? "Today" : ago === 1 ? "Yesterday" : `${ago} days ago`;
}

/** One column per day. The day under the pointer is described above them. */
function Days({ usage }: { usage: AppUsage }) {
	const [chosen, setChosen] = useState<number | null>(null);
	const counts = new Map(usage.days.map((d) => [d.day, d.people]));
	const first = usage.today - APP_USAGE_DAYS + 1;
	const days = Array.from({ length: APP_USAGE_DAYS }, (_, i) => first + i);
	const most = Math.max(1, ...counts.values());
	const describe = (day: number) =>
		day < usage.since ? "not counted yet" : people(counts.get(day) ?? 0);
	return (
		<div className="days">
			<p className="muted">
				{chosen === null
					? `People per day. The most was ${most}.`
					: `${date(chosen)}: ${describe(chosen)}`}
			</p>
			<div className="per-day" aria-hidden="true" onPointerLeave={() => setChosen(null)}>
				{days.map((day) => (
					<span key={day} data-on={day === chosen} onPointerEnter={() => setChosen(day)}>
						<i style={{ height: `${((counts.get(day) ?? 0) / most) * 100}%` }} />
					</span>
				))}
			</div>
			<div className="ends muted" aria-hidden="true">
				<span>{date(first)}</span>
				<span>Today</span>
			</div>
			<div className="hidden">
				<table>
					<caption>People per day</caption>
					<tbody>
						{days
							.filter((day) => day >= usage.since)
							.map((day) => (
								<tr key={day}>
									<th scope="row">{date(day)}</th>
									<td>{counts.get(day) ?? 0}</td>
								</tr>
							))}
					</tbody>
				</table>
			</div>
		</div>
	);
}

/** Shows the administrator whether customers use the app, and what they open. */
export function AppUsageView({ usage }: { usage: AppUsage }) {
	const { active } = usage;
	const stats = [
		["Today", active.day],
		["Last 7 days", active.week],
		[`Last ${APP_USAGE_DAYS} days`, active.month],
	] as const;
	return (
		<section className="panel" aria-labelledby="app-usage">
			<header>
				<h2 id="app-usage">Usage</h2>
				<span className="muted">
					{usage.today - usage.since < APP_USAGE_DAYS && `Counted since ${date(usage.since)}. `}
					Days are in UTC. Your own visits as administrator aren&apos;t counted.
				</span>
			</header>
			{active.month === 0 ? (
				<Empty title="Nobody has used the app yet">
					People appear here once they open a page while signed in.
				</Empty>
			) : (
				<>
					<dl className="stats">
						{stats.map(([label, value]) => (
							<div key={label}>
								<dt className="muted">{label}</dt>
								<dd>{people(value)}</dd>
							</div>
						))}
					</dl>
					<Days usage={usage} />
				</>
			)}
			{usage.people.length > 0 && (
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Person</th>
								<th>Workspace</th>
								<th>Last active</th>
								<th className="num">Days active</th>
							</tr>
						</thead>
						<tbody>
							{usage.people.map((p) => (
								<tr key={`${p.userId} ${p.workspaceId}`}>
									<td>{p.email}</td>
									<td>{p.workspace}</td>
									<td>{lastActive(usage, [p])}</td>
									<td className="num">{p.days}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{usage.pages.length > 0 && (
				<table className="pages">
					<thead>
						<tr>
							<th>Page</th>
							<th className="num">Times opened</th>
						</tr>
					</thead>
					<tbody>
						{usage.pages.map(({ page, views }) => (
							<tr key={page}>
								<td>{NAMES[page as AppPage] ?? page}</td>
								<td className="num">{views}</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
		</section>
	);
}
