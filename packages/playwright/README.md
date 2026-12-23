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

## When it fails

- a page is worse than `pages` allows, or nobody visited it
- the blast radius is above `maxScore`
- tests fail and the scenario has `mustPass`
- a page got worse than in the latest run of the same scenario on the base branch
- no request was affected, because then nothing was tested

| Setting               | Meaning                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `targets`             | `GET https://host/path` for an endpoint, `https://host` for a whole service                |
| `fault`               | `down`, `http`, `latency`, `hang`, `empty`, `malformed`, `partial` or `graphql`            |
| `args`                | Added to the command for this scenario                                                     |
| `pages`               | The worst outcome allowed for each page: `resilient` or `degraded`                         |
| `timeout` (top level) | Time limit of each outage in seconds, 900 by default. It must be longer than your test run |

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
