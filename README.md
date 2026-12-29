<p align="center">
  <img src="web/public/brand/logo-source.png" alt="Gatyusha" width="420" />
</p>

<h1 align="center">Gatyusha</h1>

<p align="center"><strong>面向复杂业务系统的安全推理验证系统</strong></p>
<p align="center">从研究目标出发，随证据调整探索，将验证过程沉淀为可复核的结论。</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPLv3-176B47?style=flat-square" alt="License: AGPLv3" /></a>
  <a href="#快速开始"><img src="https://img.shields.io/badge/Deploy-Docker_Compose-2463A6?style=flat-square" alt="Deploy: Docker Compose" /></a>
  <a href="docs/user-guide/quickstart.md"><img src="https://img.shields.io/badge/Mode-Self--hosted-475569?style=flat-square" alt="Mode: Self-hosted" /></a>
</p>

<p align="center">
  <a href="#项目概述">概述</a> ·
  <a href="#架构设计与创新">架构创新</a> ·
  <a href="#一次任务如何推进">任务过程</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档导航">文档</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

---

## 项目概述

一项安全测试通常从一个尚不完整的问题开始：某类身份能够访问哪些数据，一个业务操作依赖什么前置状态，已有的异常是否足以构成漏洞。随着测试展开，新的接口、权限关系和执行结果又会改变最初的判断。

Gatyusha 围绕这一过程组织安全研究。它接收用户给出的目标与约束，将问题转化为可执行的验证方向，协调业务建模与工具执行，再把获得的事实送回规划过程。任务因而可以随着证据逐步展开，研究人员也能在过程中补充条件、检查判断依据或暂停执行。

平台支持 Web / API 安全测试、业务逻辑分析、源码审计与漏洞复测。其架构重点是将**业务前提的变化、探索资源的分配与研究结论的修订**纳入同一条状态反馈链，使任务能够依据新事实调整方向，并对已有判断进行复核与追溯。执行侧默认根据待处理意图自动伸缩并发，所有目标经证据证明达成后自动收尾并生成终版报告。

## 架构设计与创新

复杂业务验证具有三个相互关联的问题：执行所依赖的身份与业务条件会变化，不同假设竞争有限的验证资源，早期判断可能被后续证据推翻。Gatyusha 将这些变化表示为宿主可检查的状态、依赖和调度条件，在探索、执行、复核与经验复用之间建立反馈关系。

<p align="center">
  <img src="docs/assets/architecture.svg" alt="Gatyusha 架构：多视角规划、共享执行、复核与反馈，共享可修订的探索状态与证据" width="900" />
</p>

### 可修订的证据图与能力依赖

探索图保存目标、意图、事实和发现之间的关系，并为事实维护有效性与内容版本。已经验证的身份、角色、租户、解密链或可达接口，可以登记为带证据与版本的能力，成为后续意图的显式前提。能力发布能够触发增量业务面的探索；能力失效时，依赖其旧版本的排队方向会被阻止。

当新的独立证据修订旧事实，系统保留原始记录，沿相关依赖关系标记需要重新核对的结论和意图。由此，前提变化能够传播到后续工作，研究过程具备检查“当前判断是否仍然成立”的状态基础。实现见 [自适应编排](pihost/src/domains/tasks/adaptive.ts) 与 [意图认领](pihost/src/domains/tasks/host.ts)。

### 多视角规划与共享执行资源

Gatyusha 在常规探索之外引入业务逻辑分析和反向假设规划：前者围绕角色、状态转换及业务不变量组织场景，后者先提交独立假设与可证伪条件，再对照已有方向。规划产出统一转化为有来源、依赖和停止条件的意图，进入同一执行队列。专项规划仍由宿主按任务策略状态在后台运行，原“探索协作”手工配置页与 `/api/strategy/settings` 接口已移除；轮次、待办数量和派发数量继续受到宿主约束，岗位之间的消息用于澄清与交接，实际工作仍通过图谱派单、事实写回和完成协议推进。

任务认领默认由优先级主导，同时对历史老化、车道公平、探索评分和独立复核分别给出有界加权（独立复核优先）。蜂群在任务启动时自动启用（保留显式关闭的既有配置），并按谱系 UCB 与信息素分配 scout；scout 总数随需求上浮。执行 worker 数按可认领的 `open + running` 意图 1:1 自动伸缩：配置 worker 数作为下限，128 仅作为进程安全上限，需求下降后经过滞回窗口再优雅回收；Freescope 的 `workers` 配置范围也扩展到 1–128。实现见 [专项规划](pihost/src/domains/strategic/service.ts)、[共享调度](pihost/src/domains/strategic/scheduling.ts)、[协作协议](pihost/src/domains/agents/team-dialogue.ts)、[弹性 worker](pihost/src/domains/tasks/worker-scale.ts)、[蜂群](pihost/src/domains/swarm/service.ts) 与 [任务宿主](pihost/src/domains/tasks/engine.ts)。

