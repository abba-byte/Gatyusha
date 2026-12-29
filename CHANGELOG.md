# 更新日志

## 未发布

- **解除 `report_finding` 登记与外部提交回执的绑定**：上一条把「成功提交回执但无平台发现」做成结案闸门，等于让平台发现登记以外部提交结果为前提，属于方向性错误。现在两条交付线彻底独立：① 平台发现是宿主自身的规范记录，由复现证据经 `report_finding` 登记，并走 `finding_verifications` / `pendingFindingValidations` 独立复核闸门，完全不依赖任何外部提交；② 外部漏洞提交由 `deliveryContract` 从任务原始请求解析（提交接口、`range_code` 等），经 `ensureSubmissionIntent` 提升提交意图、`submissionEvidence` 识别 `http_request` 与 `Bash`/`curl` 回执，并以「无成功回执不得结案」独立收口，也不以平台发现登记为前提。删除 `findingRegistrationGap` 与 `finding_registration_gap` 上下文/闸门；`workerAssetGuidance` 与 `deliveryGuidance` 改为说明二者各自独立完成、互不代替也互不作为前提。回归测试 `delivery-contract.test.ts` 9/9（新增「平台发现登记与复核不依赖任何交付契约」「提交回执不产生登记缺口」用例），结案相关 16/16 通过。
- **强化 `report_finding` 的通用登记契约（不针对任何特定靶场）**：平台已把「向外部接口提交结果」抽象为 `delivery` 契约，但宿主原先只识别 `http_request` 的 POST 回执，且未在「已成功提交却没有平台发现」时阻止结案，导致外部记分板得分与平台发现页不一致。现在：① `deliveryContract` 保留通用提交路径集合，`matchesContract` 兼容声明页与实际提交端点并排除 records/list/detail 等只读路径；② `submissionEvidence` 同等地识别 `http_request` 与 `Bash`/`curl` 回执（含 shell 变量拼接的 URL 与 `success:true` 响应）；③ 新增通用 `findingRegistrationGap`，并在 `confirmCompletionReview` 结案闸门中要求「成功提交回执必须有有效 `report_finding` 登记」，错误文案只提平台发现登记，不点名任何提交接口；`completionRevision` 同步纳入 Bash 回执；④ `workerAssetGuidance` / `deliveryGuidance` 明确「向任何外部接口、记分板或报告系统提交成功都不替代平台发现登记」。回归测试 `delivery-contract.test.ts` 8/8、`completion-review`/`planner-overview-native`/`completion-queue-native`/`worker-completion` 16/16 通过。
- **提升工具拒绝与浏览器目标拦截的可诊断性**：Worker 调用未装配的 `list_facts`、`list_assets` 空 `dsl`、`record_strategy_review` 误引用 goal 节点等报错本质是岗位工具集与参数/证据护栏按设计生效，并非功能缺陷，因此不放宽护栏；改为在拒绝信息中给出可操作纠正：`list_assets` 拒绝时附 `dsl`/`id`/`ids` 示例，`BrowserTargetError` 附带 `task`、`origin`、`same_site` 与已登记 `targets`，`TrafficProxy` 的 CONNECT 拒绝/异常日志附带 authority。这样后续可直接判定被拦截的具体主机，无需依赖时间相关性推断。回归测试 15/15 通过。
- **修复 IP 字面量目标不写 `ip` 且被误记为 `root_domain`**：任务目标或 `insert_assets` 传入纯 IP 地址（如 `http://172.21.0.1:8081`）时，`resolveAssetHostIP` 会跳过 IP 字面量，导致 `service` / `endpoint` 的 `ip` 字段为空，同时写入逻辑把 IP 当作根域生成一条 `root_domain` 资产，IP 派生资产的 `bound_domains` 也错误包含该 IP。现在 `service` / `endpoint` 的 IP 字面量目标直接写入 `ip` 并派生 `ip` 资产（不再写 `root_domain` 字段与 `root_domain` 资产，`bound_domains` 只记录真实域名），显式登记 `root_domain` / `subdomain` 为 IP 时返回明确错误；补充回归测试（`assets.test.ts` + `asset-alias-dedup.test.ts` 8/8 通过）。任务 #12 的存量服务/端点已回填 IP 并清理误建的 `root_domain` 资产。
- **自动补全 IP 资产并引导登记应用资产**：`insert_assets` 写入 `service` / `endpoint` 时若未填 `ip`，后端会解析域名（IPv4、1.5 秒超时、10 分钟缓存，失败静默跳过不阻塞入库）并把 IP 回填到资产、自动派生一条 `ip` 资产（带绑定域名、开放端口并关联任务）；`insert_assets` 对 `endpoint` 也不再丢弃显式传入的 `ip`。同时 Worker 资产指引与 `insert_assets` 说明补充要求：识别出独立业务系统或 Web 应用时登记 `type=app`（`app_name` 必填），否则「业务资产 → 应用」始终为空。补充回归测试（`assets.test.ts` 5/5 通过）。
- **修复「业务资产 → 系统与业务 → 执行过程」打开后出现异常**：建模面板的「执行过程」按钮原指向建模子任务自身（如任务 #11）的会话页；建模子任务按设计不是独立任务房间，`/api/tasks/:id/studio` 对建模任务返回 404，页面因此显示「成员状态暂未更新。重试」并弹出空的「群聊会话操作」抽屉。现在按钮改为跳转到来源测试任务（`source_task_id`）的工作台，可在其中查看业务建模研究员等成员与执行记录。
- **修复业务建模超时导致已完成的草稿无法发布**：建模任务的墙钟上限固定为 900 秒，而当前模型单次调用常需 30–100 秒，15 分钟只够约 15 轮对话；任务 #8 在 17:23 已调用 `api_model_done`，但收尾阶段又发起一轮 97 秒的模型调用，到点被 `settleTask` 直接判超时，草稿未发布；任务 #9 在收尾窗口内没来得及调用 `api_model_done`。现在：① `api_model_done` 成功后工具结果带 `terminate`，Agent 循环在当前工具批次结束后立即停止，不再等待下一轮模型回复，宿主随即发布版本；② 建模到点结算（`settleTask` 与队列过期检查共用 `settleModelingExpired`）先检查 `finish_requested` 与已提交草稿，满足条件先 `publish` 并标记完成，只有确实未交付才判超时；③ 建模任务超时默认放宽到 1800 秒并可通过配置 `modeling.timeoutSeconds` 调整，模型预算收尾窗口上限由 120 秒提高到 180 秒，迁移 `0144_modeling_timeout_defaults.sql` 将 modeler 的 `run_seconds` 默认值从 900 提到 1800（保留人工改动）；④ `api_model_done` 后不再接受新的草稿提交，提示中要求每核验完 2～3 个接口就立即提交一次。补充回归测试（`modeling.test.ts` 28/29 通过，剩余 1 项 e2e 用例在基线代码上同样失败）。
- **修复子域名资产重复**：子域名资产此前以 `(domain, record_type)` 为唯一键，任务初始化或服务派生会先写入一条 `record_type` 为空的子域名，Agent 再通过 `insert_assets`（或资产同步）补充 CNAME/A 记录时又插入一行，导致「业务资产 → 域名与主机 → 子域名」出现两条完全相同的子域名（`www.examcoo.com` 同时存在空记录与 CNAME 两行）。现在子域名按域名唯一：DNS 记录类型与记录值作为该主机的属性合并到同一行（空记录类型会被首个非空类型补齐，记录值取并集），迁移 `0143_subdomain_unique_domain.sql` 会合并既有重复行并把任务关联、黑板锚点、测试证据、发现等引用迁移到保留行；补充回归测试，容器内 4/4 通过。线上 `www.examcoo.com` 重复行已先行合并。
- **修复 `task_browser(publish_auth)` 因身份切换校验被误拦**：`execute` 中「切换已发布身份需要独立的新环境，请先关闭当前 Worker 标签页」的校验对任何带 `identity` 参数且已定位到环境的调用都生效，而 `publish_auth` 恰恰需要在目标环境上携带 `identity`（保存登录态的名称），导致 Worker 保存教师/学生登录态时必然失败（意图 #723 实测报错）。现在该校验仅作用于 `open` 等切换身份的操作，`publish_auth` 可正常在指定环境/标签页上保存登录态；补充回归断言，容器内 2/2 通过。
- **明确 `task_browser(new_environment)` 的参数校验与换账号指引**：`new_environment` 缺少 `url` 时此前只抛出晦涩的 `TypeError: Invalid URL`，工具 schema 也未标注 `url` 必填，导致 Worker 误以为 `open` 可以新建环境，进而在他人账号的共享环境里调用 `request_login` 尝试切换账号（会锁定并可能覆盖该环境登录态）。现在缺少 `url` 或地址格式非法时返回明确错误（`new_environment 必须提供 url…切换账号必须新建环境`），工具说明与 `BROWSER_GUIDANCE` 同步强调同一环境所有标签页共享 Cookie、不同账号必须各自新建独立环境；补充回归断言，非法请求不会创建环境。
- **修复仅通过 `http_request(browser_environment=...)` 复用浏览器会话时环境被空闲回收**：共享浏览器环境有 15 分钟空闲回收定时器，但只有 `task_browser` 操作和人工接管会刷新它；Worker 用 `http_request` 的 `browser_environment` 读取环境 Cookie 与认证头时不会刷新，导致持续用该会话做 HTTP 测试超过 15 分钟后环境连同登录态被销毁（教师环境 `84e2a63b` 即因此消失，Worker 被迫重新请求人工登录）。现在 `authHeaders` 读取认证与 `acceptResponse` 写回 Set-Cookie 都会刷新空闲计时器，持续使用中的环境不会被误回收。
- **修复浏览器页面同站静态资源被拦截导致登录报「脚本文件异常」**：任务浏览器代理与请求拦截层只放行 `web_targets` 声明 origin 的精确匹配，考试酷登录页依赖 `img.examcoo.com` 的 `require.js` 与 `main.login.js`（jQuery MD5 插件），这些同站子域脚本被 403 拦截后页面提交时 `$.md5` 未定义，触发「脚本文件异常，请检查网络/清除浏览器缓存后再重试」。现在顶层导航仍只允许任务声明的目标 origin，同站（同一注册域）子域的子资源请求可正常加载并继续受资产拦截规则约束。
- **修复多个 Worker 并发打开登录页时出现多个标签页与多个「待接管」**：同一任务的多个 Worker 并发调用 `task_browser(open)` 访问同一登录地址时，共享浏览器环境会为每个 Worker 各建一个标签页，且 `request_login` 只在本环境内互斥，其他 Worker 通过 `new_environment` 还能再建环境并各自挂起登录请求，任务级「待接管」无法对应到单个标签页。现在同一任务同时只允许一个待人工接管的登录请求：已有挂起请求时，其他 Worker 的 `request_login` 直接返回 `waiting_for_user` 并指向该环境/标签页；同源地址的 `new_environment` 也会返回 `waiting_for_user` 而非新建替代环境。另修复点击「接管标签页」后任务标签仍显示「待接管」：徽标改为统计「待接管且未被用户接管（`loginRequested && !human`）」的标签页。
- **修复交还标签页后仍提示「待接管」并可能产生多个并发的登录请求**：`request_login` 的等待标记只落在 Worker 请求的那个标签页；用户在共享环境的另一个标签页登录并点「交还标签页」（或「交给 Agent」）时，原逻辑只清除当前标签页的标记，任务级「浏览器与设备」标签仍因请求标签页的标记显示「待接管」，同时环境锁 `authLocked` 被提前释放，使其他 Worker 也能在同一环境发起第二个 `request_login`。现在任意标签页交还/交给 Agent 都会结束整个共享环境挂起的登录请求（清除全部标签页的待接管标记与 `authLocked`），把等待中的 Worker 改绑到用户实际交还的标签页并让 `request_login` 返回 `returned` 与该标签页 ID；关闭正在等待的标签页或请求超时/取消时也会释放 `authLocked`。
- **人工接管等待时长可配置**：`task_browser(request_login)` 原本固定只等 90 秒，用户常常来不及在浏览器面板完成登录或验证码就被判定超时（`timed_out`）。现在等待时长默认 300 秒，可在「系统配置 → 任务执行 → 人工接管等待时长」调整（30–1800 秒），保存后下一次 `request_login` 立即生效；工具说明同步更新。
- **修复报告核心缺口已派单却无法被 Worker 关闭**：报告作业 `needs_evidence` 产生的缺口事实（`report_gap`）由规划者通过 `add_intent.recheck` 引用并派发新意图（如 #572 回答缺口 #550）时，未同时写入 `follow_up_ids`，缺口保持 `pending` 且没有负责人，Worker 取得新证据后调用 `resolve_follow_up` 会被“只能回答当前意图接手或产生的问题”拒绝，缺口与报告永久卡住。
  - 创建 recheck 意图时，`recheck.evidence_ids` 引用的待解决缺口（`pending`，或已派发给已停止/结束意图的 `dispatched`）会自动交接给新意图并记为 `dispatched`。
  - Worker 可回答当前运行意图 `recheck.evidence_ids` 引用的待跟进问题；仍要求问题提出后新取得或独立重确认的 observed 事实。
