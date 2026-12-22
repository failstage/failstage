import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { defineConfig } from "@playwright/test";

const PORT = 5199;

mkdirSync(".cloudflare/e2e", { recursive: true });

/** Lets a server started with `npm run dev` be tested too, through BASE_URL. */
const saved = existsSync(".dev.vars") ? readFileSync(".dev.vars", "utf8") : "";
export const TOKEN = /ADMIN_TOKEN="?([^"\n]+)/.exec(saved)?.[1] ?? "e2e-token-0123456789abcdef";

/** Set BASE_URL to test a server that is already running, such as Docker. */
const external = process.env["BASE_URL"];
const baseURL = external ?? `http://127.0.0.1:${PORT}`;

export default defineConfig({
	testDir: "e2e",
	timeout: 60_000,
	fullyParallel: true,
	workers: 3,
	use: { baseURL, viewport: { width: 1440, height: 1000 } },
	...(external
		? null
		: {
				webServer: {
					command: `npm run build -- --mode test && exec node_modules/.bin/workerd serve --experimental -s http=127.0.0.1:${PORT} --data-dir .cloudflare/e2e .`,
					url: baseURL,
					timeout: 60_000,
					env: { ADMIN_TOKEN: TOKEN },
				},
			}),
});
