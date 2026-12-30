# PAES V1 仓库协作规则

本仓库维护 PAES。SIT 是独立业务项目，默认用 `demo` 验证 PAES 变更。只有任务明确指定 SIT 时才操作其授权范围内的材料。

## 开工

1. 在仓库根目录运行 `git status --short --branch`，核对目标分支、任务范围和已有改动。按文件或差异块隔离本次工作，保留原文件换行及无关改动。
2. 有工单时先核对依赖和验收项。查设计取舍读[优化路线](docs/research/v1-roadmap.md)，查实际行为读[运行说明](automation/README.md)及对应源码。明确区分设计目标、离线验证与真实运行。
3. 需要项目历史时先核实 OpenViking 的项目 peer，再定向查证。当前契约、源码和有效证据优先。仅在明确授权后写入长期记忆。

## 修改自动化

- 每张票由一个 DSH 根会话协调。优先复用原生会话、审批、取消和事件机制。沿用原票与证据，不恢复 P3 Python 控制器或增设第二套调度器。
- 新增 DSH 能力先读[插件边界与验收](automation/README.md#dsh-插件边界与验收)。把注册和会话交互留在插件入口，业务规则可脱离 DSH 测试。通过 Profile 选择能力，不改 DSH 核心。
- 默认串行、最小权限。沿用本票的文件、外发、账户、预算和审批限制。结果或计费不明时先在原会话用 `/paes-status` 对账，禁止自动重发或换票重跑。
- Pi 只能在授权范围内提出或修改候选，不能直接写业务原仓。自测不能替代正式 Docker 验收和必要的独立 PTC 评审。候选变化后重新核验关联证据。`WAIT_FINAL_APPROVAL` 表示等待人工交付批准。

## 验证和提交

- 纯文档改动核对相对链接与命令依据。改忽略规则时，用 `git check-ignore -v --no-index` 同时检查允许和禁止的路径。
- 改自动化逻辑时，在已部署环境的 `automation/` 下运行 `node test.mjs`。涉及容器时改跑 `node test.mjs --docker`。涉及 DSH 交互时加跑 `node test-dsh.mjs`。依赖与覆盖范围见[离线验收记录](docs/research/p0-02-verification.md)。缺依赖时报告未验项，不用真实账号代跑。
- 只暂存本次文件，检查 `git diff --cached --check` 和完整暂存差异。凭据、运行状态、原始日志、业务副本与补丁仅留本机，禁止用 `git add -f` 绕过白名单。
- PR 按[模板](.github/pull_request_template.md)给出证据、未验项和回退方法。提交、推送、合并和部署分别遵循用户授权范围。