模型端点并发不再固定为 4：未显式配置时按 AIMD 从 4 个槽位起步，连续成功后逐步增加，压力错误时冷却并回退，最高 128；`retry.endpoint_concurrency` 或环境变量 `GATYUSHA_LLM_MAX_CONCURRENCY` 可显式设定上限。同主机工具调用资源锁默认并发提升到 32（可配 1–128，等待 30 秒、租约 60 秒），避免多 worker 同时访问同一目标时因锁竞争被阻塞或跳过工具调用。实现见 [端点并发预算](pihost/src/domains/llm/endpoint-budget.ts) 与 [资源锁](pihost/src/domains/tools/resource-locks.ts)。

### 探索价值与执行成本的联合反馈

调度过程维护节点与假设分支的探索评分，将有效事实前提、能力解锁、预期判别信息、独立复核状态、重复尝试及已耗执行时间纳入可解释的评分因素。宿主据此组织探索频率与领取顺序，并结合等待补偿保留对低频方向的回访机会。

评分及复盘记录本身不作为新的有效证据唤醒规划，新的观察事实等状态变化才构成相应触发依据。这一安排将调度元信息与业务进展分开，约束由自身评价反复触发研究的反馈循环。评分是调度启发式，不代表漏洞存在概率，也不构成最优资源分配的保证。实现见 [探索评分](pihost/src/domains/strategic/scoring.ts)、[修订感知](pihost/src/domains/strategic/settings.ts) 与 [领取规则](pihost/src/domains/tasks/host.ts)。

### 独立复核与证据校准闭环

事实断言携带应用、主体和环境状态等上下文；同一上下文中的矛盾断言可以形成独立校准任务。发现复核使用不同于原发现的意图，确认结果须引用新取得的基线、证明与负对照事实，原始发现记录不能自行充当独立复核证据。

复核可以得到已验证、未复现或待补证等结果，事实纠正则保留修订原因与受影响范围。报告整理作为独立作业读取已有证据，并维护质量检查与正文版本。发现登记、独立复核和报告发布因而具有各自的状态语义，便于检查结论经过了哪些步骤。实现见 [复核与事实修订](pihost/src/domains/tasks/adaptive.ts) 和 [报告作业](pihost/src/domains/findings/report-jobs.ts)。

交付契约的成功提交回执会由宿主通用地同步为平台发现：从结构化提交载荷提取目标地址与漏洞类型，按 URL 模板和类型去重，不依赖特定靶场接口。目标模式任务中，全部目标节点被证据证明为 `met` 后，宿主自动停止剩余意图、关闭待处理复核/报告作业、生成 final 报告并将任务标记为完成，无需等待人工结案复审。实现见 [交付契约](pihost/src/domains/tasks/delivery.ts)、[交付发现同步](pihost/src/domains/tasks/delivery-findings.ts) 与 [任务完成](pihost/src/domains/tasks/completion.ts)。

### 有来源、适用条件与撤回机制的经验复用

跨任务经验保存可迁移的方法、前提、成功条件和失败条件，并关联来源任务、证据版本与独立复核结果。经验在新任务中以候选形式进入上下文，采用时需要本任务的适用性事实，执行后再以新证据反馈有效、不适用、存疑或矛盾等结果。

来源证据失效会影响经验的可用性，并向已使用该经验的执行过程传递撤回信息。经验反馈由此形成可核查的演进链，当前实现作用于方法与任务上下文，不涉及自动训练模型权重、修改系统代码或自动发布新 Skill。实现见 [经验服务](pihost/src/domains/tasks/experience.ts) 与 [运行时经验更新](pihost/src/domains/tasks/engine.ts)。

### 持久化研究状态与结构化交接

任务宿主分别管理测试、建模和报告的准入与生命周期。执行会话通过结构化检查点保存进展、下一步、阻塞、证据编号与产物引用；交接包结合当前有效事实、任务约束和业务模型，为后续执行提供可定位的上下文。交接过程还可携带 Windows / Android 设备上下文，具体设备执行依赖相应运行节点。

摘要用于导航，原始依据仍可按编号或内容引用读取；任务归属、执行许可和状态转换由宿主检查。会话中断或更换后，后续工作能够从已保存的研究状态接续，同时仍需核对外部操作是否实际发生，避免把缺少回执误判为没有副作用。实现见 [任务宿主](pihost/src/domains/tasks/engine.ts)、[交接检查点](pihost/src/domains/tasks/handoff.ts) 与 [运行存储](pihost/src/storage)。

## 一次任务如何推进

以“检查两个测试账号之间的订单访问边界”为例，Gatyusha 先将目标、身份和范围组织为研究问题，在后台建立业务模型，同时安排已有条件支撑的检查。不同规划视角可以围绕对象归属、状态变化和相反假设提出方向，由共享执行队列协调实际操作。

