import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { LinkInfo, PublicConfig } from "../../src/shared/protocol.ts";
import { call, errorText } from "./api.ts";

/** AGPL asks for this link. If you change Failstage, point it at your version. */
const SOURCE_URL = "https://github.com/failstage/failstage";

export function Brand() {
	return (
		<h1 className="brand">
			<img src="/icon.svg" alt="" width="26" height="26" />
			Failstage
		</h1>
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

/** Terms and privacy appear only if whoever runs this server has set them. */
export function Footer() {
	const config = useConfig();
	const links = [
		["Terms", config?.termsUrl],
		["Privacy policy", config?.privacyUrl],
		["Source code", SOURCE_URL],
	] as const;
	return (
		<footer className="foot">
			{links.map(
				([label, url]) =>
					url && (
						<a key={label} href={url} target="_blank" rel="noreferrer">
							{label}
						</a>
					),
			)}
		</footer>
	);
}

/** The page around everything that works without being signed in. */
function Entrance({ children }: { children: ReactNode }) {
	return (
		<div className="entrance">
			<main>
				<Brand />
				{children}
			</main>
			<Footer />
		</div>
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
			{children}
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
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
			<h2>Sign in as administrator</h2>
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
					<strong className="lead">Check your inbox</strong>
					If <strong>{email}</strong> has an account, a sign-in link is on its way. It expires in 15
					minutes.
				</p>
			) : (
				<>
					<h2>Sign in</h2>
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
		<Entrance>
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
		</Entrance>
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
			<Entrance>
				<div className="panel signin">
					<h2>This link can&apos;t be used</h2>
					<p role="alert">{problem}</p>
					<button type="button" className="primary" onClick={onDone}>
						Go to sign-in
					</button>
				</div>
			</Entrance>
		);
	}
	if (!info) {
		return null;
	}
	const isLogin = link.kind === "login";
	const isNew = !isLogin && info.workspace === null;
	return (
		<Entrance>
			<Card
				onSubmit={async () => {
					await call(isLogin ? "/auth/login" : "/auth/accept", "POST", {
						token: link.token,
						workspaceName,
					});
					onDone();
				}}
			>
				<h2>{isLogin ? "Sign in" : "You're invited"}</h2>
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
					<p className="muted small">
						By accepting, you agree to the{" "}
						<a href={config.termsUrl} target="_blank" rel="noreferrer">
							terms
						</a>
						.
					</p>
				)}
			</Card>
		</Entrance>
	);
}
