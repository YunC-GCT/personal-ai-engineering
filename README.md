# PAES V1 · 个人 AI 工程系统

PAES 研究如何在普通个人电脑上，用有限的模型额度和资金，把一份工程需求推进到可验证的本地交付。当前研究重点是让系统在测试失败、评审退回和执行中断后，能够在同一张票上安全继续。

| 从这里开始 | 可以回答的问题 |
| --- | --- |
| [仓库协作规则](AGENTS.md) | 如何修改和验证 PAES，方便将来把单个模块接入 DSH？ |
| [V1 优化路线与验收标准](docs/research/v1-roadmap.md) | 五组决策已经确定了什么，六个阶段怎样验收？ |
| [V1 架构取舍与逐票实现提示](docs/research/v1-architecture.md) | 本票可以复用什么，怎样少写代码并为后续 DSH 插件化保留边界？ |
| [P0 第一批验收记录](docs/research/p0-01-verification.md) | #2、#3、#4 验证了哪些授权、用量和验收行为？ |
| [P0 第二批验收记录](docs/research/p0-02-verification.md) | #5、#6 在哪里拦截超支，怎样隔离 Pi 工具，哪些行为仍需在线核实？ |
| [P0 第三批验收记录](docs/research/p0-03-verification.md) | #7 中 Pi 如何依据失败反馈修复，Docker 如何独立验收，触限时留下什么证据？ |
| [P0 第四批验收记录](docs/research/p0-04-verification.md) | #8 中断后如何核对在途动作、从首个未完成步骤续验，哪些情况仍不自动重发？ |
| [P0 第五批验收记录](docs/research/p0-05-verification.md) | #9 如何把正式回归失败交回 Pi，按父摘要复验并限制返工成本？ |
| [P0 第六批验收记录](docs/research/p0-06-verification.md) | #10 退回后如何复验、复审并拦截过期回执和超额？ |
| [P0 第七批验收记录](docs/research/p0-07-verification.md) | #11 疑难返工如何在原票内只请求一次分析，避免重启重发？ |
| [阶段 4 风险选路验收记录](docs/research/p0-08-verification.md) | #12 如何按 L0–L4 选路、最小化各角色材料并按预算/账户裁剪？ |
| [阶段 4 两次审批验收记录](docs/research/p0-09-verification.md) | #13 如何只保留开工与最终交付两次固定审批，并用不写仓替身限制交付请求？ |
| [阶段 5 临时 Git 仓库验收记录](docs/research/p1-01-verification.md) | #14、#15 如何分离混合改动、只提交获批差异，并在中断后核验原票而不重复提交？ |
| [SIT 原票恢复案例](docs/research/sit-recovery.md) | 为什么 Docker 验收通过后仍不能交付？105,522 Token 是怎样消耗的？ |
| [现有自动化说明](automation/README.md) | 已安装环境如何发起任务、查状态和续验？ |
| [架构审计与实施方案](PAES-V1-设计与实施方案.md) | V1 的设计依据、已知问题与历史选择是什么？ |
| [本机启动与回滚](runtime/dsh-v1/使用与回滚.md) | 已部署的 DSH 环境有哪些入口和回滚步骤？ |

