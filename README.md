# 数据分析 Agent 工作台

用中文提出业务问题，Agent 会在当前项目中寻找数据，核对指标口径，在 Briefer 笔记本里执行 SQL 或 Python，并用 Graphic Walker 展示分析结果。你可以打开每个分析步骤，查看代码、数据表和图表，也可以手动编辑笔记本。

## 容器部署（推荐：单套全栈 Compose，三种入口）

仓库提供统一的全栈 Docker Compose 部署配置 [deploy/docker/compose.yaml](deploy/docker/compose.yaml)，覆盖网站（`dsh-web`）、Briefer API（`briefer-api`）、数据 API（`data-api`）、私有 Python SQL 连接器（`data-connector`）、Jupyter 内核（`jupyter`）、私有量化引擎（`quant-engine`）以及两套 PostgreSQL + pgvector 数据库（`briefer-db`、`data-db`）。

- **首版支持范围**：Windows 11 x64（Docker Desktop WSL2 后端）、Ubuntu 24.04 x64（Docker Engine + `docker compose` 插件）及已有 Linux x64 Docker 环境。首版不支持 Windows Server、ARM64、Kubernetes 或公网多用户部署。
- **零宿主机开发环境**：依赖安装与 Briefer / 前端编译均在镜像构建阶段完成；目标机器不需要 IDE、Node.js 或 Python，也不需要现场编译 Briefer。数据库迁移与实例密钥初始化在容器启动阶段自动且幂等完成，重复启动不会覆盖已有数据或重置密钥。
- **默认网络边界**：网站入口固定绑定宿主机回环地址，默认端口为 `127.0.0.1:3081`；数据库、Jupyter、Briefer API、数据 API、Python 连接器和量化引擎均不向宿主机发布端口。所有持久数据使用 Docker 命名卷（不依赖宿主机绑定挂载路径，兼容含空格和中文的安装目录）。

试用机只需 `README.md`、对应的启动脚本及 `deploy/docker/compose.yaml`（保留目录结构）；直接用 Compose 时无需脚本。可从可访问的镜像仓库拉取，或用下文的 `docker load` 导入由维护者提供的镜像包。镜像未公开或无拉取权限时，默认仓库命令不会成功。

如需修改默认镜像版本或本机端口，可参考 [deploy/docker/env.example](deploy/docker/env.example) 复制为 `deploy/docker/.env`（已被 `.gitignore` 忽略，切勿提交）。

### 入口 1：Windows 11 x64（Docker Desktop + WSL2）

前提：已启用 WSL2，并安装开启 WSL2 后端（Linux 容器模式）的 Docker Desktop。在 PowerShell 中进入安装目录（支持包含空格或中文的路径）：

```powershell
# 使用已发布的版本化镜像启动
.\deploy.ps1

# 若镜像尚未发布到镜像仓库，可在包含源码的仓库根目录先本地构建再启动
.\deploy.ps1 up -Build
```

### 入口 2：Ubuntu 24.04 x64（Docker Engine + Compose v2）

前提：已安装 Docker Engine 28.0.0 或更新版本及支持 `up --wait` 的 `docker-compose-plugin`，当前用户可执行 `docker info`。旧版 Docker Engine 的回环端口绑定不能作为局域网隔离保证。

```bash
# 使用已发布的版本化镜像启动
./deploy.sh

# 若镜像尚未发布到镜像仓库，可在仓库根目录先本地构建再启动
./deploy.sh up --build
```

### 入口 3：已有 Docker 环境（直接使用同一份 Compose 与版本化镜像）

无需使用 `deploy.sh` 或 `deploy.ps1`，直接基于同一份 Compose 和指定版本启动（无需 Node.js、Python 或源码树，只需 `compose.yaml` 与对应版本镜像）：

```bash
DAA_IMAGE_PREFIX=ghcr.io/enternalna-koh/data-analysis-agent \
DAA_IMAGE_TAG=0.1.0 \
docker compose -f deploy/docker/compose.yaml up -d --wait
```

