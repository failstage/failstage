import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { LinkInfo, PublicConfig } from "../../src/shared/protocol.ts";
import { call, errorText } from "./api.ts";

/** AGPL asks for this link. If you change Failstage, point it at your version. */
const SOURCE_URL = "https://github.com/failstage/failstage";

const ICON_LINKS = [
	{
		label: "Source code on GitHub",
		url: SOURCE_URL,
		size: 16,
		path: "M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z",
	},
	{
		label: "Packages on npm",
		url: "https://www.npmjs.com/org/failstage",
		size: 24,
		path: "M1.763 0C.786 0 0 .786 0 1.763v20.474C0 23.214.786 24 1.763 24h20.474c.977 0 1.763-.786 1.763-1.763V1.763C24 .786 23.214 0 22.237 0zM5.13 5.323l13.837.019-.009 13.836h-3.464l.01-10.382h-3.456L12.04 19.17H5.113z",
	},
];

export function Logo() {
	return <img src="/icon.svg" alt="" width="28" height="28" />;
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
		["Docs", "https://failstage.com/docs"],
		["Terms", config?.termsUrl],
		["Privacy policy", config?.privacyUrl],
	] as const;
	return (
		<footer className="foot">
			<small>&copy; 2026 Failstage</small>
			{links.map(
				([label, url]) =>
					url && (
						<a key={label} href={url} target="_blank" rel="noreferrer">
							{label}
						</a>
					),
			)}
			<div className="icons">
				{ICON_LINKS.map(({ label, url, size, path }) => (
					<a
						key={label}
						href={url}
						target="_blank"
						rel="noreferrer"
						aria-label={label}
						title={label}
					>
						<svg viewBox={`0 0 ${size} ${size}`} width="17" height="17" aria-hidden="true">
							<path d={path} />
						</svg>
					</a>
				))}
			</div>
		</footer>
	);
}

/** The page around everything that works without being signed in. */
function Entrance({ children }: { children: ReactNode }) {
	return (
		<div className="entrance">
			<main>
				<h1 className="brand">
					<Logo />
					Failstage
				</h1>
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
