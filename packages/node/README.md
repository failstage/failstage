# @failstage/node

Lets [Failstage](https://github.com/failstage/failstage) outages reach the requests that your Node.js server makes while it renders pages. Server effects apply across tabs that share the staging cookie.

Call `install` once, before the server starts:

```ts
import { install } from "@failstage/node";

install({
	url: "https://failstage.example.com",
	key: "pk_…",
	enabled: process.env.FAILSTAGE === "on",
});
```

In Next.js 15 and later, do that in `instrumentation.ts`:

```ts
export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs") {
		const { install } = await import("@failstage/node");
		install({
			url: "https://failstage.example.com",
			key: "pk_…",
			enabled: process.env.FAILSTAGE === "on",
		});
	}
}
```

Then add `data-server` to the script tag. It lets the script set a cookie, `failstage_session`, which tells your server which outage a visitor is in.

> [!WARNING]
> Use isolated staging only. Set `origin` to the external staging origin behind a proxy. The adapter checks the assignment with Failstage once per incoming request before applying a plan. Without confirmation within a second, requests continue normally. Cookies contain identifiers, so use separate browser profiles for simultaneous server outages. In-flight requests can take up to 60 seconds to finish.

## Caches

A simulated failure must not end up in a cache that others read.

- **Next.js App Router:** requests that fill a shared cache never fail. That covers static and revalidated pages, `"use cache"`, `unstable_cache`, and `fetch` with `revalidate` or `force-cache`. A real outage wouldn't remove cached content either. To test such an endpoint, turn its cache off on staging.
- **Next.js Pages Router:** pages with `getStaticProps` and `revalidate` are **not** protected. If one is refreshed during an outage, everyone sees the failure until the next refresh. Don't choose the endpoints that they use.
- **Other caches in your server,** such as your own or another framework's, aren't protected either. Turn them off for the endpoints you test.
- **Browsers and CDNs:** pages made during an outage get `Cache-Control: private, no-store`. A copy that was stored earlier is shown without asking your server, so nothing fails. If your pages send `max-age` or `s-maxage`, turn that off on staging.

## Limits

- Only `fetch` is covered. `node:http` and libraries built on it, such as Axios with its default adapter, are not.
- Code in an Edge runtime, such as Next.js middleware, is not covered.
- An `Error` response from a proxy or CDN in front of your server isn't simulated.
- Bodies of `Request` objects aren't read, so GraphQL operations are only named if you pass the body to `fetch` as text.