如果任务取得新的有效身份，能力交接会为后续登录态业务面提供显式前提；如果新观察与旧判断矛盾，独立校准与事实修订可以改变依赖方向的状态。新的检查据此展开，历史经验则需要经过当前条件核对后采用。研究人员能够检查这一过程，补充信息或调整任务。

已有发现进入独立复核及报告流程。任务按目标、覆盖情况和执行边界继续或暂停；所有目标经证据证明达成后自动收尾，保留原始证据、结论版本与未覆盖范围。上述场景用于说明机制，实际路径和结果取决于任务条件、模型、策略配置与执行证据。

## 快速开始

界面支持简体中文与 English，其他浏览器语言回退到 English。登录页与工作区均可切换，浏览器会保留语言偏好。界面词典、帮助文档和字体随部署提供，切换语言无需外部翻译服务。任务内容、证据、用户配置及 Agent 输出保留原文。维护方式见 [国际化说明](docs/internationalization.md)。

### 环境准备

- Linux x86_64，Docker Engine 与 Docker Compose v2。
- 构建时可访问 npm、Debian、Go 模块及浏览器下载源；Go 下载源、校验和缓存配置见 [Docker 构建说明](docs/docker-build.md)。
- 运行时配置可用的模型接口，并确保容器能够访问已授权的测试目标。

### 部署

```sh
git clone https://github.com/abba-byte/Gatyusha.git
cd Gatyusha
cp .env.example .env
```

编辑 `.env`，填写独立的数据库密码，然后构建并启动：

```dotenv
POSTGRES_PASSWORD=replace-with-a-unique-strong-password
GATYUSHA_BIND=127.0.0.1
GATYUSHA_PORT=18887
```

```sh
docker compose up -d --build
docker compose ps
```

