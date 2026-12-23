// SPDX-License-Identifier: MIT
import type { InstallOptions } from "./types.d.ts";

/**
 * Next.js also loads instrumentation.ts for its Edge runtime, which has no
 * node:http. Without this file, that would break every page behind middleware.
 */
export function install(_: InstallOptions): () => void {
	return () => {};
}