- **修复独立复核通过后报告仍卡在「待补证」**：报告草稿曾把「证据版本 vN 的独立复核尚未通过」列为缺口，该缺口事实在证据版本变更后被标记 `superseded`；复核通过后，`releaseResolvedGaps` 只认「存在已回答（resolved）的有效缺口事实」，导致这类已无任何有效缺口的 `needs_evidence` 报告作业永远不会重新排队。现在当复核已通过、验证回执齐全且当前证据版本已无有效缺口事实时，报告作业会重新排队并受发布门保护地重写。
- **失效的复核意图不再被重跑/续作**：发现证据版本更新后，旧复核作业会被标记 `superseded`，但对应的复核意图仍可能被「重跑阻塞意图」或 `resume_intent` 重新打开，Worker 领取后 `verification_context` 找不到有效复核而空跑。`rerun-blocked`、单条重跑接口与 `resume_intent` 现在会跳过/拒绝复核作业已完成、作废或已被新版本替代的复核意图。
- **修复独立复核重试后无法提交结论**：复核意图某次 attempt 以 partial/blocked 收口时，数据库触发器会把对应 `finding_verifications` 结算为 `needs_evidence`；规划者随后重试同一复核意图的新 attempt 调 `verification_context` / `submit_finding_verification` 会被拒（“复核已结束、证据已变化或复核会话不独立”），复核永久卡在待补证。
  - `AdaptiveOrchestration.verificationContext` / `submitVerification` 现在允许同一复核意图在证据版本未变化时恢复 `needs_evidence` 的复核作业（恢复为 `running` 并清空 `finished_at`），重试 attempt 新取得的基线/证明/负对照与执行回执仍按原规则严格校验。
  - 新增回归测试 `adaptive-orchestration.test.ts` 覆盖“结算后重试 attempt 恢复并提交 verified”。
- **修复发现列表「处置」下拉无法展开**：发现列表行的处置状态选择框使用 Radix `Select` 默认的 `item-aligned` 定位且未渲染 `SelectValue`，点击后菜单不显示；任务详情发现页同样受影响。改为 `position="popper"` + `SelectValue`，与发现详情页的处理状态下拉保持一致。
- **修复部分发现证据未绑定流量**：根因是 `http_request` 返回 `capture_id`/`wire_capture_id`，而 `report_finding.traffic_refs` 要求 `traffic_id`，Worker 误以为没有可引用的流量 ID 而留空（发现 #2 证据中明确写「仅有 capture_id 而无 traffic_id」）。
  - `http_request` 返回新增 `traffic_id`（与 `capture_id` 同值）；`report_finding` / `add_hint` / `bind_finding_traffic` 的工具说明、证据指南及 Worker 提示均明确 `http_request` 的 `traffic_id`/`capture_id` 可直接作为 `traffic_refs[].traffic_id`。
  - `FindingsService.record` 在未提供 `traffic_refs` 且无 `evidence_hint_id` 时，按来源意图已采集的 HTTP 流量匹配 evidence 中出现的路径关键词自动绑定为 `supporting`，避免遗漏（显式引用优先，匹配不到则保持未绑定）。
  - 已为既有发现 #1、#2 补绑对应的 10 条、16 条已核实流量（版本升至 1，报告任务按新证据重新生成）。
- **版本与更新改为纯手动检查**：系统配置 → 版本与更新原本每 30 分钟自动检查一次正式 Release，登录后还会在后台自动检查并弹出「发现新版本」提示；现在移除全局后台检查与页面定时器，只在用户打开页面读取一次版本信息或点击「检查更新」时查询，安装仍只在点击更新后执行。
- **修复业务建模角色执行异常直接失败**：业务分析师（modeler）在深度思考或长上下文下有时把工具调用写成普通文本（DeepSeek 的 DSML 标记或裸 JSON 参数），模型以正常 stop 结束却从未真正调用 api_model_done，任务随即被标记失败「Agent 未调用 api_model_done，草稿已保留，任务未完成」（任务 #6、#7 连续复现）。
  - 建模会话结束但尚未提交 api_model_done 时，宿主追加一次有界收尾提醒，要求立即通过工具接口调用 api_model_done；检测到 DSML 标记、tool_use 标签或裸 JSON 参数等文本化工具调用时在提醒中明确指出该调用未执行，并记录 modeling_tool_call_text 事件。
  - 工作台成员列表中，业务建模子任务失败或超时的角色不再显示为「待命」，改为「已停止」并展示「执行异常/执行超时」及具体原因。

- **专项规划岗位降级状态在工作台可见**：业务逻辑研究员 / 反向探索规划师本轮未在时限内提交 `record_strategy_review(phase=final)` 时会被记为 `degraded`，此前工作台仍显示为正常待命或「处理当前任务」，隐藏了「专项规划本轮时间已用完」等异常。现在降级岗位显示为「已停止」并展示「执行异常：具体原因」，且不会被最近活动摘要覆盖。
- **修复专项规划收尾提醒过晚导致轮次频繁超时降级**：收尾 steer 原本在 `round_seconds` 到期时才发出，仅留 25 秒宽限，短于一次正常模型调用（30–80 秒），模型来不及调用 `record_strategy_review(phase=final)` 就被中止；任务 1 已累计出现 11 次降级（反向探索规划师 6 次超时、业务逻辑研究员 3 次超时等）。现在收尾提醒提前到轮次剩余约 35%（最多提前 100 秒）发出，硬超时仍为 `round_seconds + strategicWrapupGraceMs`，同时把宽限从 25 秒提高到 120 秒，给长上下文模型调用（实测单次可达 148 秒）留出真正提交 final 的时间。
- **Worker 收尾提醒同样识别文本化工具调用**：Worker 会话结束但未提交 `finish_intent` 时，收尾提醒会检测上一条回复中的 DSML 标记、tool_use 标签或裸 JSON 参数，记录 `worker_tool_call_text` 事件，并明确告知该调用未执行、必须真正调用 `finish_intent`。
- **保留 LLM 调用失败原因**：录制关闭时 `llm_usage` 仍恒记但原本不保存 error 文本；现在把失败原因写入 `performance.error`（最多 600 字符），`llm_records` 关闭时也能从用量行定位角色执行异常。
- **测试**：`studio.test.ts` 增加降级专项岗位显示断言；`llm-records.test.ts` 增加失败调用 `performance.error` 断言。
- **专项研判停用时不再误报执行异常**：专项规划在任务设置中被关闭后，正在进行的轮次会被租约校验拒绝并记为 `degraded`，工作台仍把它显示为「已停止 / 执行异常：本轮未提交完整复盘」；任务 1 实测在关闭开关时两岗位因此误报。现在专项规划关闭时，业务逻辑研究员 / 反向探索规划师显示为「已暂停 / 专项研判已停用」，且不会被历史活动摘要覆盖。
- **专项研判轮次用尽时给出明确状态**：`max_rounds` 是每个岗位在单个任务内的轮次总预算，超时降级或被中断的轮次同样计入；反向探索规划师在任务 1 用满 24/24 后工作台仍长期显示「执行异常：专项规划本轮时间已用完」。现在轮次已达上限的岗位显示「已停止 / 专项研判轮次已用完（24/24）」，不再被历史活动摘要覆盖。

## 2026.12.24 — 2026-12-29

- **修复业务建模增量提交带 `openapi` 元数据时覆盖已有草稿**：`api_model_submit` 同时传入 `openapi`（例如只更新 `info.version`）与新增 `paths` 时，服务把 `openapi` 当作完整基础文档替换现有草稿，导致此前提交的 `paths`、`components`、`servers` 等全部丢失；真实建模任务 #4 第二次提交后，首批 3 条 getuid 接口被覆盖为仅剩 `/admin/passport/login/` 1 条，但 summary 仍声称 4 路径 / 5 操作。
  - `ModelingService.submit` 将 `openapi` 作为增量补丁与现有草稿合并，再叠加本次 `paths` / `components` 分片；只提供文档头或 `info` 字段不会再清空已有接口。
  - `mergeDocument` 对 `info` 做字段级合并（如仅更新 `version` / `description` 时保留既有 `title` 等字段），`paths` 与 `components` 继续按路径 / 分段增量合并。
  - 更新 `api_model_submit` 工具说明，明确 `openapi`、`paths`、`components` 都是合并到已有草稿的增量内容，不传 `paths` 不会清空已有接口。