若要获取本次启动的私有登录链接（包含凭据，请仅在自己的浏览器打开，切勿提交或分享）：

```bash
# Linux / macOS
docker compose -f deploy/docker/compose.yaml logs dsh-web | grep 'dsh web:' | tail -n 1
```

```powershell
# Windows PowerShell
docker compose -f deploy\docker\compose.yaml logs dsh-web | Select-String 'dsh web:' | Select-Object -Last 1
```

使用脚本入口时，也可以随时运行 `./deploy.sh url` 或 `.\deploy.ps1 url` 重新查看登录链接。默认自带 Chinook 示例库，手动运行 SQL、Python 单元和图表无需先配置 AI 模型密钥；需要 AI 对话时再在网站模型设置中配置模型服务与 API Key。

### 使用本地镜像包（无需源码或镜像仓库登录）

维护者构建后可用 `docker image save -o daa-images.tar` 打包同一版本的六个应用镜像（在命令末依次列出 `web`、`briefer`、`data-api`、`connector`、`jupyter`、`quant-engine` 的完整镜像名与标签）。镜像包不包含实例数据或登录凭据。双数据库共用一个固定摘要的 pgvector 镜像；不带该镜像的包首次启动仍需从 Docker Hub 拉取它，不需要登录应用镜像仓库。

在试用机上执行：

```bash
docker image load -i daa-images.tar
export DAA_IMAGE_PREFIX=daa-release-local DAA_IMAGE_TAG=0.1.0-rc.qa
./deploy.sh
# 或替代上一行：docker compose -f deploy/docker/compose.yaml up -d --wait --pull never
```

```powershell
docker image load -i .\daa-images.tar
$env:DAA_IMAGE_PREFIX = 'daa-release-local'
$env:DAA_IMAGE_TAG = '0.1.0-rc.qa'
.\deploy.ps1
# 或替代上一行：docker compose -f deploy\docker\compose.yaml up -d --wait --pull never
```

这里的前缀和标签是示例，必须与收到的镜像包一致。不要加 `--build` / `-Build` 或 `--pull` / `-Pull`。

使用 `--pull never` 前，还须确认 Compose 引用的 pgvector 完整摘要可由本机识别。若包包含该镜像，但 `docker image load` 只显示镜像 ID、未注册仓库名，则仅给确切摘要的本地镜像补标签，再检查完整引用（Linux Bash 和 PowerShell 通用）：

```text
docker image tag sha256:cd4ccfdaf62cbfeb5c6ee19ef0dd663406d4ed740c320b324d016a90e85385b3 pgvector/pgvector:pg17
docker image inspect pgvector/pgvector:pg17@sha256:cd4ccfdaf62cbfeb5c6ee19ef0dd663406d4ed740c320b324d016a90e85385b3
```

如完整引用仍无法识别，单独联网拉取它（`docker compose -f deploy/docker/compose.yaml pull briefer-db`），不要用不同摘要的镜像替代。

### 日常运维：状态、日志、停止与重启

```bash
# 查看服务状态与健康检查
./deploy.sh status          # Windows: .\deploy.ps1 status
docker compose -f deploy/docker/compose.yaml ps

# 查看实时日志（可指定单个服务，如 dsh-web、briefer-api、data-api、data-connector、jupyter）
./deploy.sh logs            # Windows: .\deploy.ps1 logs
./deploy.sh logs dsh-web    # Windows: .\deploy.ps1 logs dsh-web
docker compose -f deploy/docker/compose.yaml logs -f

# 停止或移除容器（不会删除持久化数据卷；切勿随意加 -v / --volumes）
./deploy.sh stop            # Windows: .\deploy.ps1 stop
./deploy.sh down            # Windows: .\deploy.ps1 down
docker compose -f deploy/docker/compose.yaml down
```

