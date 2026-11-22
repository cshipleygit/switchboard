# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning: [SemVer](https://semver.org/).

## [Unreleased]

### Added

- Repository scaffold (TypeScript, ESLint, Prettier, Vitest, CI).
- Configuration loading and validation (config file or environment variables), secret references (`env:` / `keychain:`), structured stderr logging with redaction.
- Input validation for identifiers, encoded queries (with a `javascript:` allow-list), field maps and upload paths.
- ServiceNow HTTP client (fixed URL templates, timeouts, GET-only retries, no redirects, error mapping, result shaping, paging, choice and reference lookups) and Basic auth.
- OAuth password and client-credentials grants with an in-memory token cache (single-flight refresh, one refresh after a 401, no repeated logins after a rejection), and refresh-token storage in the OS keychain (`@napi-rs/keyring`, optional) or a restricted `credentials.json` file (`credentialStore`: auto, keychain or file).