- **测试**：`tests/modeling-validation.test.ts` 增加 `mergeDocument` 保留既有 `info` / `paths` / `components` 的单元测试；`tests/modeling.test.ts` 新增“先提交多条路径与组件，再提交 `openapi` 元数据 + 新路径，最后再提交 `openapi` 内嵌 `paths` 与 POST 方法”的集成回归测试，断言最终发布版本保留全部 3 条路径和 4 个操作。

## 2026.12.23 — 2026-12-29

- **优化 Docker 构建缓存，避免每次发版都重装 Chromium 与搜索 venv**：此前同步版本号会修改 `pihost/package.json` 与 `package-lock.json`，使 `npm ci` 与 `node_modules` 层失效，连带排在其后的 `runtime-base` 中 Playwright Chromium（约 991 MB）、nmap、Python 搜索 venv 与 network runtime 层每次发版都重建。
  - `Dockerfile` 调整 `runtime-base` 层顺序：先完成基础 apt（合并 nmap）、按固定 `PLAYWRIGHT_CORE_VERSION` 安装 Chromium、创建搜索 venv、复制 network runtime，再复制 `node_modules` 与业务源码；`node_modules` 直接从 `backend-deps` 复制，不再依赖 `backend-check`。
  - 新增构建期版本校验：`playwright-core` 的版本必须与 `Dockerfile` 的 `PLAYWRIGHT_CORE_VERSION` 一致，否则构建失败并提示具体版本；`tests/dockerfile-runtime.test.ts` 在单测阶段同步校验两处版本。
  - `docs/docker-build.md` 补充运行镜像层缓存行为说明。

## 2026.12.22 — 2026-12-29

- **修复业务建模 `api_model_submit` 校验失败重试循环**：前置业务建模子任务的 `modeler` 反复把 `paths` 传成转义字符串、完整 URL、空字符串键、占位键（如 `paths_placeholder`）或再嵌套一层 `paths`，每次都被工具 schema / 文档校验拒绝；多次重试全部失败且不保存任何草稿，直到 900s 超时，主任务 `modeling_pending` 长期为 2，业务模型始终为空。
  - `api_model_submit` 工具 schema 允许 `paths` / `openapi` / `components` 为对象或 JSON 字符串，交给服务层解析并给出可操作的报错，而不是在 Pi 参数校验阶段直接抛出原始参数转储。
  - `ModelingService.submit` 在合并草稿前归一化无歧义的输入：解析 JSON 字符串 `paths`、解包 `{paths:{…}}` 嵌套、把与建模目标同源的完整 URL 键还原为 pathname、忽略空字符串与无内容的占位键、把有内容的空键合并到 `/`，并在返回计数中附带 `adjusted_paths` 说明；非空且非 `/` 开头的键仍按原规则拒绝，校验失败时事务保持原子性。
  - `validateDocument` 的无效路径报错改为带引号的键名并说明格式；`MODELING_EXECUTION_GUIDANCE` 明确 `paths` 必须是 JSON 对象、只提交当前修正的少量分片，禁止空键、完整 URL、占位名或再嵌套一层 `paths`。
- **测试**：`tests/modeling-validation.test.ts` 覆盖字符串、嵌套、同源 URL、空键与占位键归一化及非法键拒绝；`tests/modeling.test.ts` 新增归一化提交与 `api_model_submit` 工具调用回归用例。

## 2026.12.21 — 2026-12-24

- **修复旁问快照写入失败导致 jsonb 报错**：工具结果里混入了 Java 堆转储（`r_heapdump.out`，文件头为 `JAVA PROFILE 1.0.2\0`）的二进制字节，旁问会话保存快照时 PostgreSQL 报 `unsupported Unicode escape sequence: \u0000 cannot be converted to text`，整条 `side_question_sessions` 快照更新回滚。
  - 快照序列化在字符串清洗之外再对序列化结果做一次转义级清洗（`toJSON` 在 replacer 之前执行，可能自行注入 `\u0000` 转义）；`model`、`answer`、`error`、`usage`、`context`、`memory` 等此前直接 `JSON.stringify` 的写入一并走同一安全路径。
  - `Read` 工具遇到二进制文件（前 8 KiB 含 NUL 或命中 `.hprof`/`.jar`/`.zip`/媒体/可执行文件等扩展名）不再返回内容，只返回文件大小摘要，堆转储提示改用 MAT/VisualVM 分析。
  - `Bash` 输出中的 NUL 字节替换为 `�` 并提示模型可能读到了二进制；`Grep` 输出行同样把 NUL 替换为 `�`。
- **测试**：`tests/snapshot-sanitize.test.ts` 新增工具结果携带堆转储头与预转义 `\u0000` 的用例。

## 2026.12.20 — 2026-12-23

- **避免业务建模子任务耗尽预算后超时**：任务 17 的前置建模任务 #18 在 900s 内调用 42 次慢速模型（平均 21.2s、最长 74s、4 次失败），上下文膨胀至 263KB，进入 60s 收尾窗口后仍继续核对 `/actuator/mappings` 94 条路由并补交差异，未能在截止前调用 `api_model_done`，最终按 `timeout` 保留草稿、未发布模型版本。
  - 主阶段提示词明确收敛阈值：覆盖约 20 个以上路径或核心模块后立即 `api_model_done`，禁止为逐条比对超过 30 条的大清单或补细枝末节差异反复提交，缺口写入 summary。
  - 收尾窗口按总预算的四分之一预留（上限 120s，900s 预算由 60s 提到 120s），使慢速模型至少能完成一次收尾调用。
  - 收尾阶段只保留 `api_model_done` 工具（`api_model_submit`/`api_model_read` 等一并禁用），默认收尾轮次由 3 降到 2，强制把已提交草稿发布为版本，杜绝收尾期继续扩展。
- **测试**：`tests/modeling.test.ts` 更新预算与收尾提示词契约断言，收尾阶段新增 `api_model_submit` 禁用断言；`tests/fixtures/mock-anthropic.ts` 识别仅含 `api_model_done` 的收尾阶段。

## 2026.12.19 — 2026-12-23

- **收敛意图重叠硬拦截，消除泛化任务意图误杀**：泛化意图（`origin=seed` 或摘要以“完成任务目标：”开头）的摘要就是整份任务目标，天然包含 `/vuln`、`/api`、`/actuator`、Spring Boot、测试账号等泛词，导致具体分解方向总能凑够旧的「2 个路径 + 4 个拉丁词」被硬拦（任务 17 中登录契约与 Actuator 侦察各被误拦一次）。
  - 泛化意图只对完全相同的 `test_key` 硬拦截；其余重叠降级为 `overlap_warnings`，仍提示 Planner 先查看其进展或复用其工作。
  - 硬拦截的“强路径”只统计具体端点（≥2 段路径或带扩展名的文件），单层目录/页面（`/api`、`/assets`、`/vuln`、`/actuator`）不再单独凑数；技术栈与目标泛词（spring/boot/actuator/java/vue/heasec 等）移出拉丁特征词。
  - 保留精确重复保护：共享 ≥2 个具体端点、共享具体文件、或通配符 `/assets/*.js` 与同目录具体文件重复抓取仍硬拦截；暂停意图与不同验证方法仍只警告。
- **测试**：`tests/intent-overlap.test.ts` 更新泛化意图断言，新增任务 17 两次误杀的完整回归用例与同 `test_key` 硬拦断言。

## 2026.12.18 — 2026-12-23

- **删除任务时同步清理发起它的 Auto 助手会话用量**：Auto 操作助手通过 `spawn_task` 创建任务时，会话 ID 记录在 `tasks.original_request.conversation_id`，但 Auto 会话不在 `conversations` 表内，因此删除任务只清了任务账本，`llm_usage`/`llm_records`/`skill_usage`/`tool_usage`/`business_events` 中 `chat:conv-N` 的历史调用仍留在仪表盘「模型用量」页。
  - `cleanupTaskRows` 按 `original_request.conversation_id` 联动清理发起会话的账本与事件，并回收对应的 `pi_session_map` 记录；仅当该会话不再被其他存活任务引用时执行，避免误删共享会话。
  - `purgeDeletedTaskFiles` 在 `delete_files` 开启时同步回收 `pi-sessions/chat-conv-N` 与关联的 `btw-N-*` 会话目录。
- **测试**：`tests/task-delete-cleanup.test.ts` 新增共享会话保留、独占会话账本与会话文件清理断言。

## 2026.12.17 — 2026-12-23

- **资产与发现入库链解冻**：此前任务创建只写入 `web_targets`/`target_aliases` 而不登记 `assets`/`task_scope`，`list_assets` 空返回又提示“执行回执本身即可作为覆盖证据”，与 `record_fact` 强制要求 `asset_ids` 的校验矛盾，导致 Worker 跳过 `insert_assets`、实测覆盖和漏洞上报长期为 0。
  - 任务创建后自动把 `web_targets` 中的入口地址（按 origin 去重）登记为 `service` 资产并写入 `task_scope`，`list_assets` 开工即有真实 id；批量创建走事务的路径不受影响。
  - 修正 `list_assets` 空返回提示：明确仅靠执行回执不能计入覆盖，必须先 `insert_assets` 登记目标并获得真实 `asset_ids`，再配合 `validation.tool_call_ids` 写回事实。
  - 新增 Worker 运行时引导 `workerAssetGuidance`：开工先核对/登记入口资产，实测覆盖绑定 `asset_ids`，确认漏洞立即 `report_finding`，无需等待专项复核。该引导拼在可编辑角色提示词之后，不覆盖用户已保存的提示词版本。
- **测试**：新增 `tests/initial-task-assets.test.ts`，覆盖初始资产登记、幂等性、范围写入与空清单提示文案。

## 2026.12.16 — 2026-12-23

- **删除任务的建模事件不再残留**：`cleanupTaskRows` 除 `task`/conversation 事件范围外，同时按 `business_kind='modeling' AND business_id=任务ID` 清理建模任务自身的事件账本；`cleanupOrphanModelingData` 回收孤儿建模子任务时同样适用。此前删除建模任务后，`modeling_created`/`modeling_linked`/`modeling_failed` 等事件会留在 `business_events` 中。
- **测试**：`tests/task-delete-cleanup.test.ts` 增加建模事件的删除与存活任务保留断言。

## 2026.12.15 — 2026-12-23