### 量化 Agent V2

量化引擎提供历史时点数据湖、因子检验、A 股组合回测、ETF 组合研究、实验审查和盘后模拟账本。全栈 Compose 会启动私有引擎并生成服务令牌。源码分支可在本地构建对应镜像。独立开发环境可通过 QUANT_ENGINE_URL 和 QUANT_ENGINE_TOKEN 接入引擎。

已有实例保留原来的 profiles/web/cordis.patch.yml。升级后如需启用量化角色，请先备份现有配置，再从仓库的 deploy/codespaces/cordis.patch.yml 合并两条量化预设及数据分析师的两个委派入口。

### 持久化范围、备份与恢复

数据按默认 Compose 项目名 `data-analysis-agent` 保存在以下命名卷中：

| 命名卷 | 保存内容 |
| --- | --- |
| `data-analysis-agent_briefer_db_data` | Briefer PostgreSQL（笔记本、文档、Yjs 状态） |
| `data-analysis-agent_data_db_data` | 数据平台 PostgreSQL（Chinook 示例、数据目录、语义模型、加密后的连接配置） |
| `data-analysis-agent_data_files` | 上传的 Excel / CSV / JSON 原始文件 |
| `data-analysis-agent_briefer_runs` | 笔记本执行回执与输出产物 |
| `data-analysis-agent_jupyter_kernels` | Jupyter 内核工作目录 |
| `data-analysis-agent_dsh_home` | 网站应用配置（含 `profiles/web/cordis.patch.yml`）、模型凭据、会话与附件 |
| `data-analysis-agent_dsh_runtime` | 分析工作台项目状态、图表、报表与笔记本草稿 |
| `data-analysis-agent_app_secrets` | 实例密钥与数据库连接 AES-256-GCM 加密密钥（`master/secrets.json`），必须离线妥善保管 |
| `data-analysis-agent_quant_lake` | 量化历史数据、实验登记和模拟账本 |

**一致性备份（Linux / 已启用 Docker Desktop 集成的 WSL2 Bash）**：在交付目录执行。先停下网站、API、连接器、内核和量化引擎，再做两套数据库转储和卷归档，避免两者来自不同写入时刻。期间不要启动其他写入进程。归档在仓库外，含密钥与凭据，须妥善保管，不能提交或分享。

```bash
(
  set -eu
  umask 077
  backup=$(mktemp -d "$HOME/daa-backup.XXXXXXXX")
  project=data-analysis-agent # 若已自定义项目名，这里填写要备份的实例
  dc() { docker compose -p "$project" -f deploy/docker/compose.yaml "$@"; }

  dc stop dsh-web briefer-api data-connector data-api jupyter quant-engine
  dc exec -T briefer-db pg_dump -U briefer -d briefer -Fc > "$backup/briefer-db.dump"
  dc exec -T data-db pg_dump -U dsh_data -d chinook -Fc > "$backup/data-db.dump"
  for vol in data_files briefer_runs jupyter_kernels dsh_home dsh_runtime app_secrets quant_lake; do
    docker run --rm -v "${project}_${vol}:/src:ro" alpine:3.20 \
      tar -czf - -C /src . > "$backup/${vol}.tar.gz"
  done
  printf '备份目录：%s\n' "$backup"
  dc up -d --wait
)
```

如果备份出错，先检查报错和备份内容；应用可能仍然停止。确认后，按原项目的启动命令恢复服务。Windows 请在 WSL2 Bash 运行这两组命令，不要用 PowerShell 5.1 的文本重定向读写二进制转储或归档。

**恢复到新的空白实例（Linux / WSL2 Bash）**：使用与备份相同的镜像版本。将 `backup` 改成上一步输出的目录，`target` 改成从未使用的项目名；恢复目标使用独立命名卷，默认用另一回环端口。不要对正在使用的实例执行。

