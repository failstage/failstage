# Working on Failstage

## Version every release

Assign a semantic version as part of implementation. Do this even when the user
doesn't mention versioning. A release is incomplete until its manifests and
changelog agree. A commit message or an `Unreleased` entry alone is insufficient.

1. Check the working tree, target branch, latest changelog and relevant package
   manifests. Fetch the latest base when preparing a PR. Preserve other people's
   work. Check for changes already merged under `Unreleased`.
2. Choose the next version from the latest base. State the proposed version and
   reason in a brief progress update. Proceed without asking for a routine bump.
3. Group related work into one version. Split independent improvements into
   separate, reviewable versions, each usable on its own. Fixes made during
   review stay in the same version. Recheck for collisions before merging.
4. Update the version files and changelog in the same change as the work.
   Never leave the change under `Unreleased` unless the user asks for that.

| Change                                                                                                                  | Bump                                                     | Example       |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------- |
| Compatible bug fix, security patch, dependency maintenance, performance improvement, or public site or guide correction | Patch                                                    | 0.6.1 → 0.6.2 |
| New capability, such as an Admin usage dashboard, or a compatible API addition                                          | Minor                                                    | 0.6.1 → 0.7.0 |
| Breaking change before 1.0                                                                                              | Minor, with a breaking change notice and migration steps | 0.6.1 → 0.7.0 |
| Breaking change after 1.0                                                                                               | Major, with migration steps                              | 1.4.2 → 2.0.0 |

Use the highest applicable bump for all changes shipped together. Reserve 1.0.0
for an explicit stable release decision. Reviews, internal instructions, tests
and formatting alone need no product release. Say why when skipping a bump.

### Files to update

- **App, cockpit, browser SDK, self-hosting and public site** share the root
  app version. Update `package.json` and both root version fields in
  `package-lock.json`. Use `npm version X.Y.Z --no-git-tag-version` from the
  root or edit those fields directly. Avoid unrelated lockfile changes.
- **Node and Playwright** have independent versions in
  `packages/node/package.json` and `packages/playwright/package.json`.
  Bump each affected package from its own current version when its shipped
  behavior, CLI or types change. Check bundled shared code too. Changing a
  package manifest on main triggers the npm publication workflow.
- **CHANGELOG.md** lists newest releases first. Add a `## X.Y.Z` section for
  the app and name any affected npm packages with their own versions. For a
  package-only release, use a heading with its package name and version.
  Explain what changed for users, any new defaults and required upgrade steps.
  Include already merged unreleased changes that ship with this release.
  Preserve unrelated notes and previously released entries.

## How we work

- Start with the problem and check existing behavior. Fix the cause, add
  regression coverage for changed behavior and keep unrelated edits out.
- Use isolated staging, loopback and synthetic data. Keep credentials and
  personal data out of fixtures, logs and commits. Enforce access on the server.
  Preserve the MIT boundary for code bundled into the SDK and npm packages.
- For product changes, review the landing page, demo, README, guides, privacy
  disclosures and package docs. Update affected claims and examples. Check
  mobile and desktop layouts when the site changes.
- Before handoff, inspect the diff and run `git diff --check`. Confirm the
  versions, changelog, PR title and actual changes agree.

## Verification and delivery

For code changes, build packages before checking types. Use the repository's
checks as appropriate for the affected surfaces.

```sh
npm run packages
npm run check
npm test -- --run
npm audit --audit-level=high --include=dev --package-lock-only
env -u BASE_URL npm run e2e
```

For the public site, run `node check.mjs` from `site/`. For container or storage
changes, build the image and run `bash .github/restore.sh` against a disposable
test environment. For package releases, inspect `npm pack --dry-run` output.

When asked to push and merge, use one branch and PR per version. Name branches
`release/X.Y.Z-short-topic` and start PR titles with the version. Include a short
summary, verification and migration notes. Wait for checks on the latest commit,
resolve failures, squash merge, then sync main before starting the next version.
Keep unrelated PRs separate.

Report versions, PR links, checks, remaining risks and any skipped verification.
Distinguish merged code from deployed code and published npm packages. Respect
the production and npm reviewer gates. Create tags or GitHub Releases only when
requested.
