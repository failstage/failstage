# Failstage releases

Versions here refer to the app. The Node and Playwright packages have their own versions.

## Unreleased

- Show under Admin whether people use the app: who was active on which days, and how often each page is opened. The server counts this itself, without any other service, and deletes it after 30 days.

## 0.6.1

- Update the landing page and guides for coverage, replay and privacy. Support a canonical domain behind an existing proxy. Verify backup restoration, authentication and outage expiry with disposable Docker volumes in CI.

## 0.6.0

- Pin the development dependency ws to 8.23.4 following the December security advisories.
- Stop one outage independently or stop all. Filter and page through history, pin a comparison, and open older results by ID.
- Save plans, choose fresh sessions for a rerun or copy a validated Playwright configuration. Opt into in-app service regression alerts.
- Prepare @failstage/playwright and @failstage/node 0.3.0 for the coverage and assignment changes.

## 0.5.0

- Replace captured DOM and CSS with layout boxes and text bars. Add local preview, pause, metrics-only mode, picture exclusions and project picture deletion. Error messages require opt-in.
- Scope browser checks by route. Expire faults on silent connections and verify Node assignments against the live project before applying them.
- Show storage, cleanup and last Node report in Setup. Upgrade the Node adapter and SDK together.

## 0.4.0

- Invite read-only viewers and review workspace activity under Team.
- Restrict origin and token management to owners. New tokens expire after 90 days by default and can be rotated.
- Enforce body and socket limits and renew live access at least every 15 minutes. Revoke streams after origin or authorization changes.

## 0.3.0

- Separate visit coverage from actual route, endpoint and stage hits. Report missing checks and incomplete journeys.
- Isolate CI baseline pictures by run, clean orphaned snapshots and index baseline lookups.
- Scope Playwright initialization to staging origins, remove tokens from child environments and report inconclusive results.

## 0.2.1

- Updated Vite+ to 1.12.0 and its matching core.
- Pull requests now check development and production dependencies for high and critical npm advisories.