```bash
(
  set -eu
  backup="$HOME/daa-backup.XXXXXXXX"
  target=data-analysis-agent-restore
  dc() { DSH_PORT=3082 docker compose -p "$target" -f deploy/docker/compose.yaml "$@"; }

  if docker volume ls -q | grep -q "^${target}_"; then
    echo '恢复目标已有卷；请使用全新的项目名。' >&2
    exit 1
  fi
  # 只由 init 预建空卷；先创建应用容器可能从镜像向卷填充默认文件。
  dc create --no-build init
  for vol in data_files briefer_runs jupyter_kernels dsh_home dsh_runtime app_secrets quant_lake; do
    docker run --rm -i -v "${target}_${vol}:/dst" alpine:3.20 sh -ec \
      'test -z "$(ls -A /dst)" || { echo "Refusing to overwrite a non-empty volume" >&2; exit 1; }; tar -xzf - -C /dst' \
      < "$backup/${vol}.tar.gz"
  done
  dc up -d --wait briefer-db data-db
  dc exec -T briefer-db pg_restore -U briefer -d briefer --exit-on-error --single-transaction < "$backup/briefer-db.dump"
  dc exec -T data-db pg_restore -U dsh_data -d chinook --exit-on-error --single-transaction < "$backup/data-db.dump"
  dc up -d --wait
  printf '恢复实例入口：http://127.0.0.1:3082\n'
)
```

恢复后用该项目的 `dsh-web` 日志取得私有链接：日志内为容器端口 `3081` 时，仅将浏览器地址的端口改为 `3082`。验证之前不要删除源卷。`jupyter_secrets` 和 `quant_secrets` 是派生卷，`init` 从已还原的实例密钥重新生成。

### 升级与回滚

每次升级前都必须先完成上方「一致性备份」（两套数据库转储 + 7 个命名卷含 `app_secrets`）。生产与试用部署都应锁定明确版本号与摘要，不使用 `latest`。

**单独更新兼容的 Jupyter**：可在同一份环境文件设置 `DAA_JUPYTER_TAG`，其优先级高于 `DAA_IMAGE_TAG`，只对 `jupyter` 的构建和启动生效。若使用对应 `DAA_JUPYTER_DIGEST`，需同时更新摘要。整栈升级或回滚前移除独立标签，否则仍会沿用旧覆盖值。请使用全新标签，切勿覆盖正在使用的镜像。更新 Jupyter 前保存笔记本并停止运行中的任务。

**升级步骤**：

1. 按上方「一致性备份」导出当前实例，并核对 `briefer-db.dump`、`data-db.dump` 与当前版本所需的卷归档均非空（启用量化引擎的版本共 7 份）。
2. 下载目标版本的交付包，替换 `deploy/docker/compose.yaml`（或在 `deploy/docker/.env` 中更新目标 `DAA_IMAGE_TAG` 及该版本发行说明公布的 6 项 `DAA_*_DIGEST` 摘要，切勿使用 `latest`）。
3. 拉取目标版本镜像并原地重建启动（数据卷与实例密钥保持不变，`briefer-migrate` 会幂等执行增量迁移，`dsh-web` 会按 `.image-build-id` 刷新前端依赖而不覆盖用户配置）：

```bash
DAA_IMAGE_TAG=0.2.0 docker compose -f deploy/docker/compose.yaml pull
DAA_IMAGE_TAG=0.2.0 docker compose -f deploy/docker/compose.yaml up -d --wait
```

使用脚本入口时也可执行 `DAA_IMAGE_TAG=0.2.0 ./deploy.sh up --pull` 或 `$env:DAA_IMAGE_TAG='0.2.0'; .\deploy.ps1 up -Pull`。升级完成后核对 `./deploy.sh status`、重新打开网站并检查已有笔记本与数据表。

**回滚步骤（切勿把回退镜像当成回退数据库）**：

回退容器镜像版本**不会**撤销已经执行过的 PostgreSQL 结构迁移（如 Briefer 的 Prisma 迁移或数据平台表结构变更），也不会撤销升级期间写入的新数据。

