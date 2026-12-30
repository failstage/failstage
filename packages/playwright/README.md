# @failstage/playwright

Runs your existing Playwright tests during simulated outages, and fails the build when a page gets worse.

You need a [Failstage](https://github.com/failstage/failstage) server, its script tag on your site, and an access token from the project's **Setup** page. The address that the tests open must be one of the project's allowed origins.

## Set up

Import `test` from this package. Without the CLI, your tests run exactly as before.

```ts
import { expect, test } from "@failstage/playwright";
```

If you already extend Playwright's `test`, combine them with `mergeTests`. For contexts that a test creates itself, call `joinOutage(context)`, and call the function it returns before closing the context.

Describe the outages in `failstage.json`:

```json
{
	"server": "https://failstage.example.com",
	"command": ["npx", "playwright", "test"],
	"scenarios": [
		{
			"name": "Reviews down",
			"targets": ["GET https://api.example.com/reviews/:id"],
			"fault": "down",
			"args": ["--grep", "@checkout"],
			"mustPass": true,
			"pages": { "/products/:id": "degraded", "/checkout": "resilient" }
		},
		{
			"name": "Search slow, recommendations failing",
			"failures": [
				{
					"targets": ["https://search.example.com"],
					"fault": { "type": "latency", "latencyMs": 8000 }
				},
				{
					"targets": ["POST https://api.example.com/graphql#Recommendations"],
					"fault": "graphql"
				}
			],
			"maxScore": 10
		}
	]
}
```

Then run it:

```sh
FAILSTAGE_TOKEN=fs_… npx failstage run
```

The tests run once without an outage, to record how pages normally look, and then once per scenario.

### Outages in stages

Use `stages` instead of `fault` for an outage that changes over time. The last stage lasts until the outage ends, so it has no `seconds`.

```json
{
	"name": "Search incident",
	"targets": ["https://search.example.com"],
	"stages": [
		{ "fault": "latency", "seconds": 60 },
		{ "fault": "down", "seconds": 60 },
		{ "fault": { "type": "down", "probability": 0.5 } }
	]
}
```

The time counts from the start of the outage and not of each test, so later stages only reach tests that still run by then.

## Find what you haven't tested

```sh
npx failstage sweep
```

This looks for failures that nobody has tried, runs your tests during the most valuable ones, and fills in the map on the project's **Resilience** page. Services that critical journeys need come first. It only needs `server` and `command` from `failstage.json`, and no scenarios.

Your tests run once for each failure, plus once without an outage. By default it tries 5 failures and only the common kinds: `down`, `hang`, `http` and `latency`. Change that with `--limit 10`, `--fault empty` or `--service https://api.example.com`.

A sweep explores, so broken pages don't fail the build. Add a scenario for what must keep working. If your tests don't reach enough of the traffic at risk, the failure stays untested in the map, and the sweep says so.

## Realistic missing data

`partial` removes all values from a response. If the API is behind [Understub](https://understub.com) with `optionalHints: true`, it removes only the fields that the API really leaves out at times. Understub can also answer for your services in CI, so that a real staging outage can't change the result.

## When it fails

- a page is worse than `pages` allows, or nobody visited it
- the blast radius is above `maxScore`
- tests fail and the scenario has `mustPass`
- a critical journey breaks, which you mark on the **Resilience** page
- a page got worse than in the latest run of the same scenario on the base branch
- no request was affected, because then nothing was tested

| Setting               | Meaning                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `targets`             | `GET https://host/path` for an endpoint, `https://host` for a whole service                |
| `fault`               | `down`, `http`, `latency`, `hang`, `empty`, `malformed`, `partial` or `graphql`            |
| `stages`              | Replaces `fault` with several, each with `seconds` except the last                         |
| `args`                | Added to the command for this scenario                                                     |
| `pages`               | The worst outcome allowed for each page: `resilient` or `degraded`                         |
| `timeout` (top level) | Time limit of each outage in seconds, 900 by default. It must be longer than your test run |

## Reading the evidence

Each run uses its own baseline. Use `--no-baseline` to skip pictures from before the outage. Use `minCoverage` (0 to 1) to require a share of at-risk traffic to experience a fault. Pages in `pages` must receive a fault by default. Set `requireHits` to false to accept a visit without a fault. A missed stage, missing check, dropped events or a fall in coverage can make a run inconclusive (exit 3). Confirmed failures exit 1 and configuration errors exit 2.

Only top-level pages on the project's allowed origins receive the plan. Run this in trusted jobs. The CLI omits FAILSTAGE_TOKEN, GITHUB_TOKEN and GH_TOKEN from child processes.

## GitHub Actions

```yaml
permissions:
  contents: read
  pull-requests: write
steps:
  - run: npx failstage run --comment --report failstage-report
    env:
      FAILSTAGE_TOKEN: ${{ secrets.FAILSTAGE_TOKEN }}
      GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

Run it on your base branch as well, so that pull requests have something to compare with. The comment links to the pictures, which only people with access to the project can open. `--report` saves them in a folder you can upload as an artifact.
