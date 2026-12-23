const COOKIE = "failstage";
export const SESSION_DAYS = 30;
const encoder = new TextEncoder();

function toHex(bytes: ArrayBuffer | Uint8Array): string {
	return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function newToken(): string {
	return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

/** Only hashes are stored, so a leaked database contains no usable links. */
export async function hashToken(token: string): Promise<string> {
	return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(token)));
}

/** From .dev.vars.example, so everyone knows it. */
const EXAMPLE_TOKEN = "replace-with-a-long-random-value";

/** Compares in constant time, so timing reveals nothing about the secret. */
export async function isAdminToken(token: string, secret: string): Promise<boolean> {
	const [x, y] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(token)),
		crypto.subtle.digest("SHA-256", encoder.encode(secret)),
	]);
	// Without a strong secret, nobody gets in.
	return secret.length >= 16 && secret !== EXAMPLE_TOKEN && crypto.subtle.timingSafeEqual(x, y);
}

/** Whether the visitor uses HTTPS, also when a proxy in front handles it. */
export function isHttps(request: Request): boolean {
	return (
		new URL(request.url).protocol === "https:" ||
		request.headers.get("x-forwarded-proto") === "https"
	);
}

export function sessionCookie(request: Request, token: string): string {
	const https = isHttps(request);
	const age = token ? SESSION_DAYS * 86_400 : 0;
	return `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${https ? "; Secure" : ""}`;
}

export async function readSession(request: Request): Promise<string | null> {
	const token = (request.headers.get("cookie") ?? "")
		.split(/;\s*/)
		.find((entry) => entry.startsWith(`${COOKIE}=`))
		?.slice(COOKIE.length + 1);
	return token ? hashToken(token) : null;
}
