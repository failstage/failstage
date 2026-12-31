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

To share it, [host it on your own server](https://failstage.com/self-hosting), such as one from Hetzner or DigitalOcean. `compose.https.yaml` adds HTTPS on your own domain, and the guide covers backups, updates and using your own proxy.

The container uses the open source [workerd](https://github.com/cloudflare/workerd) runtime, and needs no Cloudflare account. Its on-disk storage is still marked experimental, so back up the volume.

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

### Keep results for longer

Outage results are deleted after 30 days, like everything else that is recorded. Set `FAILSTAGE_RESULT_DAYS=365` when you deploy, or pass it to Docker with `--build-arg`, to follow how services improve over a longer time. Recorded activity and pictures are still deleted after 30 days.

## Invite people

Failstage is invite only. The administrator signs in with `ADMIN_TOKEN` and invites customers under **Admin**. Each one gets a workspace that other customers can't see, and can invite teammates under **Team**. Viewers can read results and usage. Members can run outages. Owners manage allowed origins, access tokens and project deletion. An owner can make others owners too, and rename the workspace. If a workspace's only owner has left, the administrator can appoint another one under **Admin**.

**Admin** also shows whether people use the app: on which days each person was active, and how often each page was opened, without who opened it. This stays on your server and is deleted after 30 days. If you host Failstage for others, mention it in your privacy policy.

There are no passwords: people sign in with a link that works once. Without email, you copy invitation and sign-in links from the cockpit and send them yourself. Only send a link to the person it is for.

A new workspace can have 3 projects, 5 people, 200 browser sessions online at once, and 200,000 recorded events per project and day. The administrator can change these limits, and suspend or delete a workspace. The administrator's own workspace has no limits.

## How it works

1. **Learn.** The script records page visits, request timings and errors.
2. **Predict.** Choose endpoints. The cockpit shows the affected pages and journeys, with a worst-case blast radius: the share of page visits, out of 100, that could break.
3. **Break.** Choose sessions and a failure: unreachable, HTTP error, slow, never responding, empty, broken JSON, GraphQL error or incomplete data. Different services can fail in different ways at once.
4. **Verify.** Results arrive live: which pages broke, degraded or coped, what the prediction missed, and pictures from before and during.

A page counts as **broken** if it throws a new error or loses half of its text. It counts as **degraded** if it loses 15% of its text, takes more than twice as long (and over a second longer) to be ready, repeats a request three times, doesn't react to a failed action, or doesn't recover within 5 seconds after the outage.

Predictions use earlier results only if the same endpoints failed in the same way. A page that copes with an error may still not cope with a request that never ends.

### See where you stand

The **Resilience** page brings the results together:

- **The map** shows how your pages cope with each kind of failure of each service, and which ones nobody has tried. Choose a gap to prepare that outage. Only outages where one service failed in one way, for all requests, count here. A service is only called resilient after a test that covered at least 80% of the traffic at risk.
- **Critical journeys** are paths that must survive, such as product, cart and checkout. You see every service that can stop them. A scenario in your automated tests fails if a critical journey breaks.
- **Services that fail together**, such as everything in one cloud region, show their combined blast radius.

The **Wiring** page draws which services your pages need, and which critical journeys pass through them. Choose one or more services to see everything their failure would reach, then prepare that outage.

### Outages that unfold

Real incidents change over time. Add stages to an outage, such as slow, then unreachable, then half of the requests failing. They share its time equally, and each page is judged by its worst moment.

### Say what matters

Under **Checks**, list what must hold on a page during an outage, such as “Pay now can be used” or “doesn't show Loading…”. A failed check makes the page broken. If all checks hold, it is degraded at worst, and lost text no longer counts.

Under **Setup**, paste page views from your production analytics, so that scores reflect what customers do instead of what happens on staging.

### Test every change

[`@failstage/playwright`](packages/playwright) runs your Playwright tests during the outages you describe in a file, fails the build when a page gets worse, and comments on the pull request. `npx failstage sweep` uses the same tests to try the failures that nobody has tested yet. It needs an access token, which you create under **Setup**.

### Requests that your server makes

[`@failstage/node`](packages/node) extends outages to `fetch` calls that a Node.js server makes while it renders pages, for example in Next.js.

### Outages end by themselves

Every outage has a time limit that the browser enforces. It also ends if the browser loses contact with the cockpit for 5 seconds, and affected pages show a badge.

### Repeat an outage

History can filter by scenario and branch, compare pinned results, save a plan, or export a Playwright configuration. Reruns require fresh session selection. Coverage counts pages with actual faults. In Services, choose an owner to see in-app regression alerts in this browser.

### What is recorded

Use `data-preview` with `window.__failstage.preview()` to inspect the route and layout locally. Use `data-paused` to disable the browser SDK. Use `data-metrics-only` to skip pictures or `data-exclude="/account*, /checkout"` to exclude selected routes from pictures. Paths and checks may reveal sensitive information. Keep `data-error-messages` off unless you use synthetic data. The optional Node adapter shares a cookie across tabs and must be disabled separately.

| Recorded                                                                      | Excluded from SDK event fields                               |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Page and endpoint paths, with ids replaced by `:id`                           | Query strings, request and response bodies, headers, cookies |
| Names of GraphQL operations, status codes, timings, LCP and CLS               | IP addresses                                                 |
| Error categories by default, filtered messages on request                     | Form field values                                            |
| During outages, layout boxes with bars for text, and whether your checks held | Original page markup and image files                         |

Readable names in URLs can't be told apart from fixed ones. Group them with `data-routes="/products/:slug, /blog/:slug"`. History, outage results and pictures are deleted after 30 days, unless you keep results for longer. Automated tests also record a picture of each page without an outage, using the same layout boxes.

### Limits

- `fetch`, `XMLHttpRequest`, `WebSocket` and `EventSource` are intercepted. `sendBeacon`, service workers and static files are not.
- WebSockets and event streams can be unreachable, slow to connect or never connect. Their messages aren't changed. An event stream that is already open when an outage starts stays open.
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

`npm run packages` builds the npm packages in `packages`. `web/sdk` is the script, `web/cockpit` the interface, `src/worker` the server, and `src/shared` the protocol and scoring. `site` is the public page at failstage.com (`npm run deploy:site`).

### Continuous integration

Every pull request runs all of these, and builds the Docker image. After a merge, `deploy.yml` runs them again, and then waits for approval in the `production` environment before it deploys failstage.com and app.failstage.com. It doesn't run in forks.

To release an npm package, raise its version in `packages/*/package.json` and merge that. `publish.yml` then publishes it after approval in the `npm` environment.

## License

The server and cockpit are under the [GNU Affero General Public License v3.0](LICENSE). If you change them and let others use them over a network, you must offer those people your changed source code. The app links to its source: point `SOURCE_URL` in `web/cockpit/sign-in.tsx` at yours.

The script you add to your own pages is under the [MIT License](web/sdk/LICENSE), so AGPL doesn't reach your app. That covers `web/sdk`, `packages`, and the files in `src/shared` that are marked MIT, which are the only ones built into `sdk.js` and the npm packages.
