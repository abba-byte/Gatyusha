# 版本与更新

本分支（`abba-byte/Gatyusha`）**已禁用在线更新器**。默认 `compose.yaml` 不包含 `updater` 服务，应用不会自动安装原项目 `moyunseclab/Gatyusha` 发布的 Release。`updater/` 目录仅作为上游源码参考保留，不参与本分支的部署流程。

## 手动升级

升级前先备份数据库与运行卷（见 [备份恢复](backup.md)），再拉取本仓库源码并重新构建：

```sh
sh scripts/backup.sh ./backups
git pull --ff-only
docker compose build gatyusha
docker compose up -d gatyusha
```

- 升级前查看 [CHANGELOG.md](../CHANGELOG.md) 与上游变更，确认数据库迁移与兼容性。
- 不要执行 `docker compose down -v`，否则会删除持久化卷。
- 运行 `docker compose ps` 与 `docker compose logs -f gatyusha` 检查健康状态。
- 升级不会覆盖 `.env`、`database` 卷与 `runtime` 卷；源码中的本地修改请先提交或暂存。

## 与上游的差异

- 上游版通过 `updater` 服务自动检查并安装 `moyunseclab/Gatyusha` 的 Release；本分支默认不启用该机制，避免把二开改动覆盖回官方版本。
- 本分支的版本检查接口（`/api/update/check`）仅用于参考，不提供安装能力；“系统设置 → 版本与更新”页面会显示在线更新已禁用及手动升级提示。
- 如确需恢复在线更新流程，请自行评估并修改 `compose.yaml`、`updater/engine.py`（`REPO`）与 `pihost/src/updates/service.ts`（`UPDATE_REPO`），同时遵守 AGPL-3.0-only 的对应源码提供义务，并在 README 与本文件中如实说明。
