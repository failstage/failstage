import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import type {
	Account,
	AuditEntry,
	AdminOverview,
	Limits,
	PendingInvite,
	Team,
	Workspace,
} from "../../src/shared/protocol.ts";
import { call, errorText } from "./api.ts";
import { ConfirmButton } from "./menu.tsx";
import { CopyButton } from "./parts.tsx";
import { AppUsageView, lastActive } from "./app-usage.tsx";

/** Loads a list, and runs changes that reload it afterwards. */
function useList<T>(path: string) {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState("");
	const load = useCallback(async () => setData(await call<T>(path)), [path]);
	useEffect(() => {
		// eslint-disable-next-line react/set-state-in-effect -- State changes only after the request.
		load().catch((error_: unknown) => setError(errorText(error_)));
	}, [load]);
	const change = async (action: () => Promise<unknown>) => {
		setError("");
		try {
			await action();
			await load();
			return true;
		} catch (error_) {
			setError(errorText(error_));
			return false;
		}
	};
	return { data, error, change };
}

function CopyLink({ link, about }: { link: string; about: string }) {
	return (
		<div className="stack" style={{ gap: 8 }} role="status">
			<p>{about}</p>
			<pre>
				<code>{link}</code>
			</pre>
			<div>
				<CopyButton text={link}>Copy link</CopyButton>
			</div>
		</div>
	);
}

