# Failstage releases

Versions here refer to the app. The Node and Playwright packages have their own versions.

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