- **删除任务的“同时清理关联数据”真正生效**：此前 `DELETE /api/tasks/:id` 只校验并使用 `delete_findings`，返回体里 `assets_deleted`/`assets_detached`/`traffic_deleted`/`files_deleted`/`llm_records_deleted` 全是写死的 0；仅在演示用的 mock 处理器里实现过。现在 5 个开关全部校验并实现，返回真实计数，清理失败时通过 `cleanup_warning` 明确提示。
  - 关联资产：只删除 `task_ids` 仅含本任务的资产（`assets_deleted`），共享资产仅从 `task_ids` 中移除本任务（`assets_detached`），不影响其他任务。
  - 关联流量：按资产精确主机名计算“仅本任务使用的主机”，删除 PostgreSQL `traffic_exchanges` 与 SQLite 流量库中这些主机的记录；仍被其他任务资产引用的共享主机流量保留。
  - 任务文件：直接按托管根回收工作目录上传文件、命令输出、会话/运行目录、存储产物与 SQLite 流量/Blob，并清空本任务 LLM 录制正文；删除屏障已保证停写，不再受工作区准入闸（scheduler/Agent 占用检查）阻挡。共享文件、证据引用和其他任务的产物自动跳过。
  - 关联漏洞：沿用 `findings.removeMany`，并同步清理关联报告与通知。
  - LLM 请求/响应记录：删除 `llm_records` 中本任务记录并计数。
- **删除任务时不再留下孤儿运行数据**：新增 `pihost/src/domains/tasks/delete-cleanup.ts`，删除屏障内、任务行删除前按精确事件范围清理 `business_events`（及其 `activity_queue` 投影）、`llm_usage`/`tool_usage`/`tool_calls`/`skill_usage`/`pi_session_map`、任务用量汇总、`task_assets`、任务报告、通知、绑定会话与旁路会话、PI 捕获状态，并删除不再被任何任务引用的 `explorations`（级联 `activity`/`main_sessions`/`exploration_edges`）。
- **建模残留自动回收**：任务行删除后清理 `ON DELETE SET NULL` 留下的建模运行、失效版本与无人引用的 `business_systems`；同时回收不再有父任务引用的终态建模子任务（`kind='modeling'`）及其事件/探索数据，对应业务建模页不再残留旧系统与版本。
- **测试**：新增 `tests/task-delete-cleanup.test.ts`，覆盖独占资产删除/共享资产解绑、独占主机流量删除/共享主机流量保留、事件账本与用量/会话/建模数据清理，以及另一存活任务的数据完全不受影响。

## 2026.12.14 — 2026-12-23

- **资产保留任务实际目标地址**：资产身份归一化不再把 Docker 网关或配置的主机别名改写成 `127.0.0.1`，仅将 `localhost`/`127.0.0.1`/`::1` 等本机 loopback 名称合并；任务目标 `172.18.0.1:8081` 的服务与接口资产现在以真实地址入库、展示，不再与旧任务的 `127.0.0.1` 资产混在一起。
- **`list_assets` DSL 支持主机别名匹配**：`domain`/`root_domain`/`ip`/`url` 过滤条件会按主机别名组自动扩展（如 `dsl:"172.18.0.1"` 也能命中历史上按 `127.0.0.1` 存储的资产），避免按任务目标地址查询返回 0 条。
- **意图重叠硬拦截误杀收敛**：提取词元时先剥离 URL 的 scheme 与 host:port，站点根不再被当作强路径；中文二元词只产生 `overlap_warnings`，不再参与硬拦截；硬拦截改为相同 `test_key`、共享至少 2 个具体端点/文件路径，或 1 个共享端点加至少 4 个拉丁标识词。同端点不同验证方法仍可提交。
- **专项规划轮次默认提升到 240 秒**：`round_seconds` 默认值从 180 提升到 240（上限仍为 300），旧默认 180 的实例通过迁移 `0142_strategic_round_default_240.sql` 自动升级，显式自定义值不受影响。
- **专项校验报错可操作**：`record_strategy_review`/`save_logic_scenario` 证据校验无效时逐条列出无效 id 及原因（不存在/不属于当前任务/已删除/非 active/类型不符/非 confirmed 的 observed 事实）并给出当前可引用的 id；`business_logic` 派单缺少或填错 `scenario_id`/`business_system_id` 时列出当前任务可用场景及其所属系统 id；提示词说明保存场景一次一个、步骤精炼，避免输出截断。
- **检查点与假设提交提示改进**：检查点引用不可用历史上下文时列出具体无效 `context:` 引用并提示只能照抄 `read_context` 返回的 ref；`submit_hypothesis_result` 说明强调 `verdict` 必须单独填写、`execution_ids` 只引用实际请求目标的回执（本地 grep/python 分析回执不参与 surface 匹配，无需额外凑请求）。
- **测试**：新增 `host-alias-matching.test.ts`（真实目标 host 保留、DSL 别名扩展）；`intent-overlap.test.ts` 增加中文词元/共享 host 不拦截、`test_key` 相同与双端点拦截断言；同步更新默认轮时与检查点报错断言。

## 2026.12.13 — 2026-12-23

- **假设验收放宽并给出可操作报错**：`confirmed`/`not_reproduced` 现在允许引用 1–3 条当前 attempt 的实际执行回执（三条基线/验证/负对照 observed 事实仍须各不相同，同一执行回执可支撑多个事实）；假设的 `surface` 匹配保留原有路径前缀规则，并接受同一 scheme/端口/主机的同源支撑请求（例如验证 `/vuln` 时抓取同源 `/assets/*.js`）。提交被拒时会逐条列出每个无效 `execution_id` 的具体原因（不存在、不属于当前意图、旧 attempt、未完成/后台受理、非执行工具、调用失败、目标不匹配 surface），事实无效时也会列出无效事实 id，避免 Worker 盲试或重复刷请求凑数。
- **专项规划保存 final 后立即按成功收尾**：后台监视本轮 `record_strategy_review(phase=final)`，一旦保存即结束会话并按 `reviewed` 处理，不再被 `round_seconds` 定时器标成 `degraded`；只有确实未保存 final 的轮次才会超时降级。
- **专项岗位不再自行执行侦察**：专项规划会话关闭交互式 shell 工具（`shell_open`/`shell_send`/`shell_read` 等），并在运行时提示中明确专项岗位只做研判与派单，不得亲自抓包、grep 或执行探测，需要核实细节通过 `add_intent` 交给 Worker。
- **检查点保存清洗非法字符**：旁路提问保存上下文快照前移除 `NUL`（`\u0000`）与孤立代理项，避免 PostgreSQL jsonb 报 `unsupported Unicode escape sequence` 导致整条检查点被丢弃。
- **测试**：新增 `hypothesis-acceptance.test.ts`（单回执 + 同源支撑路径验收、逐条无效回执原因）、`snapshot-sanitize.test.ts`（NUL/孤立代理项清洗）与同源 surface 匹配断言；`surface-aliases`、`task-hypotheses`、`hypothesis-completion`、`strategic-planning` 等相关测试通过。

## 2026.12.12 — 2026-12-23

- **专项规划不再被短超时打断**：单轮默认时间从 75 秒提升到 180 秒，可配置上限从 180 提升到 300 秒；已保存旧默认 75 秒的实例通过迁移自动升级到 180 秒（显式自定义值不受影响）。`round_seconds` 到点时不再立即中止会话，而是先发送一次收尾提示要求保存 `record_strategy_review(phase=final)`，给予 25 秒宽限再中止；租约与截止时间预留同步加上宽限时间。
- **决策依据校验提示更明确**：`add_intent` 的 `decision` 在 planner 与专项规划提示词、工具说明与 schema 中明确为可选字段；任务尚无 `observed` 事实时直接省略 `decision`。后端错误信息会列出当前可引用的 `observed` 事实 id，或明确提示“尚无 observed 事实，请省略整个 decision 字段”，避免用 origin 根节点/假设/inferred 节点反复试错。
- **意图去重与泛化意图重叠拦截**：新增意图重叠检测（路径/文件/中文词元），规划者或专项岗位通过 `add_intent` 提交新意图时，若与正在执行的意图（含 seed 泛化任务意图及其最近活动）共享多个明确资源或大量关键词，会拒绝并提示先查看进展、复用或改动对象/方法；部分重叠时在结果中返回 `overlap_warnings`，同一端点不同验证方法仍允许提交。
- **测试**：新增 `intent-overlap.test.ts`（词元、泛化意图拦截、暂停意图仅警告、专项参数范围）与 `planner-guards.test.ts`（无非 observed 事实时 decision 错误提示与成功路径、重叠拦截与警告）；后端类型检查、新增测试及相关专项规划/探索图测试通过。

## 2026.12.11 — 2026-12-23

- **Worker 未提交结果时保留真实原因**：`markWorkerIncomplete` 新增 `stopReason`、`lastTool`、`nudged` 诊断上下文，把实际停止原因写入 `last_error` 与 `payload.worker_completion.diagnostic`；无结果的阻塞补默认 `next_step`，规划者不再只看到笼统的“未提交显式验收结果”。
- **收尾前有界提醒**：Worker 回合结束却未调用 `finish_intent` 时，宿主追加一次收尾提示，要求其立即提交 `complete` / `partial` / `blocked`；仍未提交则按 `worker_result_missing` 阻塞，并记录是否已提醒（`after_finish_nudge`）。
- **测试**：`worker-completion.test.ts` 增加诊断字段与兜底 `next_step` 断言；后端类型检查、`worker-completion` 与 `worker-integrity` 测试通过。

## 2026.12.10 — 2026-12-23

- **旧 `deepseek` 搜索配置彻底归一**：后端在读取、测试与保存设置时均把历史 `deepseek` 值（含大小写差异）归一为内置免费搜索 `ddgs`；设置页加载与“测试当前配置”也会先归一，旧浏览器缓存页面提交 `deepseek` 时不再提示“搜索后端暂不支持”。
- **清理残留文案**：删除界面词典中未使用的 `DeepSeek` 搜索键，并更新用户指南搜索章节，不再描述已移除的 DeepSeek 搜索。

## 2026.12.9 — 2026-12-23

- **移除未实现的 DeepSeek 搜索选项**：搜索设置页不再提供 DeepSeek 提供方（后端从未实现且无密钥输入项）；历史保存的 `deepseek` 值自动回退到内置免费搜索，避免“测试当前配置”提示“搜索后端暂不支持”。

## 2026.12.8 — 2026-12-23

- **修复免费联网搜索在受限网络下不可用**：搜索脚本不再只依赖 ddgs（DuckDuckGo/Startpage 等站点在部分网络不可达，且默认 Bing 引擎被 ddgs 禁用）；改为在未配置代理时依次尝试 360 搜索与 Bing RSS，再回退 ddgs；配置代理时优先通过代理执行 ddgs，失败后再回退直连引擎。设置页“测试当前配置”与 `web_search` 工具均受益，搜索超时调整为 35 秒。

