# 与原版的差异

本仓库基于上游 `moyunseclab/Gatyusha` v0.3.5（提交 `716a7bd`）独立维护。本文列出与原版的差异、未改动范围及复核方式，供部署、审计和二次开发参考。来源与修改声明见 [NOTICE.md](../NOTICE.md)。

## 一、基线

- 原项目：https://github.com/moyunseclab/Gatyusha
- 上游基线：`716a7bd`（v0.3.5，2026-12-10）
- 本仓库：https://github.com/abba-byte/Gatyusha
- 本仓库版本线：日期版本 `YYYY.MM.PATCH`，首个版本 `2026.12.0`，与上游 `0.3.x` 无关
- 许可证：AGPL-3.0-only，原项目版权归 Gatyusha contributors，修改部分版权归 abba-byte

## 二、差异总览

| 范围 | 原版（上游） | 本仓库 |
| --- | --- | --- |
| 在线更新仓库 | `moyunseclab/Gatyusha` | `abba-byte/Gatyusha` |
| 在线更新范围 | 跟随上游正式 Release | 只检查并安装本仓库的正式 Release，不跟随上游 |
| 版本号 | 上游 `0.3.x` | 日期版本 `YYYY.MM.PATCH`，当前 `2026.12.19` |
| 任务数据回传 | 部署方确认后向原接收端发送 | 已删除：不包含回传服务、接口、页面、接收端与本地队列 |
| 使用须知与免责声明 | 上游文本 | 中英文同步更新，明确不提供数据回传 |
| 界面语言 | 八种语言 | 仅保留简体中文与 English，其他语言回退 English |
| 来源与维护文档 | 上游文档 | 新增 `NOTICE.md` 与本文；README、`AGENTS.md`、`CHANGELOG.md`、第三方声明同步调整 |
| 核心功能、数据库结构 | — | 未改变 |
| `LICENSE`、原版权、第三方许可证 | — | 未删除、未替换 |

## 三、具体改动

### 1. 在线更新

- 默认 `compose.yaml` 保留 `updater` 服务、`GATYUSHA_UPDATE_SOCKET` 挂载及 `update_control` / `update_backups` 命名卷。
- `updater/engine.py` 的 `REPO` 与 `pihost/src/updates/service.ts` 的 `UPDATE_REPO` 均为 `abba-byte/Gatyusha`。
- 更新器仍只接受正式 `vX.Y.Z` 标签，下载对应提交源码并本地构建；不下载预构建镜像，不执行 Release 提供的命令。
- 版本号改为日期版本，Release 标签为 `vYYYY.MM.PATCH`（例如 `v2026.12.0`），与 `pihost/package.json` 的 `version` 一致。
- 相关文档：`docs/updates.md`、`README.md`、用户指南“版本与更新”说明。

### 2. 任务数据回传与界面语言

- 本仓库不提供任务数据回传功能：已移除遥测后端服务、`/api/telemetry`、`/api/auth/telemetry-policy`、登录与初始化的回传授权、`/system/telemetry` 设置页、`collector` 接收端及对应 Compose 配置与环境变量示例。
- 迁移 `0140_drop_task_telemetry.sql` 删除任务/漏洞入队触发器、函数与本地回传数据表，并清理已存数据。
- 界面语言仅保留简体中文（`zh-CN`）与 English（`en`）；其他语言词典与法律译本不再提供，未知语言回退到 English。
- `pihost/resources/legal/disclaimer.md`、`disclaimer.en.md` 与 `translations.json` 哈希同步更新，明确本软件不提供任务数据回传功能。
- 相关文档：`docs/login-disclaimer.md`、`docs/internationalization.md`、`README.md`。

### 3. 来源、许可与维护文档

- 新增 `NOTICE.md`：记录原项目来源、修改者、修改日期、修改摘要、许可与第三方内容。
- 新增本文 `docs/changes-from-upstream.md`，并在 README 增加“与原版的差异”一节。
- `README.md` 保留原项目版权与 AGPL-3.0-only 说明，移除顶部提示块，改为独立的差异与运维说明。
- `AGENTS.md` 改为本仓库维护约定：在线更新目标仓库、日期版本规则、移除数据回传、仅保留中英文界面、免责声明同步要求。
- `THIRD_PARTY_NOTICES.md` 说明本仓库为修改版本，第三方声明继续适用。
- `CHANGELOG.md` 记录本仓库的版本与变更。

### 4. 版本与打包

- `pihost/package.json`、`pihost/package-lock.json`、`web/package.json`、`web/package-lock.json` 版本为 `2026.12.19`。
- `Dockerfile` 的 `GATYUSHA_VERSION` 默认值为 `2026.12.19`。
- `compose.yaml` 与 `.env.example` 的默认镜像标签为 `gatyusha:2026.12.19`。

## 四、未改动范围

- 业务建模、任务编排、Agent 会话、流量与证据、报告等核心功能在原架构上按 `CHANGELOG.md` 演进。
- 已移除任务数据回传通道与相关数据库表/触发器；其他数据库迁移以当前仓库文件为准。
- 第三方组件、字体、PoC、指纹数据及其许可证、版权声明未删除或替换。
- `LICENSE` 原文、`Copyright © 2026 Gatyusha contributors.` 及第三方声明保持原样。

## 五、复核方式

```sh
git fetch upstream
git diff --stat 716a7bd..HEAD
git diff 716a7bd..HEAD -- compose.yaml .env.example Dockerfile \
  pihost/src/updates/service.ts updater/engine.py README.md NOTICE.md AGENTS.md
```

验证记录：

- 后端 `npm run typecheck` 通过。
- 免责声明、更新接口与维护屏障相关测试通过。
- `updater` 单元测试通过。
- 中英文 i18n 检查、前端生产构建与 `docker compose config` 通过。

具体命令与范围以仓库当前 `CHANGELOG.md` 和测试文件为准。

## 六、升级与回退

- 从上游版本切换到本仓库：备份数据库与运行卷，拉取本仓库源码后执行 `docker compose up -d --build`，保留原有 `.env` 与命名卷。
- 日常升级：在“系统设置 → 版本与更新”检查并安装本仓库的正式 Release，或手动拉取源码后重建。
- 回退：使用上一版本标签对应的源码重建，并按 [备份恢复](backup.md) 恢复数据。
