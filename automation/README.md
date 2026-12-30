# 从 DSH 发起 PAES V1 工程任务

**入口**　启动 Docker Desktop，双击 [PAES.cmd](../runtime/dsh-v1/PAES.cmd)，新建 `PAES / standard` 对话。用自然语言说明项目、目标、验收到哪一步、禁止事项和预算。只想讨论时说“只分析，不立票”。无须打开 Pi、终端或第二个评审页面。

若想单独演示，可发送下面这句话。**在日常入口发起演示会使用真实账号。** 本次验收用的是下方独立的离线测试环境。

> 仅在 demo 修复 scale(7, 0) 应返回 0 的问题，其他倍率保持原样。只改 scale.py，回归 tests.test_scale，新增零倍率测试，预算 30000 Token，交付候选即停。

## 进度与原票续验

在**原 DSH 会话**输入命令。斜杠命令由 `dsh-commands` 直接执行，结果显示在本机会话里，查询及预览都不调用模型。用普通对话询问进度时，主模型可以调用只读 `paes_status`，对话本身仍计用量。

| 本机命令 | 效果 |
|---|---|
| `/paes-status` | 查本会话最近运行的阶段、工单、证据、用量与余量。可追加工单名或运行编号。运行中、缺证和已确认终态分开处理 |
| `/paes-resume normal-single-contract` | 仅预览，核对旧记录、原票、快照、基线、上次请求和预算，列出新补丁摘要、测试、外发范围及一次性确认命令 |
| `/paes-resume <原运行编号> approve <确认摘要>` | 仅用户确认后运行。使用预览中完整的一行。确认摘要绑定实施差异、外发材料、已有证据、票据、会话和软预算，区别于补丁本身的 SHA-256。未发送即不执行 |

同票续验支持首次 Pi 已返回有效候选、基线通过且未发出评审的确定性中断。每次在原目录下独占创建 `resume-N`，原票只追加结果。重新从工作区制作快照核对指纹，沿用基线，不重派 Pi。修改过的补丁重新跑红绿与回归，满足前置条件才发一次评审。结果未知、票据漂移、证据缺失、曾派评审、预算不足和跨会话调用均不得自动继续。已发送但缺少用量的请求视为待对账。不得用换名重跑避开限制。

**修订文件。** 有确认失败时，同一份失败补丁不会重跑。受信任的维护者可在 `runtime/dsh-v1/workspace/revisions/<原运行编号>-<下一次序号>.json` 准备修订。必填 `parent` 为上次补丁的 SHA-256，`note` 说明缘由，`edits` 使用 `path/before/after`，在旧候选上按唯一原文精确替换。可用 `context` 收窄给评审的片段。额外文件 `additionalFiles` 须先获得范围批准，仍受硬编码的路径白名单限制。新合同预览失配时旧确认自然失效。审批发生在本机，模型无权写修订文件或执行确认命令。未生成候选的中断、未知计费及评审退回只做对账。

## 什么时候需要你确认

| DSH 里的提示 | 同意后发生什么 |
|---|---|
| 按需读取项目材料 | `paes_scope` 将明确列出的文件名或限定片段返回主会话，可能发往 DeepSeek。遇到额外读取会再次询问 |
| 批准契约、立票和一次 Pi 提案 | 核对项目、写入位置、基线、文件、测试、目的地和用量。可查看本地 `pi-input.txt`。创建 `.scratch/<slug>/spec.md` 和 `issues/01-<slug>.md`，检验环境和既有回归，再调用一次 Pi |
| 批准指定补丁的测试和评审 | 核对本地完整 `candidate.patch` 及 SHA-256。自动跑红灯、绿灯、同组回归和适用探针，再将获批材料、差异与测试摘要送独立 DSH PTC |
| 等待最终批准 | 到此返回候选。用户另行指定补丁、目标和交付方式。工具没有应用到业务源码、提交、推送或部署的入口 |

交互工具每次等待审批最多 6 分钟。超时由工具记录阶段和审批结果，外层调用另有总时限。拒绝、超时或审批不可用都停止。首次审批前工具仅在 PAES 内准备快照和材料。第一次批准后即使后续失败，也会保留工单与已有证据。审批仅覆盖当前调用。主会话的正常对话本身可能消耗 DeepSeek 账户额度。

## 自动化范围

