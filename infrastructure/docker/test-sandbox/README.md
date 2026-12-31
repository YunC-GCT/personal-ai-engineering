# PAES V1 · Linux Docker 验收

只维护[这一份 Compose 配置](compose.yaml)。[DSH 自动化工具](../../../automation/README.md)按已审批契约串行启动，执行完成后容器自动删除。DSH 负责协调，Pi 只提议补丁。测试容器不挂载原仓、账号目录或 Docker 控制接口。没有常驻测试服务。以下命令供受控复查使用，日常任务从 DSH 入口发起。

## 运行前

1. 核对目标平台与必测清单。Docker Desktop 使用本机 `desktop-linux`。配置固定了 [SIT 已验收镜像的 ID](../../../runtime/dsh-v1/workspace/SIT-INTEGRATION-001-002/verification.json)，从镜像内的 `/opt/sit-venv` 启动 Python。镜像缺失或依赖不匹配时暂停，不自动下载或安装。
2. 在 PAES 工作区准备本轮独立目录，内含 `code`（已核准的基线或候选副本）与 `checks`（独立验收程序）。两者只读挂载。核对文件清单、差异、指纹和路径，排除凭据、链接、目录联接和其他项目文件。宿主目录与命令由负责人指定，不能从候选补丁或模型输出直接取值。
3. 从本目录打开 PowerShell。下面以 SIT 核心契约测试为例，目录名换成本轮已经核对的目录。模型所在进程不执行这些命令。

```powershell
$env:PAES_TEST_DIR = (Resolve-Path -LiteralPath '..\..\..\runtime\dsh-v1\workspace\本轮验收副本').Path
$env:COMPOSE_DISABLE_ENV_FILE = '1'
docker --context desktop-linux compose -f .\compose.yaml run --rm --no-deps -T verify -m unittest -v tests.test_core_contracts
$LASTEXITCODE
```

每次只执行一项。独立探针可把 `verify` 后的参数换成已核准的 `/checks/probe-contract.py`。按契约从外部保存命令、镜像 ID、输入摘要、输出、退出码、测试 ID 和逐项结果。不要从不受信目录加载 Compose 文件或宿主脚本。

## 放行条件

- 无外部网络、非 root、只读根文件系统、丢弃全部附加权限。临时写区仅供本轮使用。上限为 2 核 CPU、2 GiB 内存、120 个进程，`/tmp` 为 384 MiB，测试命令限时 100 秒。
- 退出码为零仍要核对实际执行的测试和跳过项。预期红灯必须命中约定缺陷。超时、中断或证据不全按结果未知处理，先核查容器状态再决定是否重跑。
- Windows 专属必测项未验证、漏测或存在未经批准的跳过时，记录缺口并阻塞相应交付。不得在宿主、Pi 容器或 DSH 评审会话补跑。历史 AppContainer 记录只证明当次结果。
