# Docker 构建：Go 下载源、校验与缓存

本页适用于仓库的 Dockerfile、默认 `compose.yaml` 及随项目提供的 Compose 扩展。Go 下载参数只作用于镜像构建，不改变应用运行时的模型接口或任务网络配置。

默认核心镜像需要构建 FRP 和网络连接器；指纹镜像还需要构建指纹引擎。基础镜像、Debian、npm、Python、Chromium 和其他压缩包使用各自的下载路径，Go 代理设置不会替换这些来源。

## 配置下载源

在已有部署目录的 `.env` 中设置或修改以下两项，保留原有数据库密码、镜像引用和其他部署配置：

```dotenv
GOPROXY=https://goproxy.cn|https://proxy.golang.org|direct
GOSUMDB=sum.golang.org
```

这也是构建默认值。`GOPROXY` 按顺序尝试模块代理，最后的 `direct` 表示直接访问模块源码仓库。这里使用 `|`，前一来源出现超时或其他错误时可以尝试下一来源；使用逗号时，只会在前一来源返回 404 或 410 时回退。具体语义见 [Go 模块代理配置](https://go.dev/ref/mod#environment-variables)。

`GOSUMDB` 保持 Go 公共校验数据库的身份为 `sum.golang.org`。Go 模块代理支持校验数据库代理时，Go 可通过它获取校验数据；不支持时，仍可能需要访问校验数据库自身。因此模块代理能访问，不代表所有校验请求都一定能访问。见 [Go 模块校验](https://go.dev/ref/mod#authenticating)。

如果需要显式指定该数据库的镜像地址，可以使用 Go 的“数据库身份 + URL”格式，例如：

```dotenv
GOSUMDB='sum.golang.org https://goproxy.cn/sumdb/sum.golang.org'
```

此格式保留官方校验身份，通过指定地址获取校验数据；显式地址需要在构建环境中可达。在线更新器读取已解析的字面量，配置中不要用 `${OTHER_VARIABLE}` 间接引用。

镜像继续使用项目的依赖版本、`go.mod`、`go.sum` 和 Go 模块校验。下载内容不匹配时应修正下载源或网络问题，不应以关闭校验、删除锁定文件或直接接受不同哈希作为修复方法。网络运行时附带的 Wintun 压缩包也继续验证固定 SHA-256。

## 手工构建

Compose 会将项目 `.env` 中的同名参数映射到 `build.args`：

```sh
docker compose build gatyusha
```

使用随项目提供的指纹镜像时，保留相同的基础 Compose 文件，构建参数会一并合并：

```sh
docker compose -f compose.yaml -f compose.fingerprints.yaml build gatyusha
```

直接调用 `docker build` 时，Dockerfile 不会自行读取 `.env`。需要使用自定义值时，显式传入参数；包含 `|` 的值应加引号，避免被终端解释为管道：

```sh
docker build --target core \
  --build-arg 'GOPROXY=https://goproxy.cn|https://proxy.golang.org|direct' \
  --build-arg GOSUMDB=sum.golang.org \
  -t gatyusha:local .
```

终端中已导出的同名变量可能覆盖 Compose 从 `.env` 取得的值。希望手工构建与在线更新使用相同设置时，以部署目录的 `.env` 为准，并检查终端是否另有覆盖。

## 在线更新的配置来源

新版宿主更新器通过 Docker Engine API 构建应用镜像。它从当前部署目录的 `.env` 读取 `GOPROXY`、`GOSUMDB` 白名单参数，再与所选 Release 的版本号及提交号一起传给构建器：

```text
部署目录 .env ── Compose build.args ── 手工镜像构建
       └─────── 宿主更新器白名单 ──── 在线更新构建
```

在线更新使用部署实例自己的 `.env`，不会采用下载的 Release 源码中的 `.env`，也不需要给应用容器或 `updater.environment` 增加这两个变量。构建下载参数与数据库凭据等应用环境参数分开处理。已有在线更新支持范围仍以 [版本与在线更新](updates.md) 为准；自定义环境文件不自动纳入这一读取路径。

### 已有更新器需要一次手工升级

在线更新替换应用镜像，不会自动覆盖部署目录中的宿主更新器源码。旧更新器不会仅因应用版本升级而获得新的构建参数读取逻辑。

管理员需要沿用 [首次接入流程](updates.md#首次接入)，在保留原 `.env`、命名卷和本地修改的前提下，按既有源码管理流程同步包含本改动的 `updater/`、Dockerfile 和 Compose 配置。不要用强制重置或覆盖 `.env` 的方式取得默认值。确认没有更新作业正在执行后，重新创建更新器服务以加载新代码：

```sh
docker compose up -d --no-deps --force-recreate updater
```

此步骤是宿主更新器的一次显式升级；更新控制协议继续保持 1。取得新版更新器后，日常应用更新仍在界面执行。本次代码修改不表示已有运行实例已经升级或部署。

## 缓存行为

Go 构建使用兼容现有更新器构建路径的普通 Docker 分层，不要求 BuildKit 专用的 `RUN --mount=type=cache`：

- 先复制 Go 模块清单并下载依赖，再复制业务源码；只修改源码时，可复用未变化的模块下载层。
- 固定版本的 FRP 构建单独成层，避免每次修改本地连接器源码都重新安装 FRP。
- Go 模块和编译缓存使用显式目录。缓存是否能被复用，仍取决于对应 Docker 层、基础镜像和构建输入是否匹配。
- 运行镜像（`runtime-base`）将很少变化的步骤放在前面：基础 apt 工具（含 nmap）、固定 `PLAYWRIGHT_CORE_VERSION` 的 Chromium、Python 搜索 venv、network runtime，之后才复制 `node_modules` 与业务源码。`node_modules` 直接从 `backend-deps` 阶段复制，不经过会因源码变化而重跑类型检查的 `backend-check` 阶段。
- 因此只改业务源码或仅同步发布版本号时，Chromium 与搜索 venv 层可以继续命中缓存；升级 `playwright-core` 时必须同步修改 `Dockerfile` 的 `PLAYWRIGHT_CORE_VERSION`，构建会校验两者一致。

修改依赖清单、下载源或相关构建步骤会使对应缓存层失效。更换构建器、清理构建缓存或使用 `--no-cache` 也可能重新触发下载。不能据此承诺所有编译缓存都能跨源码修改自动保留，也不能承诺离线构建或固定加速比例。缓存不替代模块校验，也不存放在应用的任务数据卷中。

## 排查下载失败

使用完整构建输出区分失败发生在基础镜像、模块下载、校验还是编译：

```sh
docker compose --progress plain build gatyusha
docker compose logs --tail=100 updater
```

若错误指向 `sum.golang.org`，应检查代理的校验数据库支持或该地址的网络可达性；只修改模块下载代理不一定足够。校验不匹配与普通超时应分别处理。首次构建或缓存失效后仍需下载依赖；遇到网络失败时，不必先删除已有构建缓存。
