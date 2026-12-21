# NOTICE — 来源、修改与许可声明

本项目（`abba-byte/Gatyusha`）是基于以下开源项目的修改版本：

- 原项目名称：Gatyusha
- 原仓库地址：https://github.com/moyunseclab/Gatyusha
- 原项目许可证：GNU Affero General Public License v3.0 only（AGPL-3.0-only），全文见 [LICENSE](LICENSE)
- 原项目版权：Copyright © 2026 Gatyusha contributors

## 一、修改声明（AGPLv3 第 5 条）

特此声明：本仓库包含对原项目的修改，并注明修改者与修改日期如下。

- 修改者：abba-byte
- 首次修改日期：2026-12-17
- 上游基线：`moyunseclab/Gatyusha` v0.3.5（提交 `716a7bd`）
- 对应源码仓库：https://github.com/abba-byte/Gatyusha

### 修改内容摘要

1. **在线更新指向本仓库**：保留并启用默认 Compose 的 `updater` 服务、私有控制 socket 与 `update_control` / `update_backups` 卷；`updater/engine.py` 与 `pihost/src/updates/service.ts` 的目标仓库改为 `abba-byte/Gatyusha`，只检查并安装本仓库的正式 Release，不跟随上游更新。`docs/updates.md` 与 `README.md` 同步改写。
2. **默认关闭任务数据回传**：`compose.yaml` 与 `.env.example` 的 `GATYUSHA_TELEMETRY_DISABLED` 默认值由 `0` 改为 `1`；`pihost/src/domains/telemetry/policy.ts` 在未设置该环境变量时同样禁用，仅显式设置 `0` / `false` 才启用上游回传逻辑。回传禁用时登录页只展示使用须知与免责声明，不请求数据回传授权。
3. **更新法律声明文本**：同步修改 `pihost/resources/legal/disclaimer.md` 第七条中的回传说明、七种语言译文及 `translations.json` 哈希，如实说明本仓库默认关闭回传。
4. **补充来源与维护说明**：新增本 `NOTICE.md` 与 `README.md` 顶部修改声明；`AGENTS.md` 改为本仓库的维护约定；`THIRD_PARTY_NOTICES.md` 补充本仓库说明。`LICENSE` 原文与全部第三方许可证、版权声明均未改动或删除。
5. **独立版本号**：自 `2026.12.0` 起采用日期版本 `YYYY.MM.PATCH`，与上游 `0.3.x` 版本号解耦；Release 标签使用 `vYYYY.MM.PATCH` 并与 `pihost/package.json` 的版本保持一致，以支持在线更新。

各次修改的完整记录见 [CHANGELOG.md](CHANGELOG.md) 与 Git 提交历史。

## 二、许可

- 原项目原创部分继续适用 AGPL-3.0-only，版权归 Gatyusha contributors 所有。
- 本仓库修改者新增或修改的部分，同样以 AGPL-3.0-only 许可提供，版权归 abba-byte 所有。
- 本仓库整体按 AGPL-3.0-only 分发，不附带任何担保（见 AGPLv3 第 15、16 条）。
- 本仓库不附加任何限制 AGPLv3 所授予权利的条款；如仓库内其他声明与本许可冲突，以 AGPL-3.0-only 及相应第三方许可证为准。

## 三、第三方内容

原项目包含的第三方组件、衍生内容、字体、PoC、指纹数据等继续适用其各自许可证与版权声明，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 及仓库内各许可证文件（包括但不限于）：

- `file/legal/methodology/LICENSE.txt`
- `pihost/src/domains/agents/templates/GO-LICENSE`、`pihost/vendor/go-template/LICENSE`
- `pihost/src/domains/modeling/THIRD_PARTY_LICENSE.txt`
- `pihost/resources/pocs/NOTICE.md`、`pihost/resources/fingerprints/`
- `web/public/licenses/`（Noto 字体 OFL、shadcn、TanStack、i18next 等）

本仓库不删除、不替换上述版权与许可声明。

## 四、商标与官方关系

- 本仓库为独立维护的修改版本，与原项目维护者无关联，不代表官方版本，未获授权以原项目名义宣传或暗示官方背书。
- “Gatyusha” 名称、Logo 及相关标识的权利归其各自权利人所有。

## 五、对应源码

- 源码仓库：https://github.com/abba-byte/Gatyusha
- 每个 GitHub Release 及容器镜像均对应本仓库中同名 tag（tag 版本号与 `pihost/package.json` 的 `version` 一致），可用于获取完整对应源码。
- 如通过本仓库部署网络服务，请在登录页、关于页或项目说明中保留指向上述仓库对应版本的源码链接。

## 六、联系方式

- Issues：https://github.com/abba-byte/Gatyusha/issues
- 上游项目：https://github.com/moyunseclab/Gatyusha
