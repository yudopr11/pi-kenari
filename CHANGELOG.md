# Changelog

## 0.3.1

### Patch Changes

- Override `minimatch` to 11.0.33 to resolve npm audit advisories.

## 0.3.0

### Minor Changes

- Add opt-in Kenari server tools (`kenari:*`), configurable with `/kenari tools` or `kenari.json` → `serverTools`, disabled by default and injected only into tool-capable models.

## 0.2.0

### Minor Changes

- Add browser sign-in with loopback OAuth + PKCE and manual API key fallback, resolve stored credentials in `/kenari` commands, and harden callback/login handling.

## 0.1.2

### Patch Changes

- 456bdb9: Validate npm trusted publishing setup.

## 0.1.1

### Patch Changes

- Align the README with Pi package conventions, document the upstream compatibility policy, remove the duplicate version constant, and add Changesets-based release tracking.

## [0.1.0] - 2027-01-01

- Initial release: native Kenari provider for Pi with bundled catalog snapshot, persisted live refresh, USD pricing with tiers and free models, thinking-level mapping, `/kenari` status/models/refresh/preset/balance/quota commands, `/login kenari` key validation, percent-left quota display, and MIT license.
