# Repository maintenance

The canonical GitHub repository is `abba-byte/Gatyusha` (`origin`).
The upstream project is `moyunseclab/Gatyusha` (`upstream`, read-only reference;
changes here are not automatically pushed upstream).

## Repository policy

- This repository is an independently maintained AGPL-3.0-only modification of
  Gatyusha. Keep `LICENSE` verbatim, retain `Copyright © 2026 Gatyusha
  contributors.`, and keep `NOTICE.md`, `THIRD_PARTY_NOTICES.md` and the
  third-party license/notice files under `file/`, `pihost/` and
  `web/public/licenses/` intact. Record user-visible changes in `CHANGELOG.md`
  and update `NOTICE.md` when the scope of modification changes.
- Online updates target this repository: keep the `updater` Compose service,
  `GATYUSHA_UPDATE_SOCKET`, the `update_control` / `update_backups` volumes, and
  `UPDATE_REPO` / `REPO` set to `abba-byte/Gatyusha`. Published releases use
  date-based `vYYYY.MM.PATCH` tags (starting at `v2026.12.0`) matching the
  `version` in `pihost/package.json`; the version line is independent of
  upstream.
- Task data reporting is removed: this repository does not include any outbound
  telemetry channel, telemetry page/API or telemetry tables. Do not reintroduce
  data reporting. Interface languages are limited to Simplified Chinese and
  English (`zh-CN`, `en`). Any change to the legal notice requires updating
  `pihost/resources/legal/disclaimer.md`, `disclaimer.en.md` and
  `translations.json` (content hashes are verified at startup), then running
  the disclaimer and locale tests.
- Preserve the upstream attribution in `README.md`, `NOTICE.md` and
  `THIRD_PARTY_NOTICES.md`. Do not imply this repository is the official project.
- When syncing from `upstream/main`, preserve the repository-specific changes
  above (updater target repository, no data reporting, zh-CN/en interface
  languages, legal notice wording, version line).

## GitHub synchronization and releases

- Pushing user-facing changes to `origin/main` should be paired with a new
  date-based `vYYYY.MM.PATCH` GitHub Release so online updates can see it.
  Start from `v2026.12.0`; never reuse or overwrite upstream tags or already
  published tags.
- Before pushing, inspect local changes and remote `main`; preserve unrelated
  local changes and runtime data. Never commit `.env`, credentials, model
  configuration, runtime data, target responses or backups.
- For every Release, use a date-based `vYYYY.MM.PATCH` tag matching the
  `version` in `pihost/package.json`, keep `web/package.json`, lockfiles, the
  `Dockerfile` default version label and default image references in sync,
  update `CHANGELOG.md` with the date and changes, and never overwrite a
  published tag.
- Use existing authentication without printing or storing credentials in the
  repository.