- [主 Profile](../runtime/dsh-v1/state/dsh/profiles/paes/cordis.patch.yml) 载入 [DSH 技能](../runtime/dsh-v1/state/agents/skills/paes-delivery/SKILL.md) 和 [两个原生工具](dsh.mjs)。DSH 的会话、工具注册、审批请求、取消和事件记录负责交互。主实例独占端口 31870，进程间通信只使用启动器与 DSH 子进程间的私有通道。[本机适配](host.mjs) 串行执行[一项固定操作](delivery.mjs)，不给模型 Shell、任意命令、Docker 控制接口或自动重跑入口。无后台任务队列。
- 仅支持 `demo` 和显式发起的 `sit`。项目路径固定在 [projects.mjs](projects.mjs)。SIT 只接受限定目录的 Python 实施文件、一个新的测试模块和明确的离线 `unittest` 用例。现有测试只读。快照记录 HEAD 与实际取入的工作区文件哈希，包含允许范围内的未提交内容。涉及该类内容须先核对。不会挂载业务仓库或向外发整个快照。
- Pi 1.12.0 在专用容器经标准输入接收契约和片段，使用 `openai-codex/gpt-6.2-sol`。禁工具、扩展、MCP、自动上下文和重试，返回精确文本替换。候选须通过范围、原文匹配、换行和 Git 预检。只给该容器挂载 Pi 专用状态，模型请求需要联网。
- [测试容器](../infrastructure/docker/test-sandbox/compose.yaml) 使用固定镜像与配置摘要，断网、非 root、只读快照，2 CPU、2 GiB、120 PID、单次测试 100 秒。新测须在原实现上出现断言失败，修复后同组测试全绿，原回归用例集合一致。跳过、错误或输出不完整即阻塞。独立四例探针只覆盖 demo。业务专属探针、文件产物检查必须落实为可核验测试。当前工具不导出容器临时文件，不支持 Windows 专属测试、硬件或任意执行命令。无法覆盖必测项就停下。
- [独立评审](../runtime/dsh-v1/state/review/profiles/paes-ptc-once/cordis.patch.yml) 用 DSH Headless 新会话、单独的 Review 认证目录及 PTC 工具注册表。模型为 `deepseek-account/deepseek-flash`，禁 Node API，限一次模型请求。只接受无工具调用的静态结论，须回传完整补丁摘要、覆盖范围与局限。与主会话使用同系列模型，仍需人工判断覆盖缺口。
- 预算为软目标。每张票使用单独 DSH 会话。用原生 `tokenUsage` 累计未缓存输入、缓存读取、缓存写入、输出，再从实际派发记录累加 Pi 与 PTC。推理 Token 不重复加。结果文件停在工具完成时，最终回复计入后续 `/paes-status`。先前按剩余额度创建的票需用已核实的历史用量和证据摘要还原批准的总目标。不要把旧用量再加一次。会话混入其他任务会导致保守多计。费用及周期额度另行核实。
- 新任务信息完整时直接调用交付工具，按需查技能。预算不足以同时覆盖实施与评审预留时在立票前拦截。禁止为补齐用量自动重发。

## 结果与中断

在 [deliveries](../runtime/dsh-v1/workspace/deliveries) 中按运行编号查看 `result.json`、`events.jsonl`、`contract.json`、`baseline.json`、`candidate.patch`、`verification.json`、`review.json` 和 `hashes.json`。文件按执行进度产生。运行目录、原始日志和审批记录均留在本机，禁止整体外发。哈希可对账，不能替代独立签名。

- `BLOCKED` 时先看阶段和最后一个事件。`REVIEW_BLOCKED` 时核对评审意见。中断或缺少结案记录按结果未知处理，先查容器、请求和费用，不能换票名绕过。没有自动续跑或自动返修。
- `WAIT_FINAL_APPROVAL` 表示这份候选通过已配置检查。人工交付前仍需复核必测范围、目标工作区、原有改动和 SHA-256。改动使旧证据失效。
- 停用时先等在途动作结束，再按[回滚说明](../runtime/dsh-v1/使用与回滚.md)还原三个入口文件。保留历史工单、认证和证据。

## 2026-12-30 验收边界

[真实 SIT 运行对账](../runtime/dsh-v1/workspace/SIT-normal-single-contract-run-report.md) 记录了原票的两次调用。新命令上线后，在原 Web 会话执行 `/paes-status` 和 `/paes-resume normal-single-contract` 预览。会话只追加命令事件，前后主模型均为 54,837 Token。连同 Pi 共计 66,421，批准总额 90,000，余 23,579。查询与预览不等于业务验收。

[独立样例记录](../runtime/dsh-v1/workspace/deliveries/20261229194616-6132e481/result.json) · [实际测试结果](../runtime/dsh-v1/workspace/deliveries/20261229194616-6132e481/verification.json) · [样例工单](demo/.scratch/zero-7490e4cb/issues/01-zero-7490e4cb.md)

真实 DSH Headless 根会话通过原生工具读片段和立票，真实 Pi CLI 在断网容器中读取本地模拟模型响应。Docker 基线 2 项、红灯 1 项、绿灯 1 项、回归 2 项、独立探针 4 项符合预期。独立 DSH PTC 会话收到相同差异并返回结构化结果。模拟提供方和审批应答器只装入临时测试 Profile。用量为样例值，未核实真实推理质量、在线计费、登录有效期或浏览器点选。未操作 SIT。

维护者可在本目录用 `D:\node_js\node.exe test.mjs --docker` 和 `D:\node_js\node.exe test-dsh.mjs` 复核。两者只创建 demo 工单和本地证据，会断网检查现有 Pi 授权状态，不刷新授权。真实入口不加载任何离线应答器。