- **无数据库迁移变更时（经新版本发行说明明确确认未变更表结构）**：切回旧版本 `compose.yaml`（或旧版本 `DAA_IMAGE_TAG` 与对应 `DAA_*_DIGEST`），执行 `docker compose -f deploy/docker/compose.yaml up -d --wait` 即可回退应用镜像。
- **已发生数据库迁移或升级后状态异常时（推荐的可靠回滚路径）**：
  1. 先停止异常实例，不要立刻删除旧卷，便于保留排错现场：
     ```bash
     docker compose -f deploy/docker/compose.yaml stop
     ```
  2. 使用**升级前旧版本**的交付文件（锁定旧版本号与摘要），按上方「恢复到新的空白实例」步骤，把升级前备份的 `briefer-db.dump`、`data-db.dump` 和旧版本所需的卷（含 `app_secrets`）恢复到一个全新的项目名（例如 `data-analysis-agent-rollback`）。
  3. 登录恢复实例，确认历史笔记本、SQL/Python 输出、图表与外部连接凭据完整可用后，再按需调整回原端口并手工清理失败实例。

### 可复现镜像构建与打版本流程

多阶段构建定义在 [deploy/docker/Dockerfile](deploy/docker/Dockerfile)，通过 [deploy/docker/build-images.sh](deploy/docker/build-images.sh)（或本地覆写文件 [deploy/docker/compose.build.yaml](deploy/docker/compose.build.yaml)）构建 6 个 `linux/amd64` 版本化镜像（`web`、`briefer`、`data-api`、`connector`、`jupyter`、`quant-engine`），构建过程使用 [.dockerignore](.dockerignore) 与 `scripts/prepare-briefer.mjs --source-only`，确保构建缓存与镜像中不包含 `.runtime/`、密钥或运行数据。

```bash
# 仅在本地构建并打版本标签（默认不推送镜像）
bash deploy/docker/build-images.sh --tag 0.1.0 --prefix ghcr.io/enternalna-koh/data-analysis-agent

# 或通过 Compose 覆写文件本地构建
DAA_IMAGE_TAG=0.1.0 docker compose -f deploy/docker/compose.yaml -f deploy/docker/compose.build.yaml build
```

需要推送至镜像仓库时，显式登录并附加 `--push` 参数，或在 GitHub 仓库中使用手动/Tag 触发的 [.github/workflows/docker-images.yml](.github/workflows/docker-images.yml)。

## 开发环境（Dev Container / Codespaces）

原有开发容器流程保持不变。仓库提供 Linux 开发容器（[.devcontainer/devcontainer.json](.devcontainer/devcontainer.json)）。Windows 和 macOS 可以用 VS Code 的 Dev Containers 扩展配合 Docker Desktop，GitHub 上可以直接使用 Codespaces。首次构建需要联网获取锁定的依赖、Briefer 源码和容器镜像。

1. 用 VS Code 打开仓库根目录，执行 **Dev Containers: Reopen in Container**。在 GitHub 上也可以从仓库的 **Code → Codespaces** 创建实例。
2. 等待容器完成初始化。环境会安装 Node.js 24、Python 3.12 和构建依赖，启动两个 PostgreSQL 实例、Python 服务、Briefer 和网站。初始化失败后，在**容器终端**执行 `bash deploy/codespaces/setup.sh` 重试。
3. 在容器终端运行 `node deploy/codespaces/status.mjs` 查看服务状态，再运行 `node deploy/codespaces/open.mjs` 获取本次启动的登录链接。在本地打开转发的 3081 端口，在 Codespaces 中打开它的私有转发地址。登录链接包含凭据，请仅在自己的浏览器打开。
4. 需要 AI 对话时，在网站的模型设置中配置可用的模型服务和自己的 API Key。手动运行示例 SQL 和编辑图表可以先于模型配置完成。