## 2026.12.7 — 2026-12-23

- **修复系统配置“检测/测试”提示 `not_found`**：补全后端缺失的 `POST /api/settings/python/detect` 与 `POST /api/settings/web-search/test` 接口。
- **Python 解释器检测**：按已保存配置、镜像内置搜索虚拟环境（`GATYUSHA_SEARCH_PYTHON`）、系统 Python 的顺序探测并返回实际可用路径，探测失败时跳过该候选；运行环境页“检测”按钮不再 404。
- **搜索配置连接测试**：按表单当前（尚未保存的）后端、代理与密钥执行一次真实搜索测试，留空密钥回退到已保存配置，并校验代理格式与后端支持情况；搜索服务页“测试当前配置”按钮不再 404。
- **测试**：新增 `settings-ops.test.ts` 覆盖鉴权、解释器检测与搜索测试参数校验；后端类型检查与测试通过。

## 2026.12.6 — 2026-12-23

- **移除任务数据回传通道**：删除遥测后端服务与策略、`/api/telemetry`、`/api/auth/telemetry-policy` 及启动接线；删除 `/system/telemetry` 页面、侧边栏“数据回传”入口和前端回传授权逻辑；登录与初始化只确认使用须知与免责声明。同时移除 `collector/` 接收端、`compose.collector.yaml`、`GATYUSHA_TELEMETRY_DISABLED` 配置与 Dockerfile 复制项。
- **清理本地回传数据**：新增迁移 `0140_drop_task_telemetry.sql`，删除任务/漏洞入队触发器、函数以及 `telemetry_*` 数据表。
- **界面语言仅保留简体中文与 English**：`LOCALES` 缩减为 `zh-CN` 与 `en`，删除其他语言词典、法律译本与动态加载分支，未知语言统一回退到 English；登录、初始化、外观设置与免责声明语言选择同步只显示两种语言。
- **更新免责声明**：第七条改为明确说明本软件不提供任务数据回传功能，同步更新英文译文与 `translations.json` 内容哈希。
- **测试**：更新语言与免责声明测试，移除遥测与 collector 专属测试；后端类型检查、免责声明与语言相关测试、中英文 i18n 检查及前端静态构建通过。

## 2026.12.5 — 2026-12-23

- **清理已删除任务的残留漏洞**：发现库允许删除关联任务已被物理删除的漏洞，不再因 `task not found` 返回 500；修复 `lockFinding`/`lockTask` 对退役任务的锁检查，单条删除与批量删除均在单事务内同时清理 `findings` 记录与对应探索节点。
- **发现页批量删除**：发现列表工具栏在勾选条目后新增“删除所选 N”按钮与二次确认对话框，调用新增的 `DELETE /api/exploration/findings` 批量接口（1-500 条，返回 `deleted` / `missing`），删除后刷新列表、分组、统计与资产树；新增八语言提示文案。
- **删除任务时同步清理漏洞**：`DELETE /api/tasks/:id` 读取删除选项，勾选“同时删除漏洞”时清理该任务全部漏洞并返回前端所需的 `DeleteTaskResult` 字段；清理失败会返回 `cleanup_warning` 并保留手动清理入口。
- **测试**：新增 `finding-delete.test.ts` 覆盖孤儿漏洞单删、批量删除与参数校验，并在 `tasks.test.ts` 覆盖删除任务连带清理漏洞；后端类型检查、相关测试、八语言 i18n 检查、前端类型检查与生产构建通过。

## 2026.12.4 — 2026-12-23

- **目标可达性预检与别名改写**：新增 `tasks/target-preflight.ts`，任务受理时对属于主机别名组（回环、`host.docker.internal`、Linux 默认网关、`GATYUSHA_HOST_ALIASES`）的目标做 TCP 探测；声明地址不可达而等价别名可达时，自动把 `web_targets`/`modeling_targets` 改写为可达地址并把映射写入 `tasks.target_aliases`（迁移 `0139_target_aliases_delivery.sql`），规划与 Worker 提示词同步注入该映射。`http_request` 在连接失败或收到 502/503/504 等网关错误时探测同主机别名，在错误或结果中返回可达地址提示，避免 Worker 长时间重试容器内不可达的 `127.0.0.1`。
- **交付提交契约与结案校验**：新增 `tasks/delivery.ts`，从原始请求解析提交契约（如 `/vuln`、`range_code`、POST + application/json）。发现被独立复核为 `verified` 后，宿主自动创建或把已有的提交意图提升为 `origin=delivery`、`scheduling_class=unlock`、优先级 9，避免提交工作排在大量普通意图之后被饿死；`completion-review` 在尚无成功 POST 提交回执（2xx 且响应 `success:true`）时拒绝结案，并把提交 POST 纳入结案 revision，GET 或失败 POST 均不计为成功。规划/目标/Worker 提示词同步说明提交方法与字段要求。
- **资产去重与覆盖统计别名修正**：`source-writes.ts` 写入 service/endpoint 的 URL 与 IP 时按主机别名组规范化（回环组统一为 `127.0.0.1`），`localhost`、`127.0.0.1` 与网关别名登记为同一资产；`receiptTargetsAsset` 支持别名主机匹配（仍要求协议、端口与路径前缀一致），使别名地址取得的执行回执能正确计入规范资产的实测覆盖。
- **测试**：新增 `target-preflight`、`delivery-contract`、`asset-alias-dedup` 用例并扩充 `task-web-targets` 的受理预检用例；后端类型检查与相关回归测试通过。

## 2026.12.3 — 2026-12-23

- **LLM 端点级并发闸门**：`endpoint-budget.ts` 新增按端点/账号共享的并发信号量（planner、worker、chat、reporter 共用，默认上限 4，可通过 `GATYUSHA_LLM_MAX_CONCURRENCY` 或 profile `retry.endpoint_concurrency` 调整），`profile-wire.ts` 在请求期间占用槽位；收到 HTTP 429/503 或网关文本型并发错误（如 `Concurrency limit exceeded for user`）时按 AIMD 降低并发并进入退避冷却，成功后逐步恢复；未产生任何已发送事件前在调用内自动重试并发错误。
- **瞬时错误分类与退避**：新增 `llm/error-classification.ts` 区分容量/网络类瞬时错误与语义类终态错误。报告作业 `finding_report_jobs` 遇到限流、并发超限、超时或连接类错误时不再消耗 attempts、不再在 3 次后落 `failed`，而是记录 `transient_failures` 并指数退避重新排队；任务意图重试对瞬时错误不消耗 attempts、写入 `not_before` 延迟领取，顶层 `seed` 意图永不自动 `exhausted`。新增迁移 `0138_transient_retry_backoff.sql`（`exploration_nodes.not_before/transient_failures`、`finding_report_jobs.transient_failures`）。
- **surface 主机别名匹配**：新增 `tasks/surface.ts`，将回环地址（`127.0.0.1`、`localhost`、`::1`）、`host.docker.internal`、Linux 默认网关及 `GATYUSHA_HOST_ALIASES` 配置的别名组视为同一目标主机；`evidence-receipts.ts` 与 `hypotheses.ts` 统一复用同一匹配实现，修复假设/资产验收因容器内外主机名不同而永久无法匹配的问题。
- **checkpoint 工具结果持久化**：工具执行结束时将结果写入 `context_documents`（`SessionContextIndex.rememberToolResult`）；`pinTools` 在当前上下文窗口缺失（已被 compaction 移出）时按 `source_key` 回退查询持久化结果，避免跨 compaction 保存检查点反复失败。
- **测试**：新增 `llm-endpoint-concurrency`、`surface-aliases` 用例，扩充 `task-host`、`finding-report-jobs`、`context-worksets` 用例；后端类型检查通过。

## 2026.12.2 — 2026-12-22

- **类型化推理与证据链收敛**：新增 `reasoning` 领域（`pihost/src/domains/reasoning/`）。封闭谓词词典与宿主规则目录支持严格规则和带 `absent` 缺省否定的 defeasible 规则（缺省前件仅以严格闭包为判定依据，闭包分两阶段计算）；提供 grounded 论证（支持 `a-to-b` / `both` 攻击方向）、证明树、证明义务与主张异议；`certify_convergence` 生成可离线复验的证书摘要（含证明树、规则与前提快照）。
- **来源与 quorum 独立复核**：类型化主张记录 `model` / `agent` / `lineage` / `attempt` 来源；证明义务支持 `quorum`、`min_models`、`min_lineages` 策略，认证时强制校验来源完整性与模型/谱系多样性，证书内嵌 quorum 快照并纳入摘要，离线复验时重算比对；`proof_status`、`open_proof_obligation` 等 7 个推理工具接入 worker 与 planner。
- **蜂群探索调度**：新增 `swarm` 领域（`pihost/src/domains/swarm/`）。信息素随半衰期蒸发，意图排序采用 UCB 并结合覆盖惩罚；按最大余数法分配 scout 数量并记录谱系；`ScoutPool` 依据 `task_swarm_state` 与 `swarm_lineages.scouts` 动态增减 worker 循环（在途意图完成后优雅退出），认领意图时支持谱系提示过滤，无匹配时回退全局。
- **收敛闸门接入**：`record_fact` 的结构化 `claim` 自动影子摄入类型化主张并沉积信息素；任务结案评审（`completion-review`）拒绝存在未关闭证明义务或未决主张异议的结案；`certifyGoal` 加锁并强制 quorum；启动时初始化推理工具目录。
- **迁移与测试**：新增 `pihost/migrations/0136_swarm_reasoning.sql`（`reasoning_claims` / `reasoning_attacks` / `reasoning_obligations` / `reasoning_challenges` / `reasoning_certificates` / `task_swarm_state` / `swarm_lineages` 及 `exploration_nodes` 信息素与谱系列）与 `0137_reasoning_provenance_quorum.sql`（来源与 quorum 列）；新增 `reasoning-engine`、`swarm-engine`、`reasoning-swarm-service` 共 28 个测试用例；后端类型检查通过。
- **版本号**：`pihost`、`web` 的 `package.json`、lockfile、`Dockerfile`、`compose.yaml`、`.env.example` 与相关文档同步更新为 `2026.12.2`。

## 2026.12.1 — 2026-12-22

