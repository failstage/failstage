# @failstage/node

Lets [Failstage](https://github.com/failstage/failstage) outages reach the requests that your Node.js server makes while it renders pages. Only browser sessions that are part of an outage are affected.

Call `install` once, before the server starts. In Next.js, that is `register()` in `instrumentation.ts`.

```ts
import { install } from "@failstage/node";

install({
	url: "https://failstage.example.com",
	key: "pk_…",
	enabled: process.env.FAILSTAGE === "on",
});
```

Then add `data-server` to the script tag. It lets the script set a cookie, `failstage_session`, which tells your server which outage a visitor is in.

> [!WARNING]
> Turn it on for staging only. Anyone can write that cookie, and so make requests of their own fail or wait for up to 60 seconds.

## Limits

- Only `fetch` is covered. `node:http` and libraries built on it, such as Axios with its default adapter, are not.
- Pages rendered during an outage get `Cache-Control: private, no-store`. Your framework's own data cache doesn't know about outages, so turn it off for the endpoints you test. Otherwise a fake response could be stored and shown to others.
- An `Error` response from a proxy or CDN in front of your server isn't simulated.
- Bodies of `Request` objects aren't read, so GraphQL operations are only named if you pass the body to `fetch` as text.
