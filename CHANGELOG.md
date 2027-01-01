# Failstage releases

Versions here refer to the app. The Node and Playwright packages have their own versions.

## 0.9.0

- The hosted app and website can now check optional feature flags. No feature is enabled by default. Self-hosted installations need no service binding or upgrade steps.

## 0.8.0

- The hosted app counts completed signups and successful project creations. It sends only the action name, honors Do Not Track and Global Privacy Control on incoming requests, and keeps working if counting fails. Self-hosted builds have no reporting binding and need no changes.

## 0.7.3

- The public site counts approved page labels and recent views. The privacy notice describes these counts and the planned hosted app totals. Self-hosted installations need no changes.

## 0.7.2

- The public site now sends the same anonymous counts to collect.analytics.tools.scalable.dk. The privacy notice and security policy use the new address. Self-hosted installations need no changes.

## 0.7.1

- The public site counts visits with Scalable Analytics instead of Cloudflare Web Analytics. It keeps daily totals for 90 days, sets no cookies and respects Global Privacy Control and Do Not Track. The privacy policy explains what is sent. The app and self-hosted copies are unchanged.

## 0.7.0

- Admin now shows each person’s active days and aggregate page views. Page counts do not identify visitors. The server deletes usage data after 30 days. If you host Failstage for others, update your privacy policy.
- Add repository instructions for semantic versioning, changelogs, verification and release PRs.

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
