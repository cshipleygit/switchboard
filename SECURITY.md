# Security policy

switchboard connects AI assistants to ServiceNow instances, so security reports are taken seriously. Thank you for helping keep it and its users safe.

## Reporting a vulnerability

**Please don't open a public issue for a security problem.**

Report it privately through GitHub's security advisories: on the repository page, open **Security › Report a vulnerability** (or go to `https://github.com/cshipleygit/switchboard/security/advisories/new`). Include:

- the version of switchboard (`switchboard --version`) and of Node.js,
- the transport (stdio or HTTP), the auth mode and the relevant config, **with every secret, instance name and record value removed**,
- steps to reproduce, and what you expected instead,
- the impact as you see it.

Reports are acknowledged and assessed as soon as possible. switchboard is maintained by one person, so please allow some time for a reply. A fix is developed in a private fork where possible, and the advisory is published with the release that fixes it. Reporters are credited unless they prefer not to be.

## Supported versions

| Version        | Supported          |
| -------------- | ------------------ |
| Latest release | Yes                |
| Older releases | No: please upgrade |

Before 1.0.0, only the latest 0.x release gets fixes.

## Scope

In scope: problems in switchboard's own code and packaging, for example:

- a way for tool input (from a model or a prompt injection) to get around a permission tier, the production rules, the table classification, the confirmation step, input validation or the update-set checks;
- secrets (passwords, client secrets, tokens, refresh tokens) reaching logs, tool results, error messages, config files or client configs;
- requests going anywhere other than the configured instance origin, or redirects being followed;
- weaknesses in the HTTP transport (bearer token checks, Host and Origin checks, limits) or the per-user OAuth login flow;
- file access outside `uploads.allowedDirs`;
- vulnerable dependencies that switchboard actually reaches.

Out of scope:

- ServiceNow platform issues, ACL design on your instance, or what an identity is allowed to do by ServiceNow's own rules. Report platform issues to ServiceNow.
- An assistant doing something harmful with permissions the operator deliberately enabled. The tiers are the operator's control; enable only what you need.
- The confirmation token fallback being repeated by a client that is itself compromised. It is documented as a speed bump, not a guarantee.
- Problems in MCP clients.

## Testing policy

Test only against a ServiceNow instance **you own and are allowed to test**, such as your own Personal Developer Instance from [developer.servicenow.com](https://developer.servicenow.com). Never test against a company or customer instance, and never against an instance you don't control. Use test data only: name test records so they are easy to find and remove, and clean them up afterwards.

Don't run tests that could lock accounts (repeated failed logins), degrade a shared service, or touch other people's data.

## Hardening tips for operators

- Keep every instance read-only unless you need more, and enable tiers per instance.
- Mark production instances `"environment": "production"` and keep `production.allowTiers` short.
- Use `oauth_user` so people act as themselves, or a dedicated least-privilege integration user for the shared modes.
- Keep secrets in the OS keychain or environment variables. Never commit `.env` files.
- Leave the HTTP transport on `127.0.0.1` unless you have TLS or a proxy in front, and revoke tokens you no longer use.
