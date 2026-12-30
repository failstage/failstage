import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { ApiToken, Check, CheckKind, Overview } from "../../src/shared/protocol.ts";
import { call, errorText } from "./api.ts";
import { Choice, ConfirmButton } from "./menu.tsx";
import type { Option } from "./menu.tsx";
import { CopyButton, Empty, Loading, percent } from "./parts.tsx";
import { parseTraffic } from "./traffic.ts";

interface Props {
	projectId: string;
	overview: Overview | null;
	onSaved: () => Promise<void>;
}

/** Saves some settings, and keeps the message about how it went. */
export function useSave({ projectId, onSaved }: Pick<Props, "projectId" | "onSaved">) {
	const [message, setMessage] = useState("");
	const [error, setError] = useState("");
	async function save(changes: object, done: string): Promise<boolean> {
		setMessage("");
		setError("");
		try {
			await call(`/projects/${projectId}/settings`, "PUT", changes);
			await onSaved();
			setMessage(done);
			return true;
		} catch (error_) {
			setError(errorText(error_));
			return false;
		}
	}
	const note = error ? (
		<span className="error" role="alert">
			{error}
		</span>
	) : (
		<span role="status">{message}</span>
	);
	return { save, note, setError };
}

const KINDS: Array<Option<CheckKind>> = [
	{ value: "text", name: "Shows this text", note: "Such as “Pay now” or “Try again”" },
	{ value: "absent", name: "Doesn't show this text", note: "Such as “Loading…”" },
	{ value: "enabled", name: "Lets people use this element", note: "A CSS selector, such as #pay" },
	{ value: "element", name: "Shows this element", note: "A CSS selector, such as .cart" },
];

