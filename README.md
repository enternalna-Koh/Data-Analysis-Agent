# 数据分析 Agent 工作台

用中文提出业务问题，Agent 会在当前项目中寻找数据，核对指标口径，在 Briefer 笔记本里执行 SQL 或 Python，并用 Graphic Walker 展示分析结果。你可以打开每个分析步骤，查看代码、数据表和图表，也可以手动编辑笔记本。

## 第一次启动

仓库提供 Linux 开发容器。Windows 和 macOS 可以用 VS Code 的 Dev Containers 扩展配合 Docker Desktop，GitHub 上可以直接使用 Codespaces。首次构建需要联网获取锁定的依赖、Briefer 源码和容器镜像。

1. 用 VS Code 打开仓库根目录，执行 **Dev Containers: Reopen in Container**。在 GitHub 上也可以从仓库的 **Code → Codespaces** 创建实例。
2. 等待容器完成初始化。环境会安装 Node.js 24、Python 3.12 和构建依赖，启动两个 PostgreSQL 实例、Python 服务、Briefer 和网站。初始化失败后，在**容器终端**执行 `bash deploy/codespaces/setup.sh` 重试。
3. 在容器终端运行 `node deploy/codespaces/status.mjs` 查看服务状态，再运行 `node deploy/codespaces/open.mjs` 获取本次启动的登录链接。在本地打开转发的 3081 端口，在 Codespaces 中打开它的私有转发地址。登录链接包含凭据，请仅在自己的浏览器打开。
4. 需要 AI 对话时，在网站的模型设置中配置可用的模型服务和自己的 API Key。手动运行示例 SQL 和编辑图表可以先于模型配置完成。

再次打开已有环境会自动恢复服务，也可以在容器终端运行 `bash deploy/codespaces/start.sh`。默认只转发网站端口 3081。项目数据、笔记本、模型配置和上传文件保存在本实例的运行目录，迁移这些数据需要单独备份。

## 做一次分析

1. 进入 **数据分析**，新建笔记本。开发环境自带 Chinook 音乐商店示例库，初次体验可以直接使用。
2. 在左侧对话中输入 **“帮我分析不同音乐流派的销售额，列出前十名并画图。”** 主 Agent 查找数据。语义建模 Agent 负责检查表关联、指标和聚合粒度，需要发布时在工作台确认。Notebook Agent 执行查询并保存结果。
3. 在右侧检查 SQL 结果和图表。这个例子可以沿着销售明细、曲目、流派三张表核对来源，销售额按明细单价乘以数量后求和。Notebook 提供代码和表格，仪表板可展示指标卡和 GW 图表。
4. 想用自己的数据时，可以在数据源管理中添加连接，或在对话中上传 Excel / CSV。文件预览、工作区共享数据集和写入业务数据库是三个操作。写入业务库时需指定目标并使用具备相应权限的连接。

报警报表使用通用空模板，按本次输入中的线体、工站和异常描述生成汇总及明细。公开示例数据仅含 Chinook，业务表、历史会话和已保存的笔记本由每个实例自行管理。[报警报表字段和口径](analysis-contracts/ALARM_REPORTS.md)

## 项目结构

| 目录 | 维护内容 |
| --- | --- |
| `integrations/agent-presets/`、`integrations/dsh-plugins/` | 主 Agent、专家角色、工具授权与宿主注册 |
| `semantic-modeling/`、`data-platform/semantic/` | 语义建模工作流、校验、审核与发布 |
| `data-platform/` | 数据目录、数据库连接、SQL 查询、Python 连接服务和示例种子 |
| `briefer-integration/`、`integrations/briefer-extensions/` | 笔记本、执行队列、结果保存与原生编辑器集成 |
| `graphic-analysis/`、`graphic-walker/`、`packages/table-sdk/` | 图表计算、GW 工作台、结果表格和 Excel 读写 |
| `analysis-contracts/` | Agent 工具与业务操作共用的参数契约 |
| `scripts/`、`deploy/codespaces/` | 构建、依赖适配、容器启动和状态检查 |

## 开发与测试

在仓库根目录执行以下命令。基础回归使用 Node.js 24 和两份 npm 锁文件，使用本地测试数据，不需要模型密钥。

```sh
npm ci
npm ci --prefix data-platform
npm test
```

在完成初始化的开发容器中，运行 `npm run build:analysis` 重新构建分析界面，运行 `npm run test:built` 检查工具注册、权限边界和构建后的组件，运行 `node deploy/codespaces/verify.mjs` 核对发布所需文件和模板。服务启动失败时先用 `node deploy/codespaces/status.mjs` 找到未就绪的服务，在 `.runtime/cloud/` 中查看对应日志。日志和 `open.mjs` 的输出可能带有登录信息。

## 依赖与许可

Briefer 固定到提交 `2ee5e84b2b40a065cbe37f780e27c228dcbf9174`，安装时下载上游源码并应用仓库中的适配。相关许可见 [Briefer](deploy/codespaces/BRIEFER-LICENSE)、[Graphic Walker](graphic-walker/LICENSE)、[Graphic Walker 品牌条款](graphic-walker/LICENSE2)、[VTable](vtable/LICENSE)、[SheetJS 发行包说明](vendor/sheetjs/README.md) 和 [Chinook 示例数据](data-platform/seed/Chinook-LICENSE.md)。DSH 宿主从锁文件指定的包安装。各组件保留各自的许可。