打开 [http://127.0.0.1:18887](http://127.0.0.1:18887)，创建管理员账号，在 **LLM** 页面配置模型接口并激活。

默认仅绑定本机地址。远程使用时配置访问入口、TLS 与访问控制；数据库无需发布主机端口。启动问题可查看 `docker compose logs -f gatyusha`，或参考 [故障排查](docs/user-guide/troubleshooting.md)。

### 创建第一个任务

1. 填写目标系统入口、测试目标、身份条件、允许范围与限制。
2. 检查 Agent 配置、工具权限和执行策略，确认模型及目标可达。
3. 启动任务，在概览、执行路径、任务对话和业务建模中观察进展。
4. 检查发现对应的原始证据、报告与未覆盖范围，按需补证或复测。

完整操作说明见 [快速入门](docs/user-guide/quickstart.md) 和 [任务管理](docs/user-guide/tasks.md)。应用内的帮助入口提供同一套离线文档。

## 扩展与集成

扩展机制分别处理方法、工具、服务与知识数据。通过 [Skill](docs/user-guide/skills.md) 维护可复用的测试方法，通过 [MCP](docs/user-guide/mcp.md) 接入外部工具；安装、可用性检查与 Agent 授权分别管理。

分析服务可按需接入。[白盒分析接口](docs/extensions.md#白盒服务) 支持兼容服务的代码索引与审计；[分析镜像](docs/extensions.md#rea-与本地组件) 可选装 REA、Ghidra、JADX 及协议工具。[网络通道](docs/user-guide/network.md) 通过连接器与多跳路由访问中转网络，Linux 跳板命令和浏览器的额外权限由 `compose.network.yaml` 显式配置。

[PoC](docs/user-guide/pocs.md) 与 [指纹](docs/user-guide/fingerprints.md) 采用独立数据导入机制，并保留来源信息。外部服务、重型分析组件及完整知识数据不随基础平台默认启用，部署与配置见 [扩展说明](docs/extensions.md)。

## 开发与验证

前端使用 TypeScript、React 与 Next.js；服务端使用 TypeScript，结构化业务数据存储于 PostgreSQL，流量与文件资源由对应存储模块管理。网络连接器和指纹适配引擎采用独立 Go 模块。

源码按职责划分为 [前端工作空间](web)、[API 与领域服务](pihost/src)、[数据库迁移](pihost/migrations)、[内置方法](pihost/builtin-skills)、[可选扩展](extensions) 以及 [行为与集成测试](pihost/tests)。部署入口为根目录 Compose 文件，运维脚本位于 [`scripts/`](scripts)。

本地开发要求 Node.js ≥ 22.19.0，并准备独立的 PostgreSQL、配置文件和数据目录。配置结构见 [后端开发说明](pihost/README.md)。

```sh
# 后端
cd pihost
npm ci
npm run typecheck
GATYUSHA_CONFIG=/absolute/path/config.dev.json npm run dev
```

```sh
# 在另一终端启动前端，从仓库根目录执行
cd web
npm ci
GATYUSHA_API_URL=http://127.0.0.1:18887 npm run dev
```

隔离验收使用单独的数据库和临时配置：

```sh
docker compose -f compose.acceptance.yaml up --build --abort-on-container-exit --exit-code-from tests
docker compose -f compose.acceptance.yaml down
```

测试报告保存在 `artifacts/acceptance/`。真实模型及完整分析工具链需要单独配置，测试步骤与边界见 [测试说明](pihost/docs/reference-tests.md)。已执行的验证范围按日期保存在 [首版验收](docs/validation.md) 与 [近期更新验收](docs/update-2026-11-16.md)，不应将固定环境的测试结果视为通用效果或性能承诺。

## 运维与数据

程序会检查本仓库 `abba-byte/Gatyusha` 的最新正式 Release。在“系统设置 → 版本与更新”点击更新后，更新器自动构建新镜像、等待任务空闲、备份并切换版本；账号、配置和任务数据保留，失败时恢复旧版本及更新前的数据。版本号采用日期版本 `YYYY.MM.PATCH`（首个版本 `2026.12.0`），与上游 `0.3.x` 版本线解耦，详见 [版本与在线更新](docs/updates.md)。

数据库与运行资源分别保存于 Compose 的 `database`、`runtime` 命名卷。升级前执行一致性备份，再保留卷重建应用：

```sh
sh scripts/backup.sh ./backups
git pull --ff-only
docker compose build gatyusha
docker compose up -d gatyusha
```

数据库迁移由服务启动时执行。普通停止使用 `docker compose down`；`down -v` 会删除持久化卷。恢复流程见 [备份恢复](docs/backup.md)。任务资源清理先预览再执行，保留证据、报告及共享引用，见 [资源清理](docs/task-resource-cleanup.md)。

## 任务数据回传

本仓库**不提供任务数据回传功能**。已删除遥测服务、回传接口、登录回传授权、“系统设置 → 数据回传”页面、`collector` 接收端与本地回传队列；登录页只确认使用须知与免责声明，不会向项目作者或任何第三方发送任务信息、发现、PoC 或指纹文本。

界面语言仅保留**简体中文**与 **English**，其他浏览器语言回退到 English。你自行配置的模型供应商、MCP、邮件、外部分析或其他服务仍可能接收请求、上下文或证据，请按实际配置核对数据流向。

## 文档导航

- **使用与配置：**[快速入门](docs/user-guide/quickstart.md)、[任务管理](docs/user-guide/tasks.md)、[LLM 配置](docs/user-guide/llm.md)、[Agent 配置](docs/user-guide/agents.md)。
- **建模与证据：**[业务建模](docs/user-guide/modeling.md)、[流量管理](docs/user-guide/traffic.md)、[发现管理](docs/user-guide/findings.md)、[报告作业](docs/report-jobs-and-overview.md)。
- **开发与部署：**[后端说明](pihost/README.md)、[可选扩展](docs/extensions.md)、[工作空间](docs/user-guide/workspace.md)、[备份恢复](docs/backup.md)。
- **验证与变更：**[测试说明](pihost/docs/reference-tests.md)、[首版验收](docs/validation.md)、[更新记录](docs/update-2026-11-16.md)、[与原版的差异](docs/changes-from-upstream.md)。

## 参与贡献

欢迎提交可复现的问题、功能提案、代码改进和文档修正。报告问题时请提供版本、部署方式、复现步骤、预期行为与脱敏日志；涉及执行权限、生命周期或持久化的变更应附行为回归结果。

开始前阅读 [贡献指南](CONTRIBUTING.md)，通过本仓库的 [Issues](https://github.com/abba-byte/Gatyusha/issues) 反馈问题，通过 [Pull Requests](https://github.com/abba-byte/Gatyusha/pulls) 提交变更。与上游通用的问题也可提交至 [原项目 Issues](https://github.com/moyunseclab/Gatyusha/issues)。如希望将修改回馈上游，请遵循原项目的贡献流程。

## 许可证

Copyright © 2026 Gatyusha contributors.
Modifications Copyright © 2026 abba-byte.

Gatyusha 的原创代码以及本仓库的修改均采用 **GNU Affero General Public License v3.0（AGPL-3.0-only）**，完整条款见 [LICENSE](LICENSE)。修改版本经网络向用户提供交互服务时，须遵守 AGPLv3 第 13 条关于提供对应源代码的要求；本仓库对应源码为 https://github.com/abba-byte/Gatyusha 。来源与修改声明见 [NOTICE.md](NOTICE.md)。

第三方组件及衍生内容保留各自的版权和许可，详见 [第三方声明](THIRD_PARTY_NOTICES.md)。本项目按许可证规定以现状提供，不附带担保。

仅在已取得明确授权的系统与环境中开展安全测试。