再次打开已有环境会自动恢复服务，也可以在容器终端运行 `bash deploy/codespaces/start.sh`。默认只转发网站端口 3081。项目数据、笔记本、模型配置和上传文件保存在本实例的运行目录，迁移这些数据需要单独备份。

## 做一次分析

1. 进入 **数据分析**，新建笔记本。开发环境和默认容器部署均自带 Chinook 音乐商店示例库，初次体验可以直接使用。
2. 在左侧对话中输入 **“帮我分析不同音乐流派的销售额，列出前十名并画图。”** 主 Agent 查找数据。语义建模 Agent 负责检查表关联、指标和聚合粒度，需要发布时在工作台确认。Notebook Agent 执行查询并保存结果。
3. 在右侧检查 SQL 结果和图表。这个例子可以沿着销售明细、曲目、流派三张表核对来源，销售额按明细单价乘以数量后求和。Notebook 提供代码和表格，仪表板可展示指标卡和 GW 图表。
4. 想用自己的数据时，可以在数据源管理中添加连接，或在对话中上传 Excel / CSV。文件预览、工作区共享数据集和写入业务数据库是三个操作。写入业务库时需指定目标并使用具备相应权限的连接。

报警报表使用通用空模板，按本次输入中的线体、工站和异常描述生成汇总及明细。内置示例数据库为 Chinook，业务表、历史会话和已保存的笔记本由每个实例自行管理。[报警报表字段和口径](analysis-contracts/ALARM_REPORTS.md)

## Semrush 外贸选词与选品

1. 打开 **数据分析**，上传从 Semrush 导出的逐关键词 SEO 明细（UTF-8 CSV 或 XLSX）。没有真实文件时，可用 [合成关键词样例](tests/fixtures/semrush/keyword-magic-en.csv)。需要竞品缺口或跨期变化时一并上传对应文件，说明己方域名或哪份是历史快照。同一组比较应来自同一市场、设备和覆盖范围。
2. 对主 Agent 说：**“用这份 Semrush 表分析外贸选词和候选品，在当前 Notebook 展示词簇表、KD × 机会分，并导出 Excel。不要入库。”** 多 Sheet 先选表；币种或市场不确定时不要默认美元或美国。只要词包可说 **“只清洗并导出 Excel，不建 Notebook。”**
3. 在 Notebook 核对行对账、词簇与象限分界，登录后下载 5 张工作表的词包（附历史快照为 6 张）。把 SEO/Ads 建议当成测试方案，用自己的询盘、转化与履约数据验证，不将词量或分数当销量、利润或回报。默认只保存项目文件与 Notebook，不建业务表、不写业务数据库、不调用 Semrush API。

表型、字段及限制见 [Semrush 工具和数据口径](analysis-contracts/SEMRUSH_TRADE.md)。构建后可独立运行 `node --test tests/semrush-workflow.test.mjs`，无需模型或业务库。若验收环境的 Python 已有 `pandas` 和 `openpyxl`，可设 `SEMRUSH_QA_PYTHON` 为该解释器的绝对路径，同一次集成测试会实际读取词簇 JSON 和验证两种 Excel 文件；不设时运行 Node 侧验收。

## 量化研究与风控审计（回测 / 多因子 / 组合配置）