- **资源级并发锁**：新增迁移 `0135_task_resource_locks.sql` 与按任务/资源键的信号量；`http_request`、`download_file`、`task_browser` 等带 URL 的执行工具按 URL origin、带 `asset_id` 的工具按资产获取租约，默认每 host 并发 2，可通过系统设置 `resource_lock_max_per_host` / `resource_lock_wait_seconds` / `resource_lock_ttl_seconds` 调整；等待超时返回可重试的 `resource-busy` 错误且不计入执行证据；租约带 TTL 与心跳，进程崩溃后自动过期释放；`claimNextIntent` 会跳过资源饱和的意图并在释放后恢复领取。新增 `pihost/tests/resource-locks.test.ts`。
- **发现级三段证据强制**：独立复核 `submit_finding_verification` 的 `verified` 结论现在必须由当前复核意图当前已认领 attempt 实际完成并取得的 baseline、proof、control 三条有效执行回执（非后台、非失败、非记录类工具）支撑，且三条事实须在各自对应回执完成后取得；可用 `execution_ids` 按顺序显式指定，省略时自动匹配。缺失或失效时拒绝并提示提交 `needs_evidence`；`finding_verifications.evidence_receipts` 保存回执快照，篡改回执、事实失效或复核意图重新认领都会在完成评审、报告发布与状态查询时降级为 `needs_evidence` 并撤回已发布报告；迁移 `0134_finding_verification_receipts.sql` 同步收紧数据库发布门禁并降级历史无回执确认。新增 `pihost/tests/finding-evidence.test.ts`。
- **统一事实写入口**：`record_fact` 支持可选结构化 `claim`（`context_key` / `subject` / `predicate` / `value`），写入即登记 `task_assertions` 并保留在事实 payload；同一上下文出现不同值时自动登记 `task_conflicts` 并创建一个独立校准意图（`scheduling_class=calibration`、`priority=9`、`derived_from` 新事实）；非法 `claim` 明确报错且不写事实。新增迁移 `0133_claim_graph.sql`（`task_assertions.intent_id` 允许为空）与 `pihost/tests/claim-graph.test.ts`。

## 2026.12.0 — 2026-12-21

- **重新规划版本号**：改用日期版本 `YYYY.MM.PATCH`，首个版本为 `2026.12.0`；`pihost`、`web` 的 `package.json`、lockfile、`Dockerfile`、`compose.yaml` 与 `.env.example` 同步更新。
- **清理仓库展示**：移除 README 顶部的 IMPORTANT 提示与仓库关系表述，仓库作为独立项目维护；删除旧的 Release 记录，保留完整 Git 历史与 AGPL 来源声明。
- **补充与原版的差异说明**：新增 `docs/changes-from-upstream.md`，并在 README 增加“与原版的差异”一节，逐项列出在线更新、数据回传、法律声明和文档变化。
- **保留安全默认**：在线更新指向 `abba-byte/Gatyusha`；任务数据回传默认关闭（`GATYUSHA_TELEMETRY_DISABLED=1`）；免责声明、`NOTICE.md` 与第三方声明保持有效。
- **验证**：后端类型检查、更新/声明/更新器测试、八语言 i18n 检查、前端生产构建与 `docker compose config` 通过。

## v1.0.0 — 2026-12-17（在线更新版）

- **恢复在线更新并指向本仓库**：默认 Compose 恢复 `updater` 服务、`GATYUSHA_UPDATE_SOCKET` 与 `update_control` / `update_backups` 卷；`updater/engine.py` 与 `pihost/src/updates/service.ts` 指向 `abba-byte/Gatyusha`，只检查并安装本仓库的正式 Release，不跟随上游更新。恢复 `docs/updates.md`、`docs/docker-build.md` 与用户指南中的在线更新说明。
- **版本号独立**：自 `v1.0.0` 起使用本仓库独立版本线，不再对齐上游 `0.3.x`；Release 标签与 `pihost/package.json` 版本保持一致，以支持在线更新。
- **保留安全默认**：继续默认关闭任务数据回传（`GATYUSHA_TELEMETRY_DISABLED=1`），保留更新后的多语言免责声明、`NOTICE.md`、README 修改声明与第三方声明说明。
- **验证**：后端类型检查、更新/声明/更新器测试、八语言 i18n 检查、前端生产构建与 `docker compose config` 通过。

## v0.3.6 — 2026-12-17（仓库修改版）

基于上游 `moyunseclab/Gatyusha` v0.3.5（`716a7bd`）的修改版本，按 AGPL-3.0-only 发布：

- **禁用在线更新器**：从 `compose.yaml` 移除 `updater` 服务及其 `depends_on`、`GATYUSHA_UPDATE_SOCKET` 挂载与 `update_control` / `update_backups` 卷；`updater/engine.py` 与 `pihost/src/updates/service.ts` 的目标仓库改为 `abba-byte/Gatyusha`，版本与更新页面提示手动升级。`docs/updates.md` 与 README 同步改写。
- **默认关闭任务数据回传**：`compose.yaml` 与 `.env.example` 的 `GATYUSHA_TELEMETRY_DISABLED` 默认值改为 `1`；`pihost/src/domains/telemetry/policy.ts` 在未设置环境变量时同样禁用，仅显式设置 `0` / `false` 才启用上游回传逻辑。
- **更新法律声明文本**：同步修改使用须知第七条回传说明、七种语言译文与 `translations.json` 哈希；回传禁用时登录页只展示普通声明确认文案。
- **补充来源与维护说明**：新增 `NOTICE.md` 与 README 顶部修改声明，保留原项目版权、AGPL-3.0-only 许可证及全部第三方声明；`AGENTS.md` 更新为本仓库维护约定，`THIRD_PARTY_NOTICES.md` 与 `docs/telemetry.md`、`docs/login-disclaimer.md`、`docs/docker-build.md` 补充仓库说明。
- **验证**：见本仓库提交说明与后续验证记录；未改变数据库结构，未新增迁移。

## v0.3.5 — 2026-12-10

修复对话 @ 引用崩溃，完善记录检索与详情读取，默认使用浅色主题。

## v0.3.4 — 2026-12-09

- 补齐任务重命名的 PATCH 接口，修复前端改名请求返回 404、无法保存的问题。改名仅更新名称及修改时间，保留任务目标和执行状态，支持中文名称及输入校验，并记录改名事件。
- 修复更新长期等待闲置会话的问题：以可追踪、持有清理入口的会话登记替代裸计数，在任务、对话及后台操作均空闲后关闭遗留闲置会话；执行中、初始化中或清理失败的占用继续阻止切换。
- 修复并发就绪检查过早放行、重复销毁未等待实际清理完成，以及会话销毁后暂停边界请求未退出的问题。等待界面新增任务、岗位、操作状态和占用时长。
- 12 项本地隔离回归通过，覆盖任务改名、升级维护、真实 PostgreSQL、Pi SDK 与本地模拟模型；前后端类型检查、前端静态构建和八语言检查通过。兼容更新控制协议 1，未修改宿主更新器、未新增数据库迁移；本次发布源码，未部署或重启现有服务。

## v0.3.3 — 2026-12-09

- 优化消息投影机制，解决历史事件积压导致对话及群聊无响应的问题。
- 新增历史自动补录、异常隔离、消息同步提示及运行监控。
- 本地隔离验证覆盖 200 万条普通事件及 5 万条历史积压、顺序补齐、重启恢复、对话与群聊送达及归档恢复；前后端类型检查、前端静态构建和八语言检查通过。扩展回归中两项旧预算／流式存储夹具在 v0.3.2 基线同样失败，未计入通过结果。
- 升级包含迁移 `0132_activity_queue.sql`，保留原始事件并后台分批核对历史；已损坏、永久缺失或曾被手工改标的历史需人工核对。沿用在线更新协议 1，本次发布源码，未部署或重启现有服务。说明见 [消息同步](docs/activity-delivery.md)。

## v0.3.2 — 2026-12-08

- 工作台将会话记录统一到群聊，简报改为仪表盘布局，改善切页后的画布恢复和异常隔离。任务浏览器支持新标签打开和当前页跳转，后台操作不再抢占正在查看的标签。
- 长任务按岗位组织上下文，保留用户补充、关键证据和未完成事项。历史原文可按引用读取，关联变化进入复查队列，检查点和交付记录不替代执行与验收。
- 本地通过后端类型检查、73 项专项测试、证据回放、前端静态构建和八语言检查。桌面及移动端完成 14 次切页回归和 10 个浏览器标签场景。真实任务的用量和耗时仍待验证。
- 升级包含数据库迁移 `0131_context_worksets.sql`，沿用在线更新协议 1。已验证 v0.3.1 客户端及宿主更新器的版本比较，更新接口测试通过。本次发布源码，未部署服务器。用户反馈的对话无响应仍待日志排查。

## v0.3.1 — 2026-12-07

### 执行路径放大布局修复

- 修复放大执行路径后标题、工具栏和画布被左侧导航遮挡的问题；放大视图脱离主内容隔离层，恢复时沿用原图组件，保留缩放、位置和选中状态。
- 恢复按钮切换为收起图标；节点详情抽屉保持在放大图上层，Esc 优先关闭详情，再恢复同屏布局。切换任务页签或卸载工作区时回收放大层和滚动锁。
- 验证：本地 Edge 受控界面覆盖桌面、放大字号和移动视口，确认侧栏不再遮挡、图实例与视口保留、无重复图数据读取，详情层、退出与回收正常；前端类型和八语言检查通过。

### Docker Go 构建源与缓存

- 统一网络运行时和指纹构建的 `GOPROXY`、`GOSUMDB`，默认代理链支持超时回退并保留官方模块校验；Compose 与新版在线更新器读取部署实例的配置，不使用下载 Release 中的环境文件。
- 分离固定 FRP／Windows 依赖、Go 模块下载与业务源码编译层，显式设置 Go 缓存目录，减少连接器或指纹源码变更后的重复下载；依赖操作有限重试，保留最终错误和 Wintun 固定校验。
- 保持传统 Docker 构建 API 和 update-control 协议 1 兼容，不依赖 BuildKit 专用挂载语法；既有宿主更新器使用新增参数读取能力须先显式手工升级，本轮未部署或重启现有服务。
- 验证：更新器 12 项及 Docker 构建合同／真实离线缓存 3 项通过，Compose 配置和 shell 语法检查通过；Linux／Windows 连接器及许可清单在已有校验缓存下编译成功。未运行完整产品镜像的冷网络构建，未宣称修复了用户现场网络。说明见 [Docker 构建配置](docs/docker-build.md)。

### 探索规划师输入与读取优化

