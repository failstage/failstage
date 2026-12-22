# Failstage

See what your web app does when the services behind it fail, before your users do.

Add one script tag to a page. Failstage learns which pages call which endpoints, predicts what an outage would break, and lets you cause that outage live in the browser sessions you choose. No service is touched: failures happen inside those browsers.

```html
<script src="https://failstage.example.com/sdk.js" data-key="pk_…"></script>
```

> [!WARNING]
> This is an early version, meant for staging. Leave production out of a project's allowed origins.

## Host it yourself

### Docker

```sh
echo "ADMIN_TOKEN=$(openssl rand -hex 16)" > .env
docker compose up -d
```

Open http://localhost:8787, sign in with the token from `.env`, and create a project. That token makes you the administrator. Data is stored in the `data` volume.

To share it, put a reverse proxy with HTTPS in front. It must pass WebSockets through and keep the original `Host` header. A page served over HTTPS can only load the script over HTTPS. The container uses the open source [workerd](https://github.com/cloudflare/workerd) runtime, and needs no Cloudflare account. Its on-disk storage is still marked experimental, so back up the volume.

### Cloudflare

```sh
npm ci
npx cf auth login
cp .dev.vars.example .env.production.local   # then set your own ADMIN_TOKEN
FAILSTAGE_DOMAIN=failstage.example.com npm run deploy -- --secrets-file .env.production.local
```

`FAILSTAGE_DOMAIN` is optional and must belong to a domain in your Cloudflare account. Set it on every deploy.

To have invitations and sign-in links emailed, [set up the domain for Cloudflare Email Sending](https://developers.cloudflare.com/email-service/) and also set `FAILSTAGE_EMAIL_FROM=hello@example.com` on every deploy. Emailing people outside your Cloudflare account needs the Workers Paid plan.

Set `FAILSTAGE_TERMS_URL` and `FAILSTAGE_PRIVACY_URL` in the same way to link your own terms and privacy policy where people sign in.

## Invite people

Failstage is invite only. The administrator signs in with `ADMIN_TOKEN` and invites customers under **Admin**. Each one gets a workspace that other customers can't see, and can invite teammates under **Team**.

There are no passwords: people sign in with a link that works once. Without email, you copy invitation and sign-in links from the cockpit and send them yourself. Only send a link to the person it is for.

A new workspace can have 3 projects, 5 people, 200 browser sessions online at once, and 200,000 recorded events per project and day. The administrator can change these limits, and suspend or delete a workspace. The administrator's own workspace has no limits.

## How it works

1. **Learn.** The script records page visits, request timings and errors.
2. **Predict.** Choose endpoints. The cockpit shows the affected pages and journeys, with a worst-case blast radius: the share of page visits, out of 100, that could break.
3. **Break.** Choose sessions and a failure: unreachable, HTTP error, slow, never responding, empty, broken JSON or incomplete data.
4. **Verify.** Results arrive live: which pages broke, degraded or coped, what the prediction missed, and pictures from before and during.

A page counts as **broken** if it throws a new error or loses half of its text. It counts as **degraded** if it loses 15% of its text, takes more than twice as long (and over a second longer) to be ready, or repeats a request three times.

### Outages end by themselves

Every outage has a time limit that the browser enforces. It also ends if the browser loses contact with the cockpit for 5 seconds, and affected pages show a badge.

### What is recorded

| Recorded                                                         | Never sent                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------ |
| Page and endpoint paths, with ids replaced by `:id`              | Query strings, request and response bodies, headers, cookies |
| Status codes, timings, LCP and CLS                               | IP addresses                                                 |
| Error names and messages, without quoted values and numbers      | What people type                                             |
| During outages, page pictures with all letters and digits masked | Images, links, and the original text                         |

Readable names in URLs can't be told apart from fixed ones. Group them with `data-routes="/products/:slug, /blog/:slug"`. History, outage results and pictures are deleted after 30 days.

### Limits

- Only `fetch` and `XMLHttpRequest` are intercepted. Requests made by your server, WebSockets, `EventSource`, `sendBeacon`, service workers and static files are not.
- The project key is public, as in any browser analytics tool. It can add data, but it can't start outages or read anything.
- The administrator doesn't see customers' projects in the cockpit, but whoever runs the server can read its database.

## Develop

```sh
npm ci
cp .dev.vars.example .dev.vars   # set ADMIN_TOKEN to at least 16 characters
npm run dev
```

Open the cockpit, then the demo shop at `/demo/`. The shop handles some failures well and others badly.

| Command             | What it does                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| `npm run check`     | Formatting, lint and types                                                                               |
| `npm test -- --run` | Unit and Worker tests                                                                                    |
| `npm run e2e`       | Browser tests against the self-hosted build (first run `npx playwright install chromium-headless-shell`) |

`web/sdk` is the script, `web/cockpit` the interface, `src/worker` the server, and `src/shared` the protocol and scoring. `site` is the public page at failstage.com (`npm run deploy:site`).

## License

The server and cockpit are under the [GNU Affero General Public License v3.0](LICENSE). If you change them and let others use them over a network, you must offer those people your changed source code. The app links to its source: point `SOURCE_URL` in `web/cockpit/sign-in.tsx` at yours.

The script you add to your own pages is under the [MIT License](web/sdk/LICENSE), so AGPL doesn't reach your app. That covers `web/sdk`, `src/shared/protocol.ts` and `src/shared/paths.ts`, which are the only files built into `sdk.js`.