1. 打开 **数据分析**，上传历史行情、多标的因子面板或多资产收益率／净值宽表（UTF-8 CSV 或 XLSX）。没有真实数据时，可用仓库内置合成夹具：[单标的趋势行情](tests/fixtures/quant/single-ohlcv-trend.csv)、[多因子面板](tests/fixtures/quant/factor-panel-multi.csv) 或 [多资产收益率矩阵](tests/fixtures/quant/multi-asset-returns.csv)。
2. 对主 Agent 说：**“先探测这份量化数据，检查频率、缺失和疑似除权跳空，再做策略回测审计 / 截面多因子体检 / 多资产 OOS 组合风控，在 Notebook 画图并导出审计 Excel，不要入库。”**
3. 回测默认强制 `T` 日信号在 `T+1` 执行（`shift(1)`）并输出零摩擦 / 基准摩擦 / 2× 压力摩擦与 IS/OOS 衰减；因子检验采用严格 Point-in-Time 截面标准化与历史已实现 ICIR 合成；组合配置基于 OOS 滚动 Ledoit-Wolf 收缩协方差再平衡并诊断下跌日尾部相关性与 VaR/CVaR。普通研究只保存项目文件与受控 Excel，不写业务数据库，不执行自动交易，历史回测不代表未来实盘收益。

**宽表单位须先确认：** `matrixValueKind: "price"` 表示价格／净值，`"return"` 表示单期收益率（`0.01` 表示 1%）；宽表基准另填 `benchmarkMatrixValueKind`。未确认时只可探测，不能分析或导出。结果会标明回测是否因缺少同口径开盘价而使用收盘近似、因子分组是否因持仓缺数而不报收益，以及包含首次建仓的费用。

口径与边界见 [量化研究契约](analysis-contracts/QUANT_RESEARCH.md)。构建后可运行 `node --test tests/quant-research.test.mjs tests/quant-workflow.test.mjs` 独立复测（设置 `QUANT_QA_PYTHON` 可启用 Python `pandas` 与 `openpyxl` 实测）。

## 项目结构

| 目录 | 维护内容 |
| --- | --- |
| `integrations/agent-presets/`、`integrations/dsh-plugins/` | 主 Agent、专家角色、工具授权与宿主注册 |
| `semantic-modeling/`、`data-platform/semantic/` | 语义建模工作流、校验、审核与发布 |
| `data-platform/` | 数据目录、数据库连接、SQL 查询、Python 连接服务和示例种子 |
| `briefer-integration/`、`integrations/briefer-extensions/` | 笔记本、执行队列、结果保存与原生编辑器集成 |
| `graphic-analysis/`、`graphic-walker/`、`packages/table-sdk/` | 图表计算、GW 工作台、结果表格和 Excel 读写 |
| `analysis-contracts/` | Agent 工具与业务操作共用的参数契约 |
| `deploy/docker/`、`deploy.sh`、`deploy.ps1` | 全栈容器 Compose、多阶段镜像构建、幂等初始化与跨平台部署入口 |
| `scripts/`、`deploy/codespaces/` | 构建、依赖适配、开发容器启动和状态检查 |

## 开发与测试

在仓库根目录执行以下命令。基础回归使用 Node.js 24 和两份 npm 锁文件，使用本地测试数据，不需要模型密钥。

```sh
npm ci
npm ci --prefix data-platform
npm test
```

在完成初始化的开发容器中，运行 `npm run build:analysis` 重新构建分析界面，运行 `npm run test:built` 检查工具注册、权限边界和构建后的组件，运行 `node deploy/codespaces/verify.mjs` 核对发布所需文件和模板。服务启动失败时先用 `node deploy/codespaces/status.mjs` 找到未就绪的服务，在 `.runtime/cloud/` 中查看对应日志。日志和 `open.mjs` 的输出可能带有登录信息。

## 依赖与许可

Briefer 固定到提交 `2ee5e84b2b40a065cbe37f780e27c228dcbf9174`，安装或构建镜像时下载上游源码并应用仓库中的适配。相关许可见 [Briefer](deploy/codespaces/BRIEFER-LICENSE)、[Graphic Walker](graphic-walker/LICENSE)、[Graphic Walker 品牌条款](graphic-walker/LICENSE2)、[VTable](vtable/LICENSE)、[SheetJS 发行包说明](vendor/sheetjs/README.md) 和 [Chinook 示例数据](data-platform/seed/Chinook-LICENSE.md)。DSH 宿主从锁文件指定的包安装。各组件保留各自的许可。