- 统一规划输入，去除概览中重复的用户原文与近期事实副本；普通轮将冗长假设结果与冷摘要改为保留全部编号、状态及原文入口的投影，正式结案复审继续保留完整内容。
- 每轮提供当前及直接关联任务的完整事实目录、关键条件和关系；按内容、状态及关系识别变化，跨轮持久化历史轮转，固定每圈上界以避免新增信息挤掉旧事实。失败及预算退出不推进交付游标。
- 增加批量节点读取与基于当前真实上下文的条件读取；变化及授权撤销立即失效，强制全文入口保留。请求中相同读取正文保留一份完整副本，原生压缩后恢复必要全局信息；不改写原始工具结果和执行回执。
- 保留完整待验证假设调度、执行证据验收、普通与持续任务完成门；不通过更早停止任务或减少验证要求来节省用量。新阅读检查点纳入归档，兼容没有该表的旧包；工具元数据升级保留管理员编辑、绑定与启停。
- 验证：154 项定向回归按最终有效结果通过，含真实 Pi、本地受控模型／HTTP、原生压缩、假设实际验收、续作、批量滚动、知识辅助与归档；后端类型及差异检查通过。未将缺失 Importer 模块的旧迁移夹具计入，也未将重跑批次重复累计。
- 验证及边界见 [Planner 输入与读取说明](docs/planner-context-optimization.md)。新增迁移 `0129`、`0130` 随源码提供，部署升级时应用。实际模型成本降幅需同目标、同完成标准的后续对照验证。

### 执行过程中的假设验证

- 将执行中提交的待验证假设接入当前 Worker 或正常工作队列，分别保留登记、排队、运行、实际执行与验收状态；新增 `record_hypothesis`、`list_hypotheses`、`dispatch_hypothesis`、`submit_hypothesis_result`，兼容原意图假设和事实中的结构化验证假设。
- 证实与本次未复现均绑定当前假设 revision、验证 intent／attempt、基线／验证／负对照三组实际执行回执及 observed 事实；预检拒绝、管理操作、后台受理与旧材料不代替当前验证。受阻保留未完成，新证据失效或执行回执变动时需重新验证。
- Worker 完成、普通任务结案和持续任务覆盖收尾检查未验收假设；有据条件不足只授权暂停并保留问题。重派更新 revision，旧完成审查失效；无新增证据启发式不代替待验证工作验收，保留硬预算及人工暂停／停止。
- 同步八语言任务指南。闭环覆盖工具或结构化字段登记的假设，不宣称对未提交的自然语言疑点零遗漏；不扩大原授权范围或自动穷举所有变体。
- 新假设不会被同名旧完成／暂停意图吞掉；启动前预建的结构化契约随意图持久保存，实际领取时补登记。归档导出、清理及恢复保留假设与图谱负责人关系，兼容没有该表快照的旧归档。
- 验证：核心、完成门、旧入口／工具合同／归档和两条实际 Pi 本地执行链共 31 项通过；相关既有调度、报告、预算及投影回归 64 项通过。原投影夹具保留假设并补齐真实 HTTP 基线／验证／负对照、验收及审计后通过，未放宽产品门控。另有 UUID／i18n 6 项、前后端类型检查、生产静态构建和八语言完整性检查通过，均使用隔离数据库及本地受控模型／HTTP 夹具。
- 新增迁移 `0128_task_hypotheses.sql`，随源码提供并在部署升级时应用。

### 批量创建与关联建模修复

- 修复通过 HTTP 服务器 IP 访问时，浏览器缺少 randomUUID 导致批量创建在请求发送前异常退出的问题；共用兼容 HTTP 的 UUID v4 生成方法，将编号生成纳入错误提示与按钮恢复流程。
- 保留同一表单失败重试的提交编号、修改表单后换号及成功后清空的幂等行为；同步阻止重复点击，Windows 桌面沿用同一编号生成方法。
- 修复关联业务建模继承任务约束时的 SQL 参数类型冲突；继承后继续保留来源类别、引用和原文。

### 任务简报与执行追踪

- 将原“目标与范围”重构为“执行追踪”首个二级导航“任务简报”，使用浅底圆角面板与主次分栏，保留验收清单、任务说明、测试对象和操作约定；覆盖与模型用量独立分区。
- 移除“执行追踪”的重复大标题区及说明留白，保留一级入口与全部二级导航。
- 增加真实记录驱动的三项迷你趋势、模型／工具活跃度、Token 与请求采集趋势，以及当前工作状态分布；支持全程／近 30 分钟切换、选时段联动与最近 8 条关键进展跳转。目标满足比例继续单独展示，调用量和登记发现数不代表任务完成率或独立验证成果。
- 新增只读任务进展聚合接口，按完整保留记录和任务归属统计，最多 120 个时间桶，不依赖记录列表分页；区分未执行预检与实际工具执行。终态固定结束区间，归档明细不可用和采集不可用明确提示，隐藏页停止轮询，错误可单独重试。
- 保留目标、范围、约束增删改、来源原文、逐条及全部重跑、报告补齐和资产规则管理；区分部分完成、条件不足、预算耗尽，目标状态与任务结案分别说明。
- “执行追踪”按任务简报、会话活动、请求记录、文件与分析、操作审核组织。请求、产物及审批改为列表与桌面右侧详情，手机采用单份全屏详情；保留搜索、原分页、请求响应、审批快照、待处理队列及允许／拒绝操作。
- 保留 overview、traffic、sessions 及意图旧链接；新增会话活动仅在激活时挂载，隐藏分区停止相关轮询，保留编辑草稿并隔离过期响应。同步八语言界面和任务指南。
- 审批在其他窗口处理后同步选中详情的状态；桌面已选记录切换到手机宽度时，隐藏分区不再弹出遮挡当前页的详情抽屉；RTL 界面中的目标比例保持正确的分子／分母显示顺序。

### 验证范围

- UUID 与八语言前端回归 6 项、批量后端集成 6 项、目标与约束 HTTP 回归 1 项通过；批量集成使用真实 Pi 会话、本地模型夹具和受控 HTTP 请求，验证幂等、入队、实际 Worker 执行、滚动调度、截止及暂停恢复。相关旧测试夹具适配当前默认配置及显式验收契约，未放宽产品完成条件。
- 任务进展、采集聚合与任务流量隔离 12 项通过，覆盖 601 次模型调用、503 次工具调用、501 条发现的完整统计，微秒半开区间、30 分钟窗口、长任务桶上限、预检与执行区分、归档、鉴权及采集不可用降级。
- 浏览器实际组件复验非安全 HTTP 创建、丢响应后的同编号重试、表单变更和随机源异常 6 个场景；工作页 12 组检查覆盖真实图点／时段联动、过期响应、失败重试、空态，以及增删改、重跑、详情、分页、审批、隐藏页连接释放、手机／放大字体／深色／RTL 及旧链接，页面无脚本错误。
- 前后端类型检查、前端生产静态构建、八语言完整性及差异检查通过。全部验证使用隔离数据库与本地受控夹具，未使用真实外部目标或模型。

### 报告发布与验证交接

- 报告草稿与正式完成分开：当前证据版本未通过独立验证时显示“待独立验证”，关键复现或影响证据不足时显示“待补证”；保留草稿、历史正文、版本查看与整理操作。
- 报告的关键证据缺口交回原任务待跟进，派发不代表解决；任务自然结案复审核对当前发现验证及未解决缺口，暂停、停止、超时和预算退出保留已有结果，不自动恢复历史任务。
- 普通和持续任务均检查当前版本的独立复核与报告质检；目标已满足但验证受阻时，可逐发现引用新的条件证据暂停为条件不足，保留目标历史与未解决问题。核心缺口不能用原发现、旧材料或推断自证解决，需新的独立观察或本轮独立重确认。
- 旧报告写入路径同样受数据库发布门约束；历史正文保留，未通过当前验证的完成标识降为待验证。报告重新整理与自然收尾按任务锁串行受理，复核及缺口回答后重新读取证据，过期审查不能用于收尾。
- 报告作业继续仅读取已有材料；正文中的未验证边界不会自动变成任务约束或扩展授权范围。界面将报告完成标为“整理完成”，独立复核与实际影响继续按当前证据分别查看。
- 报告上下文补齐原始请求、任务目标、真实范围和用户补充，长补充支持明确标记的分页读取；保留管理员工具说明和现有更新协议。
- 同步八语言状态说明与发现指南，待验证、待补证状态可显示当前版本草稿并跟踪后续整理状态。
- 验证：本轮 62 项定向后端回归全部通过，覆盖发布门、实际读取复核证据、核心缺口原子交接与独立回答、普通／持续任务收尾、受阻暂停、重排并发、历史迁移、报告导出、归档恢复与真实 Pi 只读报告会话；旧报告收尾测试改为显式验收，未将待补证当作成功。另有 UUID／i18n 6 项、实际组件浏览器 7 组、前后端类型检查、生产静态构建和八语言完整性检查通过。测试仅使用隔离数据库与本地受控模型／数据。

### 版本与升级兼容

- 前后端包清单及锁文件、Docker 默认版本标签和默认部署镜像引用统一为 0.3.1。
- 新增迁移 `0127`–`0130`，涵盖报告验证、待验证假设与规划阅读状态；部署升级时按迁移顺序应用，保留已有任务、历史证据与人工配置。本次未向现有服务应用迁移。
- update-control 协议 1 保持兼容。既有宿主更新器需显式 bootstrap 升级后，才能读取新增 Go 构建参数；应用在线更新不会自动替换宿主更新器，操作说明见 [更新与回退](docs/updates.md)。
- 相关源码随 v0.3.1 发布；本次为源码 Release，不包含现有运行环境升级、生产部署或预构建镜像。各批验证分别记录，不累加为无重叠总数。
- 发布前检查通过：前后端类型检查、48 页生产静态构建、八语言完整性、更新器 12 项单元测试和 Linux 隔离环境中的 4 项更新接口回归，以及版本一致性、Compose 默认镜像解析和暂存差异检查。

## v0.3.0 — 2026-12-05

### 调度与执行验收重构

- Worker 明确提交完成、部分完成或条件不足；预算收尾成功不再自动代表意图完成，验收绑定执行轮次并复核证据。
- 新增保留检查点的意图续作，区分真实创建与复用节点；已验收方向有验证缺口、方法或上下文变化时可明确复核，不要求先产生结束后新证据。
- 待跟进问题在派发后仍保持未解决，必须有据回答；Worker 有剩余步骤、阻塞或负责的未解决问题时不能提交完成，最终验收与问题登记串行核对。
- 统一任务完成门；全部目标 met、阴性及受阻目标均需要对照原始请求逐目标复审，过期证据及证据关系不能用于收尾。条件不足暂停并保留现场，补齐立即恢复和不可领取排队工作的调度处理。
- 实测覆盖绑定本轮实际执行回执，保留长结果回执和归档验证快照；资产清单、历史事实与后台受理不再自动算作实测。
- 分别保存用户原始输入和模型改写目标；约束保留可核对来源，拒绝把模型推断冒充用户要求。
- 停用可确认未编辑的内置读写及关键词拦截规则，无显式人工策略时不运行模型裁判；保留人工自定义规则、授权范围、暂停停止和实际预算。
- 清理默认 Planner 固定探测次数、批量条数和 Worker 过窄执行措辞；精确升级已知历史模板与方法参考文件，保留人工编辑及历史版本。
- 本轮 31 份相关测试文件合计 127 项通过，后端类型检查及差异空白检查通过；原生会话使用本地模型夹具，Bash 与 Go 兼容回归在隔离 Linux 容器验证。
- 迁移及兼容范围见 [调度契约说明](docs/scheduler-reliability.md)，详细范围见 [本地验证记录](docs/scheduler-validation-2026-12-05.md)。本次为源码 Release，未部署，未重跑真实目标对照实验。

