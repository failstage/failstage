# Security

Please report vulnerabilities to hello@failstage.com, and not in a public issue. Say what you did, what happened, and which version you used.

Only the latest version gets security fixes.

## What to expect of the design

- The project key is public. Anyone who has it and imitates an allowed origin can add data to the project, up to its daily limit. Browsers receive route checks and active assignments. Keep secrets out of check text, selectors, URLs and labels. Project keys alone do not authorize reading history or starting outages.
- An access token can start outages in its project and read its results. It can't change the project. Tokens of people who leave a workspace are deleted.
- Whoever runs the server can read its database.
- Use `@failstage/node` on isolated staging only. Assignment checks rely on short browser leases or a CI run label. Cookies are shared across tabs. Public telemetry is untrusted and a passing test is no guarantee of safety.