**基线与计划分开记录。** [首个代码快照](https://github.com/YunC-GCT/personal-ai-engineering/tree/80416fd8c5a92df08b8fdefdd008d636a5de5a15)保留早期适配层。系统已实现自动立票、Pi 单轮提案、Docker 验收、独立评审，以及按中断时点核对在途动作后从原票首个未完成步骤续验。隔离 demo 支持 Pi CLI 自测、正式测试失败或评审退回后的预授权返工与复审。Git 预演、提交和结案只在临时测试仓库启用；日常入口不写业务仓库。设计决策不会自行改变正在执行的工单权限。

**仓库边界。** Git 保存研究文档、PAES 适配代码、示例测试和容器定义。运行环境、账号、记忆、原始日志、业务仓库副本及候选补丁保留在本机。克隆仓库可审阅研究与源码，直接运行仍依赖本机的 DSH 安装、路径及 Docker 镜像。历史文档中指向这些本机材料的链接仅在原工作区有效。

## 本机工作流

**每项任务只有一个 DSH 根会话负责协调和推进。** 任务契约规定目标、权限、预算与验收条件，执行过程沿用一条任务时间线。本机从 `runtime/dsh-v1/PAES.cmd` 进入。

PAES 面向普通个人电脑，在有限 Token、模型额度、费用和算力下提高实际交付质量与效率。默认串行、最小权限，优先使用现有工具和确定性程序。按风险和复杂度选择路径，始终保留必要的测试、评审和人工批准。

## 1. V1 角色分工

| 职责 | 执行方 | 边界 |
|---|---|---|
| 统一入口与协调 | DSH 根会话（`paes / standard`） | 依据契约、预算和证据决定下一步。获批后由原生工具按固定步骤执行和记录。协调者无权放宽验收标准或替用户批准 |
| 复杂需求与契约设计 | Codex，按需介入 | 澄清跨模块语义、算法不变量和验收边界。额度变化不转移协调权 |
| 实施 | Pi | 在许可范围内提出补丁与实施说明。开发自测不能替代正式验收，无权自批或直接修改原仓 |
| 确定性验收 | [Linux Docker 测试容器](infrastructure/docker/test-sandbox/README.md) | 对同一补丁执行项目测试、独立探针与回归。与 Pi 认证容器分离，按次启动并清理 |
| 独立评审 | [DSH PTC](automation/review.ps1) | 在隔离会话中复核需求、差异和测试充分性。评审与测试分别通过，同系列模型的独立性限于角色和会话 |
| 按需上下文 | OpenViking | 按项目检索最少必要信息。当前契约、源码和最新有效证据优先 |
| 版本与执行边界 | Git、Linux Docker | 固定基线，限制读写、网络和凭据访问。无法确认隔离时暂停执行 |
| 授权与交付 | 用户 | 确认任务契约。合并原仓、推送、发布和硬件操作分别按授权范围执行 |

**执行边界。** 模型额度变化不改变协调权。V1 新任务不启动 P3/P3.1 Python 控制器。既有测试、探针和校验逻辑可按契约单独复用。历史审计、离线重放与旧任务恢复受 [V1 方案第 3 节](PAES-V1-设计与实施方案.md) 限制，不能把旧控制器的 `verify`、`resume`、`recover` 当作只读命令。

## 2. 一次任务如何推进

2026-12-30 起，双击本机 `PAES.cmd`，新建 PAES 对话并说明需求。受支持的 Python 离线任务由 `paes_delivery` 自动立票、调用 Pi、进行 Docker 验收和独立 PTC 评审。按需确认材料外发，再确认任务与实际补丁。原票在原会话用 `/paes-status` 查进度、`/paes-resume 工单名` 预览续验。详见[操作说明](automation/README.md)和[真实运行对账](docs/research/sit-recovery.md)。

1. **分流。** DSH 直接处理问答和只读查询。变更任务先固定范围、基线、预算、停止条件和审批要求。复杂需求由 Codex 协助澄清，交回同一根会话。
2. **实施。** 契约获批后，优先检查已有候选是否满足需求。需要新补丁时委派 Pi，复核修改范围与敏感路径后，才允许在隔离环境执行。
3. **验收。** 在 Linux Docker 内对同一补丁运行适用的基线、红绿测试、独立探针和回归。由独立 PTC 会话评审。Windows 专属必测项无法验证或出现未经批准的跳过时，标明缺口并阻塞交付。补丁改变后重做受影响的验证。
4. **交付。** 汇总候选和证据。获得本次交付授权后才操作原仓，复核实际提交与工作区，再登记结果。候选通过和交付完成分开记账。

DSH 主入口不可用时冻结派发，允许只读对账和准备设计。恢复前核对在途动作与最后有效证据。预算不足、结果未知或验收缺失时暂停对应步骤，不得启动第二条派发流程。

<details>
<summary>本机历史档案 · 已核实的交付与早期实验（原始证据链接仅本机有效）</summary>

## 3. 已核实的 V1 交付

2026-12-29，SIT 组合补丁使用 001 的 P3 恢复候选与 002 的最终候选，未叠加 001 的 P2 备选。P3 标明候选的历史来源。新 DSH 协调本次组合，Git 执行三方合并，独立 PTC 评审脱敏材料，另行完成 Windows 隔离验收。该次没有重新调用 Pi 或 Codex 插件推理。

| 证据 | 结果 |
|---|---|
| [组合与用量报告](runtime/dsh-v1/workspace/SIT-INTEGRATION-001-002/implementation-report.json) | 本阶段两次 DSH 请求合计 21,742 Token，超过 15,000 软目标。统计不含历史任务与 Codex 对话，实际费用未知 |
| [Windows 验收](runtime/dsh-v1/workspace/SIT-001-002-Windows-R1/verification.json) | 验收时的 `WAIT_FINAL_APPROVAL` 早于后续交付授权 |
| [最终交付记录](runtime/dsh-v1/workspace/SIT-001-002-Delivery/delivery.json) | `DELIVERED_LOCAL`，本地 `develop` 提交 `8b96b757`，只含两个文件，保留原换行。未推送，未执行硬件 |

下一项工程任务按 [V1 方案第 8 节](PAES-V1-设计与实施方案.md) 核对放行条件，继续记账全部尝试、返工和人工时间。单次组合不能证明全链路自动化或固定降本比例。

## 4. 历史实验索引

以下记录用于复核 2026-12-28 的候选、模型用量和故障恢复。P2、P3、P3.1 是历史实验编号，与 V1 实施优先级分开。旧运行中的待批准状态只描述当时的独立候选，实际交付以第 3 节为准。

### 4.1 SIT-CONTRACT-001 候选与验收

- 任务：`SIT-CONTRACT-001`，修复 SIT 路径输出中 `path` / `raw_path` / `smoothed_path` 的坐标校验，拒绝字符串、布尔值、NaN、正负无穷，保留合法整数、有限浮点与空路径。
- 当时的 SIT 仓库 `D:\大创算法代码文件包\SIT_LJGH_PROJECT`：HEAD `1bb286080e85439dccd74d8656d64beccf76c52a`，`develop` 比 `origin/develop` ahead 31，未跟踪 `.openviking/`、`output/`、`tmp/`；该阶段未合并、未改动、未调用硬件。
- 两个候选补丁解决同一问题，**二选一，不能叠加**：

| 候选 | 交付物 | 规模 | 验收结果 |
|---|---|---|---|
| P2 | [SIT-CONTRACT-001.patch](<p2/SIT-CONTRACT-001/review-01/SIT-CONTRACT-001.patch>)（SHA-256 `040c3d3c…a0be4`）；[候选包](<p2/SIT-CONTRACT-001/SIT-CONTRACT-001-candidate.zip>) | +42 行 | 核心 14/14、探针 27/27、研究回归 11/11；DSH `approve`、零 findings；技术验收通过，等待最终批准 |
| P3 | [candidate.zip](<p3/runs/20261228-214248-8d8dfab1/candidate.zip>)（SHA-256 `e7c83b2e…a0d7`，含补丁、评审、测试日志、时间线与验证清单）；[candidate.patch](<p3/runs/20261228-214248-8d8dfab1/candidate.patch>)（`51edbb84…72be`） | +49 / -1 行 | 核心 14/14、探针 27/27、研究回归 11/11；DSH `approve`、零 findings；最终运行 `WAIT_FINAL_APPROVAL`；重放与审计通过 |

- 此前在线尝试 `20261228-214843-217e83ee` 在 `docker_pi` 阶段 `BLOCKED`，原因是 Codex 额度用尽（`usage limit reached`），新增 Token 为 0。该记录保留为历史证据；当时的路由见 4.3。

### 4.2 成本基线（含缓存读取，未计 Codex 自身消耗）

| 口径 | P2 | P3 |
|---|---:|---:|
| Pi 实施 | 49,478 Token，估算 $0.0600466 | 68,280 Token，估算 $0.0685496 |
| DSH 成功评审 | 56,472 Token | 49,318 Token（费用未知） |
| 成功轮合计 | 105,950 Token | 117,598 Token |
| 含环境验证、截断评审等的全部观测 | 132,689 Token | 117,598 Token（最终链路口径） |
| 软预算 30,000 | 超出 | 超出 |

P3 成功轮比 P2 高 11%，但两轮代码实现不同、模型行为也有波动，**单次运行不足以判断效率趋势**。P3 已实测的收益是：离线重放、证据审计和故障恢复（`recover` 30.625 秒）均不需要再次调用模型，新增 Token 为 0。

上表是旧模型组合（Pi = Codex `gpt-6.2-sol`，评审 = DeepSeek Flash）的基线；Pi 切到 DeepSeek Flash 后的新运行不能与它们直接混算。

### 4.3 2026-12-28 模型路由实验（已结束）

当时 Codex 额度耗尽，Pi 在该轮临时使用 DeepSeek Flash，评审与实施同属一个模型家族。模型与契约指纹绑定，旧配置只用于解释这些记录。现行模型选择以每次任务契约为准。

- **验证**：Docker 内 Pi 真实调用 `deepseek-flash` 返回 `DOCKER_PI_OK`（1,588 Token，估算 $0.000498，见 [冒烟事件](<p3/development/deepseek-pi-smoke-20261228.jsonl>)）；控制器 9 项测试通过、旧 P2/P3 证据审计通过、更新后离线 `replay` 用时 21.3 秒通过（run `20261228-223506-8670f814`）；结果见 [checks-20261228-roles.txt](<p3/development/checks-20261228-roles.txt>)。

### 4.4 P3.1：`SIT-CONTRACT-002` 第二任务与控制器通用化（2026-12-28 夜）

- **控制器通用化**：任务固定输入、允许路径、测试期望、探针用例、评审材料与可重放来源迁入 `p3/tasks/<task_id>/task.json`；`p3/sit.json` 只保留全局 Pi 路由、DSH 评审参考配置与默认任务。`p3/sit.py` 的 `Task` 按任务配置运行；`controller.py` 增加 `--task` 与 `task_id` 记录，并生成 `implementation-report.json` 装入候选包；旧 `SIT-CONTRACT-001` 证据迁入后 `replay`（审查输入哈希仍为 `65308e…`）与 `audit` 均通过。
- **第二个真实任务**：`SIT-CONTRACT-002`，加固 `outputs.segments` 数值校验：超大精确整数不再触发 `OverflowError`，bool/string/NaN/±Inf 统一 `ContractError`，`segment.index` 拒绝 bool/float/string。契约、基线、105 例探针（基线 92 过 13 败）与提示词在 `p3/tasks/SIT-CONTRACT-002/`。
- **最终候选**：`p3/runs/20261228-230258-db00f30b/`，`WAIT_FINAL_APPROVAL`，审计通过。补丁 SHA-256 `0e398522…6e43`（`core/contracts_io.py` +13/-4，`tests/test_core_contracts.py` +163）；候选包 SHA-256 `7d9961df…8807`（含 `implementation-report.json`）。baseline 12/12；RED 18 tests（failures=2、errors=19，且 4 个新测试方法被门禁逐一绑定）；GREEN 18/18；探针 92→92→105；研究回归 11/11；DSH PTC 官方 Flash `approve`、0 findings（50,733 Token）；原仓库未改动、未合并。
- **过程与返修**：3 次 Pi 提案 + 1 次 DSH 返修。第 1 次提案红测试在 setup 中把超大整数与浮点相减，测试自身 `OverflowError`，代码检查拒绝；第 2 次提案内容正确但最后一个 hunk 头行数少 1，严格 `git apply` 失败（当时曾临时用 `--recount` 继续验证，该提案随后被评审要求返修）；第 2 次提案的 DSH 评审返回 `request_changes`（新增的混合类型精确求差回退未被测试覆盖），第 3 次提案补齐该分支测试后通过。最终代码已恢复严格补丁校验；**自动返修尚未实现，本次是协调者手工组织的修订。**
- **成本**：最终成功链路 345,487 Token（Pi 294,754 + DSH 50,733）；P3.1 全部 live 调用合计 876,870 Token（Pi 764,231，估算 $0.134198；DSH 112,639，费用未知），远超 30,000 软预算。**通用化已验证，降本尚未**；失败提案与返修也计入成本。详见 [P3.1 执行记录](<p3/执行记录-P3.1.md>)。

### 4.5 原始证据

| 入口 | 内容 |
|---|---|
| [p2/SIT-CONTRACT-001/run-01/流程记录.md](<p2/SIT-CONTRACT-001/run-01/流程记录.md>) | P2 实施、红绿测试、初次验收 |
| [p2/SIT-CONTRACT-001/review-01/流程续记.md](<p2/SIT-CONTRACT-001/review-01/流程续记.md>) | DSH 接入、隔离、失败恢复、正式评审 |
| [p2/SIT-CONTRACT-001/review-01/verification.json](<p2/SIT-CONTRACT-001/review-01/verification.json>) | P2 当时的验收状态（`TECHNICAL_PASS_AWAITING_FINAL_APPROVAL`） |
| [p2/SIT-CONTRACT-001/review-01/independent-review.json](<p2/SIT-CONTRACT-001/review-01/independent-review.json>) | P2 官方 Flash 结构化评审结论 |
| [p3/README.md](<p3/README.md>) | 历史控制器的设计与限制 |
| [p3/执行记录.md](<p3/执行记录.md>) | P3 首次运行、故障、恢复、成本与结论 |
| [p3/执行记录-P3.1.md](<p3/执行记录-P3.1.md>) | P3.1 通用化、第二任务时间线、返修与成本 |
| [p3/tasks/SIT-CONTRACT-002/task.json](<p3/tasks/SIT-CONTRACT-002/task.json>) | 第二任务配置与输入指纹 |
| [p3/runs/20261228-230258-db00f30b/](<p3/runs/20261228-230258-db00f30b>) | 第二任务最终运行（`WAIT_FINAL_APPROVAL`，审计通过） |
| [p3/development/checks-20261228-p31.txt](<p3/development/checks-20261228-p31.txt>) | P3.1 16 项控制器测试、旧任务重放与审计结果 |
| [p3/runs/20261228-214248-8d8dfab1/verification.json](<p3/runs/20261228-214248-8d8dfab1/verification.json>) | P3 最终候选的验证清单与哈希 |
| [p3/runs/20261228-214248-8d8dfab1/independent-review.json](<p3/runs/20261228-214248-8d8dfab1/independent-review.json>) | P3 官方 Flash 结构化评审结论 |
| [p3/development/checks.txt](<p3/development/checks.txt>) | 控制器 7 项测试、replay/recover 结果 |
| [p1/runtime-acceptance-20261228.json](<p1/runtime-acceptance-20261228.json>) | P1 运行期验收（Pi 真实调用、PTC 样例、OpenViking 健康） |
| [infrastructure/docker/pi-worker/README.md](<infrastructure/docker/pi-worker/README.md>) | 早期 Pi worker 容器记录 |
| [p3/development/deepseek-pi-smoke-20261228.jsonl](<p3/development/deepseek-pi-smoke-20261228.jsonl>) | Pi 切到 `deepseek-flash` 的真实冒烟（`DOCKER_PI_OK`，1,588 Token） |
| [p3/development/checks-20261228-roles.txt](<p3/development/checks-20261228-roles.txt>) | 角色切换后 9 项控制器测试与旧/新证据审计结果 |
| [p3/runs/20261228-223506-8670f814/](<p3/runs/20261228-223506-8670f814>) | 角色切换后旧证据的零模型重放（`REPLAY_PASS`） |

更多早期快照见 [P1 状态](p1/P1-STATUS.md)、[P2 运行状态](p2/SIT-CONTRACT-001/execution-state.json) 与 [Pi worker 部署记录](infrastructure/docker/pi-worker/deployment-acceptance.json)。

</details>
