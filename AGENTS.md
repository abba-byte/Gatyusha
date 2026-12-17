# Repository maintenance

The canonical GitHub repository is `abba-byte/Gatyusha` (`origin`).
The upstream project is `moyunseclab/Gatyusha` (`upstream`, read-only reference;
changes here are not automatically pushed upstream).

## Fork policy

- This fork is an unofficial AGPL-3.0-only modification of Gatyusha. Keep
  `LICENSE` verbatim, retain `Copyright © 2026 Gatyusha contributors.`, and keep
  `NOTICE.md`, `THIRD_PARTY_NOTICES.md` and the third-party license/notice files
  under `file/`, `pihost/` and `web/public/licenses/` intact. Record
  user-visible changes in `CHANGELOG.md` and update `NOTICE.md` when the scope of
  modification changes.
- Online updates are disabled: do not re-add the `updater` Compose service,
  `GATYUSHA_UPDATE_SOCKET`, or the `update_control` / `update_backups` volumes.
  Upgrade by pulling this repository and rebuilding with
  `docker compose up -d --build`, as described in `docs/updates.md`.
- Task data reporting is off by default: keep `GATYUSHA_TELEMETRY_DISABLED`
  defaulting to `1` in `compose.yaml` and `.env.example`, and keep
  `pihost/src/domains/telemetry/policy.ts` disabled when the variable is unset.
  Any change to reporting behavior or the legal notice requires updating
  `pihost/resources/legal/disclaimer*.md` and `translations.json` (content
  hashes are verified at startup), then running the telemetry, disclaimer and
  locale tests.
- Preserve the upstream attribution in `README.md`, `NOTICE.md` and
  `THIRD_PARTY_NOTICES.md`. Do not imply this fork is the official project.
- When syncing from `upstream/main`, preserve the fork-specific changes above
  (README notice, disabled updater, telemetry defaults, legal notice wording).

## GitHub synchronization and releases

- Pushing to `origin/main` does not require a GitHub Release for this fork.
- Before pushing, inspect local changes and remote `main`; preserve unrelated
  local changes and runtime data. Never commit `.env`, credentials, model
  configuration, runtime data, target responses or backups.
- If a Release is published, use a stable `vX.Y.Z` tag matching the `version` in
  `pihost/package.json`, keep `web/package.json`, lockfiles, the `Dockerfile`
  default version label and default image references in sync, update
  `CHANGELOG.md` with the date and changes, and never overwrite a published tag.
- Use existing authentication without printing or storing credentials in the
  repository.
