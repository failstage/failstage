const COOKIE = "failstage";
const LIFETIME = 12 * 3600;
const encoder = new TextEncoder();

/** Compares in constant time, so timing reveals nothing about the secret. */
async function equal(a: string, b: string): Promise<boolean> {
	const [x, y] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(a)),
		crypto.subtle.digest("SHA-256", encoder.encode(b)),
	]);
	return crypto.subtle.timingSafeEqual(x, y);
}

async function sign(secret: string, value: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
	return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Returns a session cookie, or null if the token is wrong. */
export async function signIn(
	request: Request,
	token: string,
	secret: string,
): Promise<string | null> {
	// Without a strong secret, nobody gets in.
	if (secret.length < 16 || !(await equal(token, secret))) {
		return null;
	}
	const expires = String(Math.floor(Date.now() / 1000) + LIFETIME);
	const https =
		new URL(request.url).protocol === "https:" ||
		request.headers.get("x-forwarded-proto") === "https";
	const secure = https ? "; Secure" : "";
	const value = `${expires}.${await sign(secret, expires)}`;
	return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${LIFETIME}${secure}`;
}

export async function isSignedIn(request: Request, secret: string): Promise<boolean> {
	if (secret.length < 16) {
		return false;
	}
	const cookie = (request.headers.get("cookie") ?? "")
		.split(/;\s*/)
		.find((entry) => entry.startsWith(`${COOKIE}=`));
	const [expires, signature] = cookie?.slice(COOKIE.length + 1).split(".") ?? [];
	if (!expires || !signature || Number(expires) < Date.now() / 1000) {
		return false;
	}
	return equal(signature, await sign(secret, expires));
}