export function ChecksView(props: Props) {
	const { overview } = props;
	const { save, note, setError } = useSave(props);
	const [route, setRoute] = useState("");
	const [kind, setKind] = useState<CheckKind>("text");
	const [value, setValue] = useState("");
	if (!overview) {
		return <Loading />;
	}
	const { checks } = overview.settings;
	async function add(event: FormEvent) {
		event.preventDefault();
		if (kind === "element" || kind === "enabled") {
			try {
				document.querySelector(value);
			} catch {
				setError("Use a valid CSS selector.");
				return;
			}
		}
		const check = { route: route.trim(), kind, value };
		if (await save({ checks: [...checks, check] }, "Added.")) {
			setValue("");
		}
	}
	const remove = (check: Check) =>
		save({ checks: checks.filter((c) => c.id !== check.id) }, "Removed.");
	return (
		<div className="stack">
			<section className="panel">
				<header>
					<h2>What must keep working</h2>
				</header>
				<p className="muted">
					Checks run on each page about 3 seconds after its first failed request, and again after
					the outage. If one fails, the page counts as broken. If all hold, lost text alone no
					longer counts against it.
				</p>
				{checks.length === 0 ? (
					<Empty title="No checks yet">
						Without checks, pages are judged by errors, lost text, retries and speed.
					</Empty>
				) : (
					<div className="scroll">
						<table>
							<thead>
								<tr>
									<th>Page</th>
									<th>Check</th>
									<th>Looks for</th>
									<th />
								</tr>
							</thead>
							<tbody>
								{checks.map((c) => (
									<tr key={c.id}>
										<td className="mono">{c.route}</td>
										<td>{KINDS.find((k) => k.value === c.kind)?.name}</td>
										<td className="mono">{c.value}</td>
										<td>
											<button
												type="button"
												className="link"
												aria-label={`Remove the check for ${c.value} on ${c.route}`}
												onClick={() => void remove(c)}
											>
												Remove
											</button>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</section>
			<form className="panel narrow" onSubmit={add}>
				<h2>Add a check</h2>
				<label className="field">
					<span>Page</span>
					<input
						required
						list="routes"
						placeholder="/checkout"
						value={route}
						onChange={(e) => setRoute(e.target.value)}
					/>
				</label>
				<datalist id="routes">
					{overview.routes.map((r) => (
						<option key={r.route} value={r.route} />
					))}
				</datalist>
				<Choice
					label="During an outage, the page"
					value={kind}
					options={KINDS}
					onChange={setKind}
				/>
				<label className="field">
					<span>{kind === "text" || kind === "absent" ? "Text" : "CSS selector"}</span>
					<input required value={value} onChange={(e) => setValue(e.target.value)} />
				</label>
				<div className="row">
					<button type="submit" className="primary">
						Add check
					</button>
					{note}
				</div>
			</form>
		</div>
	);
}

export function TrafficForm(props: Props) {
	const { overview } = props;
	const { save, note, setError } = useSave(props);
	const [text, setText] = useState("");
	const imported = overview?.settings.traffic;
	async function submit(event: FormEvent) {
		event.preventDefault();
		const { traffic, skipped } = parseTraffic(text);
		if (Object.keys(traffic).length === 0) {
			setError("No pages found. Each line needs a path and a number, such as /cart, 1200.");
			return;
		}
		const pages = Object.keys(traffic).length;
		const left =
			skipped > 0
				? ` Skipped ${skipped} ${skipped === 1 ? "line" : "lines"} without a path and number.`
				: "";
		if (await save({ traffic }, `Imported ${pages} pages.${left}`)) {
			setText("");
		}
	}
	return (
		<form className="panel" onSubmit={submit}>
			<h2>Production traffic</h2>
			<p className="muted">
				Staging visits rarely match what customers do. Paste page views from your analytics, and
				every score uses them instead.
			</p>
			{imported && overview && (
				<p>
					Using {Object.keys(imported).length} imported pages.{" "}
					{overview.unseenTraffic > 0.005 &&
						`${percent(overview.unseenTraffic)} of that traffic is on pages that haven't been visited here yet, so their risk is unknown.`}
				</p>
			)}
			<label className="field">
				<span>Path and page views, one page per line</span>
				<textarea
					rows={5}
					className="mono"
					placeholder={"/, 52000\n/products/:id, 31000\n/checkout, 4200"}
					value={text}
					onChange={(e) => setText(e.target.value)}
				/>
			</label>
			<div className="row">
				<button type="submit" disabled={!text.trim()}>
					Import
				</button>
				{imported && (
					<button
						type="button"
						className="link"
						onClick={() => void save({ traffic: null }, "Using recorded visits.")}
					>
						Use recorded visits instead
					</button>
				)}
				{note}
			</div>
		</form>
	);
}

export function RepositoryForm(props: Props) {
	const { save, note } = useSave(props);
	const [repository, setRepository] = useState(props.overview?.settings.repository ?? "");
	return (
		<form
			className="panel"
			onSubmit={(event) => {
				event.preventDefault();
				void save({ repository }, "Saved.");
			}}
		>
			<h2>Issues</h2>
			<label className="field">
				<span>Repository, on GitHub or GitLab</span>
				<input
					placeholder="https://github.com/acme/shop"
					value={repository}
					onChange={(e) => setRepository(e.target.value)}
				/>
			</label>
			<p className="muted">
				Results then link to a new issue with the evidence filled in. You review it before it is
				created.
			</p>
			<div className="row">
				<button type="submit">Save</button>
				{note}
			</div>
		</form>
	);
}

export function TokensForm({ projectId }: { projectId: string }) {
	const [days, setDays] = useState(90);
	const [tokens, setTokens] = useState<Array<ApiToken>>([]);
	const [name, setName] = useState("");
	const [created, setCreated] = useState("");
	const [error, setError] = useState("");
	const path = `/projects/${projectId}/tokens`;
	useEffect(() => {
		let current = true;
		call<Array<ApiToken>>(path).then(
			(list) => current && setTokens(list),
			(error_: unknown) => current && setError(errorText(error_)),
		);
		return () => {
			current = false;
		};
	}, [path]);
	async function create(rotate?: ApiToken) {
		setError("");
		try {
			const { token, ...rest } = await call<ApiToken & { token: string }>(path, "POST", {
				name: rotate?.name ?? name,
				days,
				rotate: rotate?.id,
			});
			setTokens([...tokens.filter((t) => t.id !== rotate?.id), rest]);
			setCreated(token);
			setName("");
		} catch (error_) {
			setError(errorText(error_));
		}
	}
	async function remove(id: string) {
		setError("");
		try {
			await call(`${path}/${id}`, "DELETE");
			setTokens(tokens.filter((t) => t.id !== id));
		} catch (error_) {
			setError(errorText(error_));
		}
	}
	return (
		<form
			className="panel"
			onSubmit={(e) => {
				e.preventDefault();
				void create();
			}}
		>
			<h2>Access tokens for CI</h2>
			<p className="muted">
				A token can start outages in this project and read its results. Keep it in your CI
				system&apos;s secrets, as <code>FAILSTAGE_TOKEN</code>.
			</p>
			{created && (
				<div className="stack" style={{ gap: 8 }}>
					<p role="status">Copy the token now. It isn&apos;t shown again.</p>
					<pre>
						<code>{created}</code>
					</pre>
					<div>
						<CopyButton text={created}>Copy token</CopyButton>
					</div>
				</div>
			)}
			{tokens.map((t) => (
				<div key={t.id} className="row">
					<strong>{t.name}</strong>
					<small>
						{t.expiresAt ? "Expires " + new Date(t.expiresAt).toLocaleDateString() : "No expiry"} ·{" "}
						{t.id.slice(0, 8)}
					</small>
					<ConfirmButton
						className="link"
						title={"Rotate " + t.name + "?"}
						text={
							"The old token stops working immediately. The replacement lasts " + days + " days."
						}
						action="Rotate token"
						onConfirm={() => void create(t)}
					>
						Rotate
					</ConfirmButton>
					<span className="muted">
						{t.usedAt === null
							? "Never used"
							: `Last used ${new Date(t.usedAt).toLocaleDateString()}`}
					</span>
					<ConfirmButton
						className="link end"
						title={`Delete the token ${t.name}?`}
						text="Anything that uses it stops working at once."
						action="Delete token"
						onConfirm={() => void remove(t.id)}
					>
						Delete
					</ConfirmButton>
				</div>
			))}
			<label className="field">
				<span>Name</span>
				<input
					required
					placeholder="GitHub Actions"
					value={name}
					onChange={(e) => setName(e.target.value)}
				/>
			</label>
			<div className="row">
				<label>
					Valid for{" "}
					<input
						aria-label="Token lifetime in days"
						type="number"
						min={1}
						max={365}
						value={days}
						onChange={(e) => setDays(Number(e.target.value))}
					/>{" "}
					days
				</label>
				<button type="submit">Create token</button>
				{error && (
					<span className="error" role="alert">
						{error}
					</span>
				)}
			</div>
		</form>
	);
}
