import type { BrowserContext, test as base } from "@playwright/test";

export { expect } from "@playwright/test";

/** Playwright's own `test`, whose pages join the outage that `failstage run` started. */
export const test: typeof base;

/** For contexts that a test creates by itself with `browser.newContext()`. */
export function joinOutage(context: BrowserContext, baseURL?: string): Promise<() => Promise<void>>;