### 界面修复

- 修复执行路径节点详情的长文本、URL 和上游摘要横向撑开滚动内容后被裁切的问题；调整仅作用于详情区域，同时适配桌面侧栏与窄屏抽屉。
- 使用真实组件浏览器夹具核验桌面、放大字体及手机尺寸下的换行、原始数据展开和纵向滚动；前端类型检查及两项相关回归通过。尚未部署。

### 经验库精确分组

- 按完整方法正文、前提、成功与失败条件、身份及应用范围精确分组；保留全部来源、证据版本、采用反馈与逐条启停，不物理合并或删除历史记录，无数据库迁移。
- 召回候选上限按 80 个不同方法计算，避免重复来源挤占名额；组内来源验证失败时分页寻找有效来源，交付仍绑定真实记录及版本，保留原有证据和范围校验。
- 经验库列表展示方法数、来源数和各来源状态；详情支持全部来源分页、任务与发现追溯及逐条管理。旧平铺接口保持兼容，同步八语言界面与使用说明。
- 四份相关后端测试合计 23 项通过；真实前端组件浏览器夹具覆盖来源分页、逐条启停、搜索、详情切换及手机布局，前后端类型检查、八语言完整性和差异检查通过。验证使用隔离数据库与本地模型夹具，未部署，未进行生产性能测试。详见 [经验库分组说明](docs/experience-grouping.md)。

### 版本与升级兼容

- 包清单、锁文件、Docker 默认版本标签及默认部署镜像引用统一为 0.3.0。
- 新增迁移 0122–0126；保留已有任务、历史证据与人工配置，不自动重开历史终态任务。自定义 Worker 提示词应适配显式 finish_intent 契约；旧无参数收尾保留为待复审，不再自动算作完成。
- 宿主更新器及 update-control 协议 1 保持兼容，无需额外 bootstrap 升级。本次发布源码，不包含生产部署或预构建镜像。
- 发布检查通过：更新器 6 项单元测试、Linux 隔离环境中的 4 项更新接口与维护回归、前后端类型检查、前端生产静态构建、八语言完整性、版本一致性、Compose 默认镜像解析及差异空白检查。历史功能回归批次分别记录，不累加为无重叠总数。

## v0.2.3 — 2026-12-03

### 修复：任务并发上限固定为 3

- “系统设置 → 任务执行”支持自定义同时运行的主任务数量，可填写大于 3 的正整数；默认仍为 3，关闭自定义后恢复默认。
- 统一设置读写、运行参数快照、任务引擎和名额管理的并发口径，普通任务、批次任务及独立渗透对话共享配置；业务建模继续独立调度。
- 提高上限后重新检查等待队列；降低上限或恢复默认时保留运行中的任务及收尾名额，新任务等待空位，不主动中断既有工作。
- 拒绝零、负数、小数及无法安全表示的整数，非法设置不会部分写入；自定义数量重启后保留。同步八种语言及任务帮助。
- 版本号、默认镜像引用与 Docker 版本标签更新为 0.2.3。宿主更新器及 update-control 协议 1 保持兼容，无需额外 bootstrap 升级。

### 验证与部署范围

- 后端 22 项、前端 2 项测试通过；后端类型检查、前端生产静态构建和八语言完整性校验通过。
- 隔离真实 PostgreSQL 与 HTTP 设置接口验证默认 3、自定义 6、降低到 2、恢复默认、设置重载、排队、对话及收尾名额共用，业务建模独立准入和暂停恢复回归通过。执行会话使用受控夹具，不向真实目标或模型发起负载，未据此承诺高并发性能。
- 浏览器 7 组检查覆盖默认值、非法输入、6 和 12 的保存与刷新、降低上限、恢复默认及阿拉伯语移动端布局；无页面脚本错误。
- 更新接口回归夹具改为按当前包版本生成后续版本，继续验证鉴权、更新请求转发及空闲切换控制。本次发布为源码 Release，不包含现有运行环境或生产部署升级。

## v0.2.2 — 2026-12-03

### 修复：检查更新缺少操作反馈

- 手动点击“检查更新”时显示“正在检查…”并禁用重复点击，完成后明确提示当前已是最新版本、发现的新版本或检查失败原因。
- 最新版本提示带当前版本号，多次点击复用同一条提示；新增结果提示仅由手动检查触发。
- 检查中或检查失败后隐藏上一次的“当前已是最新版本”说明；缺少有效发布信息时提示暂时无法确认，避免误报。
- 同步八种语言的新提示，更新默认版本及部署镜像标记。
- 前端静态构建和八语言完整性校验通过；浏览器覆盖检查状态、重复点击、最新版本、新版本、HTTP/API 失败、缺少发布信息和阿拉伯语移动端反馈。

## v0.2.1 — 2026-12-03

### 修复：长任务页面性能与传输开销（Issue #1）

- 带内容哈希的 `/_next/static/` 资源使用一年不可变缓存，HTML 保持重新验证；缺失的静态文件返回 404，避免把回退页面缓存成脚本。
- JSON 及文本静态资源按客户端能力启用 gzip。成功的业务 GET 响应支持私有 ETag/304，按认证信息区分缓存；登录、写入和错误响应不缓存，SSE 保持流式传输。
- 人物图集由 1,531,561 字节压缩到 134,542 字节，缩小约 91.2%，保留透明背景和人物排列。
- 会话采用动态高度虚拟列表和行级记忆化；展开工具及推理记录也按视口挂载。正文按需加载并限制缓存大小，离屏后保留展开状态。
- SSE 合帧更新，断线补偿按会话批量合并；保留阅读历史时的位置、底部跟随和审批定位，修复嵌套推理列表滚动到底后的高度偏移。
- 图谱首屏使用摘要字段，选中节点后按需获取完整证据及评分依据；原完整图谱接口继续可用。补齐详情加载失败后的重试，避免摘要阶段提前读取完整评分字段造成页面错误。
- 同步八种语言的新提示，更新版本号和默认部署镜像标记。

### 验证

- 相关接口、鉴权、图谱范围隔离、更新控制及前端回归通过；后端类型检查、前端静态构建和八语言校验通过。
- 隔离浏览器夹具覆盖 4,000 条消息、2,000 对工具记录和 4,000 条推理记录。4,000 条消息在固定视口下的挂载 DOM 从 33,333 个降到 102 个，连续注入 400 条新消息后历史阅读及底部跟随正常。
- 真实 HTTP 传输验证：图谱夹具完整 JSON 为 844,040 字节，摘要为 29,770 字节；浏览器验证静态缓存命中、JSON 自动 304、完整证据显示和详情失败重试。以上为隔离夹具结果，不是 Issue 提交者生产数据的性能承诺。
- 验证范围及接口说明见 [性能验收记录](docs/performance-validation-2026-12-03.md)。本次发布不包含生产部署。

## v0.2.0 — 2026-12-03

### 新增：正式 Release 在线更新

- 登录后自动检查 GitHub 最新正式 Release，之后每 30 分钟检查一次；仅在用户点击“系统设置 → 版本与更新”中的更新按钮后安装。
- 独立更新器解析 Release 对应提交，下载并校验源码，复用本机 Docker 缓存构建新镜像，保留原镜像类型、部署参数、端口及持久化卷。
- 等待正在执行的任务、对话及报告空闲，阻止版本切换期间的新执行；自动备份数据库和运行数据，再启动并验证新版本。
- 切换失败时恢复旧版本及更新前的数据。更新器重启可接续持久化恢复；成功后清理旧容器，保留镜像、配置快照和备份。
- 更新项目 `.env` 中的镜像引用，便于后续普通 Compose 启动继续使用新版本；其余环境配置及本地业务源码保留。
- 下载、构建和等待阶段支持取消；进度、失败原因及备份位置在页面显示，刷新页面不重复提交更新。
- 同步八种语言及阿拉伯语 RTL 布局，新增 [在线更新说明](docs/updates.md)。

### 接入与验证

- 已有安装需保留原配置和命名卷，升级一次 Compose 入口；后续日常更新在界面完成。默认单应用 Compose、本项目 PostgreSQL 和运行命名卷支持一键更新，自定义部署继续提供版本检查。
- 首版使用 Release 源码自动增量构建镜像，未提供预构建镜像下载加速。
- Python 控制器 6 项、后端 28 项、前端 6 项测试及浏览器 6 组检查通过。真实 Docker 回归覆盖版本切换、账号与 JWT 保留、暂停任务保留、数据库和运行卷恢复、更新器重启恢复。
- 真实 GitHub Release 下载、提交解析和源码校验通过；类型检查、静态构建、八语言校验及 Compose 项目隔离配置检查通过。范围与边界见 [验收记录](docs/updates-validation-2026-12-03.md)。

## v0.1.0 — 2026-12-03

首次发布 GitHub Release。此版本包含当前开源代码，以及以下任务工作台修复。

### 修复

- 团队群聊点击“有新进展 · 回到最新”后持续跟随新消息和延迟加载的正文；手动上翻时保持阅读位置。
- 任务操作菜单统一图标和文字对齐，支持整行点击，创建时间与运行时长分行显示。
- 缓存命中率统一按“缓存读取 /（未缓存输入 + 缓存读取 + 缓存写入）”计算，合计与模型明细口径一致。
- 补齐目标和操作约束的增删改接口，修正返回字段，保留修改审计及任务边界校验；编辑不会自动恢复暂停或结束的任务。
- @成员区分直接咨询与工作交接，支持手动输入开头的 @岗位名或受支持的岗位 key。规划师和本任务运行中的 Worker 使用真实交接记录；登记成功不代表已经处理。
- Docker 前端构建阶段补充法律资源目录，修复读取 `disclaimer.md` 时的文件缺失错误。

### 配套更新与验证

- 同步八种语言的相关界面文案与任务使用说明。
- 前端 9 项、后端 7 项测试及 7 组浏览器回归通过。
- 后端类型检查、前端生产静态构建及 Docker `frontend-build` 阶段构建通过。
- 验证在独立本地测试环境完成；本次发布不包含生产部署。
