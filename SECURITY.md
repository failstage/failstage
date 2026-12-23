# Security

Please report vulnerabilities to hello@failstage.com, and not in a public issue. Say what you did, what happened, and which version you used.

Only the latest version gets security fixes.

## What to expect of the design

- The project key is public. Anyone who has it and imitates an allowed origin can add data to the project, up to its daily limit. They can't read anything or start outages.
- An access token can start outages in its project and read its results. It can't change the project. Tokens of people who leave a workspace are deleted.
- Whoever runs the server can read its database.
- `@failstage/node` trusts a cookie that visitors can change, so use it on staging only.
