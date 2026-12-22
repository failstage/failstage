import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { LinkInfo, PublicConfig } from "../../src/shared/protocol.ts";
import { call, errorText } from "./api.ts";

/** AGPL asks for this link. If you change Failstage, point it at your version. */
const SOURCE_URL = "https://github.com/failstage/failstage";

export function SourceLink() {
	return (
		<a className="muted" href={SOURCE_URL} target="_blank" rel="noreferrer">
			Source code
		</a>
	);
}

const NO_CONFIG: PublicConfig = { email: false, termsUrl: null, privacyUrl: null };

function useConfig(): PublicConfig | null {
	const [config, setConfig] = useState<PublicConfig | null>(null);
	useEffect(() => {
		call<PublicConfig>("/config").then(setConfig, () => setConfig(NO_CONFIG));
	}, []);
	return config;
}

/** Shown only if whoever runs this server has set these links. */
function Legal({ config }: { config: PublicConfig | null }) {
	return (
		<>
			{config?.termsUrl && (
				<a href={config.termsUrl} target="_blank" rel="noreferrer">
					Terms
				</a>
			)}
			{config?.privacyUrl && (
				<a href={config.privacyUrl} target="_blank" rel="noreferrer">
					Privacy policy
				</a>
			)}
		</>
	);
}

function Card({ onSubmit, children }: { onSubmit: () => Promise<void>; children: ReactNode }) {
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	async function submit(event: FormEvent) {
		event.preventDefault();
		setBusy(true);
		setError("");
		try {
			await onSubmit();
		} catch (error_) {
			setError(errorText(error_));
		}
		setBusy(false);
	}
	return (
		<form className="panel signin" onSubmit={submit} aria-busy={busy}>
			<h1>Failstage</h1>
			{children}
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			<SourceLink />
		</form>
	);
}

function AdminForm({ onDone }: { onDone: () => void }) {
	const [token, setToken] = useState("");
	return (
		<Card
			onSubmit={async () => {
				await call("/auth/admin", "POST", { token });
				onDone();
			}}
		>
			<label className="field">
				<span>Administrator access token</span>
				<input
					type="password"
					autoComplete="current-password"
					required
					value={token}
					onChange={(e) => setToken(e.target.value)}
				/>
			</label>
			<button type="submit" className="primary">
				Sign in
			</button>
		</Card>
	);
}

function EmailForm() {
	const [email, setEmail] = useState("");
	const [sent, setSent] = useState(false);
	return (
		<Card
			onSubmit={async () => {
				await call("/auth/link", "POST", { email });
				setSent(true);
			}}
		>
			{sent ? (
				<p role="status">
					If <strong>{email}</strong> has an account, a sign-in link is on its way. It expires in 15
					minutes.
				</p>
			) : (
				<>
					<label className="field">
						<span>Email</span>
						<input
							type="email"
							autoComplete="email"
							required
							value={email}
							onChange={(e) => setEmail(e.target.value)}
						/>
					</label>
					<button type="submit" className="primary">
						Email me a sign-in link
					</button>
					<p className="muted">Failstage is invite only. Your invitation creates your account.</p>
				</>
			)}
		</Card>
	);
}

export function SignIn({ onDone }: { onDone: () => void }) {
	const config = useConfig();
	const [asAdmin, setAsAdmin] = useState(false);
	if (config === null) {
		return null;
	}
	const { email } = config;
	return (
		<>
			{email && !asAdmin ? <EmailForm /> : <AdminForm onDone={onDone} />}
			<p className="below">
				{email ? (
					<button type="button" className="link" onClick={() => setAsAdmin(!asAdmin)}>
						{asAdmin ? "Sign in with email" : "Sign in as administrator"}
					</button>
				) : (
					<span className="muted">Not the administrator? Ask them for a sign-in link.</span>
				)}
			</p>
			<p className="below row legal">
				<Legal config={config} />
			</p>
		</>
	);
}

export interface OpenedLink {
	kind: "login" | "invite";
	token: string;
}

/** Reads a sign-in or invitation link, and removes its token from the address. */
export function takeLink(): OpenedLink | null {
	const match = /^#(login|invite)=([0-9a-f]+)$/.exec(location.hash);
	if (!match) {
		return null;
	}
	history.replaceState(null, "", "/");
	return { kind: match[1] === "login" ? "login" : "invite", token: match[2] };
}

/**
 * Asks before using a link. Email scanners open links too, and would otherwise
 * use them up. It also shows which account the link belongs to.
 */
export function OpenLink({ link, onDone }: { link: OpenedLink; onDone: () => void }) {
	const [info, setInfo] = useState<LinkInfo | null>(null);
	const [problem, setProblem] = useState("");
	const [workspaceName, setWorkspaceName] = useState("");
	const config = useConfig();
	useEffect(() => {
		call<LinkInfo>("/auth/inspect", "POST", link).then(setInfo, (error: unknown) =>
			setProblem(errorText(error)),
		);
	}, [link]);
	if (problem) {
		return (
			<div className="panel signin">
				<h1>Failstage</h1>
				<p role="alert">{problem}</p>
				<button type="button" onClick={onDone}>
					Go to Failstage
				</button>
			</div>
		);
	}
	if (!info) {
		return null;
	}
	const isLogin = link.kind === "login";
	const isNew = !isLogin && info.workspace === null;
	return (
		<Card
			onSubmit={async () => {
				await call(isLogin ? "/auth/login" : "/auth/accept", "POST", {
					token: link.token,
					workspaceName,
				});
				onDone();
			}}
		>
			<p>
				{isLogin && "Sign in as "}
				{isNew && "Create a workspace for "}
				{!isLogin && !isNew && `Join ${info.workspace} as `}
				<strong>{info.email}</strong>.
			</p>
			{isNew && (
				<label className="field">
					<span>Workspace name</span>
					<input
						required
						maxLength={60}
						placeholder="Your company or team"
						value={workspaceName}
						onChange={(e) => setWorkspaceName(e.target.value)}
					/>
				</label>
			)}
			<button type="submit" className="primary">
				{isLogin ? "Sign in" : "Accept invitation"}
			</button>
			{!isLogin && config?.termsUrl && (
				<p className="muted">By accepting, you agree to the terms.</p>
			)}
			<div className="row">
				<Legal config={config} />
			</div>
		</Card>
	);
}