function InviteForm({
	path,
	button,
	change,
}: {
	path: string;
	button: string;
	change: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
	const [viewer, setViewer] = useState(false);
	const [email, setEmail] = useState("");
	const [result, setResult] = useState<{
		to: string;
		emailed: boolean;
		link: string | null;
	} | null>(null);
	async function submit(event: FormEvent) {
		event.preventDefault();
		setResult(null);
		const ok = await change(async () => {
			const sent = await call<{ emailed: boolean; link: string | null }>(path, "POST", {
				email,
				viewer,
			});
			setResult({ to: email, ...sent });
		});
		if (ok) {
			setEmail("");
		}
	}
	return (
		<>
			<form className="row" onSubmit={submit}>
				<input
					type="email"
					required
					aria-label="Email address to invite"
					placeholder="name@example.com"
					style={{ width: 280 }}
					value={email}
					onChange={(e) => setEmail(e.target.value)}
				/>
				{path.startsWith("/workspaces/") && (
					<label className="check">
						<input type="checkbox" checked={viewer} onChange={() => setViewer(!viewer)} />
						Read-only viewer
					</label>
				)}
				<button type="submit" className="primary">
					{button}
				</button>
				{result?.emailed && <span role="status">Invitation emailed to {result.to}.</span>}
			</form>
			{result?.link && (
				<CopyLink
					link={result.link}
					about={
						result.emailed
							? "You can also send this link yourself."
							: `No email was sent. Send this link to ${result.to} yourself. It works once, for 7 days.`
					}
				/>
			)}
		</>
	);
}

function Invites({
	invites,
	onCancel,
}: {
	invites: Array<PendingInvite>;
	onCancel: (id: string) => void;
}) {
	return invites.map((invite) => (
		<tr key={invite.id}>
			<td>{invite.email}</td>
			<td className="muted">
				{invite.viewer ? "Viewer invited" : "Invited"}, expires{" "}
				{new Date(invite.expiresAt).toLocaleDateString()}
			</td>
			<td className="num">
				<button type="button" className="link" onClick={() => onCancel(invite.id)}>
					Cancel
				</button>
			</td>
		</tr>
	));
}

function RenameForm({
	workspace,
	onRenamed,
}: {
	workspace: Workspace;
	onRenamed: () => Promise<void>;
}) {
	const [name, setName] = useState(workspace.name);
	const [message, setMessage] = useState("");
	const [error, setError] = useState("");
	async function save(event: FormEvent) {
		event.preventDefault();
		setMessage("");
		setError("");
		try {
			await call(`/workspaces/${workspace.id}`, "PUT", { name });
			await onRenamed();
			setMessage("Saved.");
		} catch (error_) {
			setError(errorText(error_));
		}
	}
	return (
		<form className="panel people" onSubmit={save}>
			<h2>Workspace name</h2>
			<p className="muted">
				Shown to everyone in this workspace, and to people you invite. Your company or team works
				well.
			</p>
			<div className="row">
				<input
					required
					maxLength={60}
					aria-label="Workspace name"
					style={{ width: 280 }}
					value={name}
					onChange={(e) => setName(e.target.value)}
				/>
				<button type="submit">Rename</button>
				{message && <span role="status">{message}</span>}
			</div>
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
		</form>
	);
}

export function TeamView({
	workspace,
	account,
	onRenamed,
}: {
	workspace: Workspace;
	account: Account;
	onRenamed: () => Promise<void>;
}) {
	const base = `/workspaces/${workspace.id}`;
	const { data, error, change } = useList<Team>(`${base}/team`);
	const isOwner = workspace.role === "owner";
	const people = (
		<section className="panel people" aria-label="Team members">
			<header>
				<h2>People in {workspace.name}</h2>
				{workspace.limits.members !== null && (
					<span className="muted">Up to {workspace.limits.members}, including invitations</span>
				)}
			</header>
			<table>
				<tbody>
					{data?.members.map((m) => (
						<tr key={m.userId}>
							<td>{m.email || "Administrator"}</td>
							<td className="muted">
								{m.role === "viewer" ? "Viewer" : m.role === "owner" ? "Owner" : "Member"}
							</td>
							<td className="num">
								{isOwner && m.userId !== account.userId && m.email && (
									<div className="row" style={{ justifyContent: "flex-end", gap: 16 }}>
										{m.role !== "owner" && (
											<button
												type="button"
												className="link"
												onClick={() =>
													void change(() =>
														call(base + "/members/" + m.userId, "PUT", {
															role: m.role === "viewer" ? "member" : "viewer",
														}),
													)
												}
											>
												{m.role === "viewer" ? "Make member" : "Make viewer"}
											</button>
										)}
										<ConfirmButton
											className="link"
											title={
												m.role === "owner"
													? `Make ${m.email} a member?`
													: `Make ${m.email} an owner?`
											}
											text={
												m.role === "owner"
													? "They can no longer invite or remove people, or delete projects."
													: "They can invite and remove people, including you, and delete projects."
											}
											action={m.role === "owner" ? "Make member" : "Make owner"}
											onConfirm={() =>
												void change(() =>
													call(`${base}/members/${m.userId}`, "PUT", {
														role: m.role === "owner" ? "member" : "owner",
													}),
												)
											}
										>
											{m.role === "owner" ? "Make member" : "Make owner"}
										</ConfirmButton>

										{m.role !== "owner" && (
											<button
												type="button"
												className="link"
												onClick={() =>
													void change(() =>
														call(base + "/members/" + m.userId, "PUT", {
															role: m.role === "viewer" ? "member" : "viewer",
														}),
													)
												}
											>
												{m.role === "viewer" ? "Make member" : "Make viewer"}
											</button>
										)}
										<ConfirmButton
											className="link"
											title={`Remove ${m.email}?`}
											text={`They lose access to ${workspace.name} right away. You can invite them again.`}
											action="Remove"
											onConfirm={() =>
												void change(() => call(`${base}/members/${m.userId}`, "DELETE"))
											}
										>
											Remove
										</ConfirmButton>
									</div>
								)}
							</td>
						</tr>
					))}
					{isOwner && data && (
						<Invites
							invites={data.invites}
							onCancel={(id) => void change(() => call(`${base}/invites/${id}`, "DELETE"))}
						/>
					)}
				</tbody>
			</table>
			{isOwner ? (
				<>
					<p className="muted">
						People you invite here join {workspace.name} and can use all its projects.
						{account.isAdmin && " To give a customer their own workspace, invite them under Admin."}
					</p>
					<InviteForm path={`${base}/invites`} button="Invite teammate" change={change} />
				</>
			) : (
				<p className="muted">Only an owner can invite people.</p>
			)}
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
	return (
		<div className="stack">
			{people}
			{isOwner && <Audit base={base} members={data?.members ?? []} />}
			{isOwner && <RenameForm workspace={workspace} onRenamed={onRenamed} />}
		</div>
	);
}

function Audit({ base, members }: { base: string; members: Team["members"] }) {
	const { data, error, change } = useList<Array<AuditEntry>>(base + "/audit");
	const name = (id: string) => members.find((m) => m.userId === id)?.email || id;
	return (
		<section className="panel">
			<header>
				<h2>Activity log</h2>
				<button className="link" type="button" onClick={() => void change(async () => {})}>
					Refresh
				</button>
			</header>
			<p className="muted">Last 200 workspace and project changes within 30 days.</p>
			{error && <p role="alert">{error}</p>}
			<div className="scroll">
				<table>
					<thead>
						<tr>
							<th>When</th>
							<th>Who</th>
							<th>Action</th>
							<th>Details</th>
						</tr>
					</thead>
					<tbody>
						{data?.map((e, i) => (
							<tr key={e.at + "-" + i}>
								<td>{new Date(e.at).toLocaleString()}</td>
								<td>{name(e.actor)}</td>
								<td>{e.action}</td>
								<td>{name(e.detail)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</section>
	);
}
const LIMITS: Array<[keyof Limits, string]> = [
	["projects", "Projects"],
	["members", "People"],
	["sessions", "Sessions online at once"],
	["events", "Events per project and day"],
];

type AdminWorkspace = AdminOverview["workspaces"][number];

function WorkspaceRow({
	workspace,
	active,
	change,
}: {
	workspace: AdminWorkspace;
	/** When anyone in it last used the app. */
	active: string;
	change: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
	const [open, setOpen] = useState(false);
	const [limits, setLimits] = useState(workspace.limits);
	const [link, setLink] = useState<{ email: string; link: string } | null>(null);
	const path = `/admin/workspaces/${workspace.id}`;
	const isMain = workspace.id === "main";
	const save = (suspended: boolean) => change(() => call(path, "PUT", { limits, suspended }));
	return (
		<>
			<tr>
				<td>
					<strong>{workspace.name}</strong>
					{workspace.suspended && <span className="error"> Suspended</span>}
				</td>
				<td>{workspace.members.map((m) => m.email || "Administrator").join(", ")}</td>
				<td className="num">{workspace.projects}</td>
				<td>{active}</td>
				<td className="num">
					<button
						type="button"
						className="link"
						aria-expanded={open}
						onClick={() => setOpen(!open)}
					>
						{open ? "Close" : "Manage"}
					</button>
				</td>
			</tr>
			{open && (
				<tr>
					<td colSpan={5}>
						<form
							className="stack"
							style={{ gap: 12, paddingBottom: 12 }}
							onSubmit={(event) => {
								event.preventDefault();
								void save(workspace.suspended);
							}}
						>
							<div className="limits">
								{LIMITS.map(([key, label]) => (
									<label key={key} className="field">
										<span>{label}</span>
										<input
											type="number"
											min={0}
											placeholder="No limit"
											value={limits[key] ?? ""}
											onChange={(e) =>
												setLimits({
													...limits,
													[key]: e.target.value === "" ? null : Number(e.target.value),
												})
											}
										/>
									</label>
								))}
							</div>
							<div className="row">
								<button type="submit">Save limits</button>
								{!isMain && (
									<>
										<button type="button" onClick={() => void save(!workspace.suspended)}>
											{workspace.suspended ? "Lift suspension" : "Suspend"}
										</button>
										<ConfirmButton
											className="danger-quiet end"
											title={`Delete ${workspace.name}?`}
											text="Its projects and all their history are deleted too, and its people lose access. This can't be undone."
											action="Delete workspace"
											onConfirm={() => void change(() => call(path, "DELETE"))}
										>
											Delete workspace
										</ConfirmButton>
									</>
								)}
							</div>
							{workspace.members
								.filter((m) => m.email)
								.map((m) => (
									<div key={m.userId} className="row">
										<button
											type="button"
											className="link"
											onClick={() =>
												void change(async () => {
													const made = await call<{ link: string }>(
														`/admin/users/${m.userId}/link`,
														"POST",
														{},
													);
													setLink({ email: m.email, link: made.link });
												})
											}
										>
											Create sign-in link for {m.email}
										</button>
										{m.role !== "owner" && (
											<ConfirmButton
												className="link"
												title={`Make ${m.email} an owner?`}
												text={`They can invite and remove people in ${workspace.name}, and delete its projects. Only do this if the workspace asked for it.`}
												action="Make owner"
												onConfirm={() =>
													void change(() => call(`${path}/owner`, "PUT", { userId: m.userId }))
												}
											>
												Make owner
											</ConfirmButton>
										)}
									</div>
								))}
							{link && (
								<CopyLink
									link={link.link}
									about={`Send this only to ${link.email}. It works once, for 15 minutes.`}
								/>
							)}
						</form>
					</td>
				</tr>
			)}
		</>
	);
}

export function AdminView() {
	const { data, error, change } = useList<AdminOverview>("/admin");
	return (
		<div className="stack people">
			<section className="panel">
				<header>
					<h2>Invite a customer</h2>
					<span className="muted">
						They get their own workspace, separate from everyone else&apos;s
					</span>
				</header>
				<InviteForm path="/admin/invites" button="Send invitation" change={change} />
				{data && data.invites.length > 0 && (
					<table>
						<tbody>
							<Invites
								invites={data.invites}
								onCancel={(id) => void change(() => call(`/admin/invites/${id}`, "DELETE"))}
							/>
						</tbody>
					</table>
				)}
				{error && (
					<p className="error" role="alert">
						{error}
					</p>
				)}
			</section>
			{data && <AppUsageView usage={data.usage} />}
			<section className="panel">
				<h2>Workspaces</h2>
				<div className="scroll">
					<table>
						<thead>
							<tr>
								<th>Name</th>
								<th>People</th>
								<th className="num">Projects</th>
								<th>Last active</th>
								<th />
							</tr>
						</thead>
						<tbody>
							{data?.workspaces.map((w) => (
								<WorkspaceRow
									key={w.id}
									workspace={w}
									active={lastActive(
										data.usage,
										data.usage.people.filter((p) => p.workspaceId === w.id),
									)}
									change={change}
								/>
							))}
						</tbody>
					</table>
				</div>
			</section>
		</div>
	);
}
