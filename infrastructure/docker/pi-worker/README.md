# Pi Worker Docker V0.1

> 本文记录早期环境。PAES V1 的实施入口和运行规则见 [项目总览](../../../README.md)。

Pi installed fresh on Linux, pinned npm package @earendil-works/pi-coding-agent@1.12.0 and Node image tag 24.18.0-bookworm-slim. The base tag and npm registry availability are not yet verified; no unapproved upgrade or alternate package. No Windows node_modules copied.
- No Docker socket, no privileged mode, no host C drive, no original SIT, no global Pi auth, no host OpenViking config, no published network port.
- Root filesystem and task/skill bind mounts are read-only; independent named volume /state is writable for native Pi auth and locks; /tmp tmpfs.
- Docker Desktop bridge allows outbound network for OAuth/model; no OpenViking integration in this first worker.
- No write/edit/shell tools exposed for initial task; Pi proposes two unified diffs. Coordinator applies and verifies separately. Read tools run as Pi and may access container state if abused: this is not a separate in-process secret broker; do not disclose state or mount host credentials.
- Existing project .venv is Windows-native, not used inside Linux. Host coordinator uses it to verify the proposal.
- User terminal: from this folder run build-and-smoke.ps1, then docker compose run --rm --no-deps pi auth login openai-codex --no-browser. Follow provider login in the normal terminal, never paste credentials into chat. Auth is stored in the dedicated named volume. Check with docker compose run --rm --no-deps -T pi auth check --provider openai-codex --json --no-refresh. Then run a tools-off minimal model smoke and run-docker-proposal.ps1 when ready.
- Docker daemon access currently denied from managed chat; not built or run here. Do not weaken daemon permissions or expose Docker TCP/socket. Do not run docker compose down -v; named state volume contains independent login. Existing OpenViking deployment untouched.
- 2026-12-28 的 Pi 模型试验仅作历史记录。PAES V1 的入口与认证边界见[独立环境使用说明](../../../runtime/dsh-v1/使用与回滚.md)。由 DSH 根会话按任务契约决定是否调用 Pi。
