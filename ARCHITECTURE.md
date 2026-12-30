# ExoRig (`exorig`) · 分层多租户云端 Agent 工作站架构总纲

> **核心定位**：为「1 个云端常驻 Coordinator + N 个弹性 Worker Agent」提供多租户、强解耦、成本可控的云端研发基础设施。首个落地场景为游戏研发（Godot / Blender / 未来的 Unreal Engine 5），但地基层始终保持业务无关。

---

## 1. 第一性架构原则（铁律）

1. **严格单向分层，严禁业务下渗**
   - 底层只提供通用、正交的能力原语；下层绝不允许感知上层业务（例如：L1 电脑层只管提供一台干净的 Windows/Linux 电脑，**绝不出现** `enable_ue5`、`godot_mode`、`game_lock` 这类字段）。
   - **按需扩展地基**：只有当上层业务真正撞到当前地基的天花板时，才将缺失的能力抽象成**通用原语**沉淀回下层。
2. **共享静物，隔离活物**
   - 基础软件镜像（AMI）、构建底座、网关控制面在多租户间共享以摊薄成本；
   - 网络域、身份凭证、仓库数据、运行中的电脑实例与账本配额严格按 `tenant_id` 隔离。
3. **大脑常驻，肌肉弹性**
   - Coordinator 跑在极低成本的常驻节点（合盖不掉线、手机随时可交互）；
   - 重型 Worker 电脑按任务拉起、空闲自动休眠/回收、超预算强制熔断。
4. **内松外严，内快外净（双轨版本边界）**
   - 内部多 Worker 高频协作、大二进制同步与排他锁走同 VPC 内网的现代开源中心库（`EpicGames/lore`）；
   - 外部只对接用户原有的 Git 仓库，验收通过打 Checkpoint 时清洗归档回用户 Git（PR 模式）。

---

## 2. 五层架构全景与边界红线

```text
┌──────────────────────────────────────────────────────────────────────┐
│ L4 · Domain Packs（业务与工具链层）                                    │
│      环境配方(godot-blender-win / ue5-win) · 角色 Prompt · 验收脚本    │
├──────────────────────────────────────────────────────────────────────┤
│ L3 · Agent Runtime & Orchestration（通用 1+N Agent 编排层）           │
│      常驻 Coordinator · Worker 调度 · 飞书/Discord/Web 入口 · BYOK     │
├──────────────────────────────────────────────────────────────────────┤
│ L2 · Shared State & Artifacts（共享状态、AI-Native VCS 与产物层）      │
│      EpicGames/lore · 租约锁网关 · 语义 Checkpoint · Git 双向归档桥    │
├──────────────────────────────────────────────────────────────────────┤
│ L1 · Machine Runtime（纯云电脑供应层 — Computer-as-a-Service）         │
│      Windows/Linux 生命周期 · 图形/无头会话 · exec/display · 空闲回收  │
├──────────────────────────────────────────────────────────────────────┤
│ L0 · Cloud Substrate（多租户云地基层）                                 │
│      VPC/SG/IAM/Secrets 隔离 · 实时计量账本 · 预算硬熔断 · 配额管理    │
└──────────────────────────────────────────────────────────────────────┘
```

### 各层「管什么」vs「绝不管什么」

| 层级 | 唯一职责 | 绝不允许知道什么（解耦红线） |
| :--- | :--- | :--- |
| **L0 · Cloud Substrate** | 租户隔离边界（VPC/SG/IAM ABAC/Secrets/S3 前缀）、资源强制打标、实时秒级成本账本、预算硬熔断事件 | 不知道电脑里跑什么、不知道 Agent、不知道 VCS、不知道游戏 |
| **L1 · Machine Runtime** | 纯粹提供一台可控电脑：开机/停机/快照/销毁、无公网 SSH 的命令执行通道、可选常亮虚拟桌面与按需视频流、空闲超时回收 | 不知道 UE/Godot/Blender、不知道 Coordinator/Worker、不知道 SVN/Lore |
| **L2 · Shared State & Artifacts** | 跨机共享工作区仓库（`Lore`）、带 TTL 的租约锁、语义化 Checkpoint、外部 Git 双向桥、内网高速缓存端点、只读产物预览 | 不关心仓库里是 `.uasset`/`.blend` 还是代码、不关心操作者是人还是 Agent |
| **L3 · Agent Orchestration** | 通用的「1 主控 + N 执行者」协作框架：每租户常驻 Coordinator、向 L1 借还电脑、审批暂停/续跑、聊天/Web 交互、租户 BYOK 凭证注入 | 不耦合具体行业（游戏、影视、量化、全栈开发共用同一套 L3） |
| **L4 · Domain Packs** | 所有游戏与具体引擎知识：软件镜像构建配方（Packer/Image Builder）、项目角色 Prompt、二进制锁规矩、截帧/录屏/回归脚本 | 不直接调用 AWS API、不写开关机或计费逻辑，只消费 L1~L3 契约 |

---

## 3. 分层详细设计与接口契约

### 3.1 L0 · 多租户云地基层（Cloud Substrate）

#### 区域、IaC 与统一认证（Web + CLI + Lore + DCV 一套打通）
- **部署区域与 IaC**：AWS Account `123456789012` · `us-east-2`（Ohio，profile `exorig`），使用 **AWS CDK (TypeScript)** 编写全套基础设施。
- **统一身份认证（Amazon Cognito / OIDC）**：
  - **Web 端**：走标准 **OAuth2 Authorization Code + PKCE** 登录；
  - **CLI 端**：复用同一套身份池，走 **OAuth2 Device Authorization Flow（或本地回调 PKCE）** —— CLI 打印/唤起 Web 登录页，浏览器确认后给 CLI 签发同一个带 `tenant_id` Claim 的 JWT；
  - **全栈通行**：同一套 OIDC 同时打通 **Web 控制台 + 本地 CLI + L2 `EpicGames/lore`（原生支持 OIDC）+ L1 NICE DCV 授权**，零重复鉴权体系。

#### 多租户演进形态（同一套 CDK 支持三种部署目标）
- **V1 默认 — 单账号逻辑隔离（Bridge，适合 3~15 位朋友）**：共用 1 个 AWS 账号与 1 套 VPC；每租户独立 Security Group、独立 IAM Role（基于 `TenantId` Tag 的 ABAC 策略）、独立 S3 前缀与 Secrets Manager 路径。固定基础设施成本摊薄到最低。
- **V2 可选 — AWS Organizations（一人一子账号）**：主账号管账，子账号物理隔离爆炸半径，黄金 AMI 通过 Customer-Managed KMS Key 跨账号共享。
- **V2 可选 — BYOC（自带云账号）**：控制面归平台，L0/L1 IaC 部署到朋友自己的 AWS 账号，零垫资、零 GPU 配额挤兑。

#### L0 输出契约
```yaml
tenant:
  provision(tenant_id, budget_usd_monthly, max_concurrent_machines) -> TenantContext
  get_usage_realtime(tenant_id) -> { spent_usd, running_machines, quota_remaining }
  on_budget_exceeded(tenant_id) -> EmitHardStopEvent   # 强制触发 L1 止损，不仅发邮件
```

#### L0 安全与成本红线
- **安全**：所有 EC2 强制 **IMDSv2**（容器工作负载设 `HttpPutResponseHopLimit=2`）；Worker Instance Profile 严格最小权限（**禁止**调 `ec2:RunInstances`、账单 API 或跨租户 S3）；全网零公网 22 端口，统一走 **AWS SSM Session Manager** 或 **Tailscale ACL**。
- **隐形账单堵漏**：访问 S3 必须走免费的 **S3 Gateway VPC Endpoint**（避开 NAT Gateway $0.045/GB 流量费）；常驻节点禁用 T3/T4g（避开 Unlimited CPU Credits 隐形扣费），选用 `c7i/c7g/m7i`；所有资源强制打标 `TenantId` + `Role`，开启 AWS Cost Allocation Tags 与 Billing Views 用于月底核账。
- **GPU 配额提前规划**：AWS 新账号 `G and VT`（On-Demand + Spot）vCPU 默认配额很低，多租户上线前需提前申请提额（如 128~256 vCPU）。

---

### 3.2 L1 · 云电脑供应层（Machine Runtime — 纯提供电脑）

#### 插件化驱动抽象（`MachineProvider`）
- L1 对外只暴露统一的 `MachineProvider` 接口，底层算力提供商可插拔：
  - **V1 主力驱动 — `aws-ec2`**：支持 Windows GPU `virtual-gui` + 免费 NICE DCV 60fps 交互流 + 与 L2 Lore/S3 同 VPC 10Gbps 零流量费；
  - **未来可选扩展驱动 — `modal` / 自建物理机**：按需挂载（如秒级 Linux GPU 突发批处理），L2~L4 零改动。

#### 核心正交抽象：「虚拟桌面」与「实时视频流」解耦
- **`display: headless`**：无桌面纯终端（用于常驻 Hub、L2 服务、纯代码/逻辑 Worker，默认 Linux）。
- **`display: virtual-gui`**：带常亮虚拟显示器 + GPU 硬件渲染 + 虚拟声卡的完整桌面会话（用于需要打开图形软件/游戏调试的 Worker，**默认 Windows**）。
  - 平时**无真人观看时不推视频流（$0 带宽费）**，Agent 自己在桌面上开窗口、截屏、录屏、模拟键鼠交互；
  - 人类需要亲自试玩或围观调试时，按需建立 **AWS NICE DCV（EC2 上免费）** 实时 60fps 视频流（默认限码率防 Egress 流量失控），关闭窗口即停止推流。

#### L1 输出契约
```yaml
machine:
  spawn(tenant_id, spec: {
    os: "windows" | "linux",
    compute: "cpu-small" | "cpu-large" | "gpu-l4" | "gpu-a10g",
    display: "headless" | "virtual-gui",
    scratch_nvme: true | false,        # 通用高速本地临时盘（停机清空，0 EBS 费用）
    pricing: "spot" | "on-demand",     # Agent 批处理优先 Spot，交互机用 On-Demand
    image_id: string,                  # 由上层 L4 传入的黄金镜像 ID
    ttl_idle_minutes: 20,              # 空闲自动休眠/回收
    ttl_max_minutes: 240               # 单次存活硬上限
  }) -> machine_id

  exec(machine_id, cmd, { session: "shell" | "gui" }) -> ExecResult
  screenshot(machine_id) -> png_bytes
  record_screen(machine_id, seconds) -> mp4_uri
  display_stream_url(machine_id, { ttl_minutes: 30 }) -> dcv_url
  stop(machine_id) / destroy(machine_id)
```

#### Windows `virtual-gui` 基础镜像必须封死的 3 个系统坑
1. **消除 Session 0 隔离**：Windows 后台服务（默认 SSH/SSM）跑在 Session 0，无法弹窗、无法调用 GPU 渲染、无法截屏/发键鼠。基础镜像需配置自动登录到活跃图形桌面会话（Console / DCV Session 1），`exec(..., session="gui")` 统一投递至该图形会话执行。
2. **禁止黑屏与音频卡死**：镜像内永久关闭自动锁屏、屏保、显示器休眠；预装虚拟显示驱动（NICE DCV Virtual Display）与虚拟声卡设备。
3. **性能优化与防干扰**：
   - 将工作区目录加入 **Windows Defender 排除项**（避免实时扫描触发大文件 `ERROR_SHARING_VIOLATION`）；
   - 将构建中间产物目录挂载到 `g5`/`g6` 自带的免费本地 NVMe Instance Store；
   - 支持 **Stopped 热池唤醒**（约 30~60 秒恢复，显著快于从零建机）。

---

### 3.3 L2 · 共享状态、AI-Native VCS 与产物层

#### `EpicGames/lore` 核查结论（2026-12 实况）
经过核查，`EpicGames/lore`（MIT 开源，Rust 编写，官方镜像 `ghcr.io/epicgames/lore/loreserver`）高度契合 L2 底座定位：
- **云原生存储解耦（天生贴合 AWS）**：二进制数据块通过 BLAKE3 Merkle 树去重，直接落在 **AWS S3**；元数据与状态落在 **DynamoDB 兼容后端**（小规模也可本地存储），无需为大仓库买昂贵的超大 EBS。
- **稀疏检出与按需水化（On-Demand Hydration）**：Worker 无需把几十 GB 历史全部拉满即可开始干活；内网通信走 QUIC/gRPC（默认端口 `41337`，HTTP 管理 `41339`），高并发吞吐极快。
- **跨平台与 API**：支持 Windows / Linux / macOS（Linux 支持 `lore-fuse`），提供 CLI 及多语言 API（Python/JS/Go/Rust/C++）；认证支持 OIDC（人类设备码流 + 自动化机器 Client Credentials）。
- **必须正视的现实边界（锁机制）**：Lore 已提供 `lore lock lock/unlock/status/query --branch <branch>` 及服务端 `[lock_store]`，但其官方路线图指出早期版本仍以 **advisory lock（协商锁）** 为主、大规模强硬锁仍在演进中。

#### 因此，L2 采用「Lore 底座 + 薄 AI-Native 网关 + 可插拔驱动」架构
我们在 `loreserver` 外面包一层极轻的 **L2 Workspace Gateway（HTTP / MCP）**，补齐 AI 多 Agent 必需的 4 个原语：

1. **带租约的排他锁（Lease Lock，补齐 Lore 硬锁并防僵尸锁）**
   - 任何锁强制绑定 `worker_id + task_id + ttl_seconds`（心跳续期）；Spot 机器被回收或 Worker 崩溃后租约自动到期释放，绝不死锁。
   - 底层同步调用 `lore lock`，同时由 Gateway 在事务提交前做强校验（无有效租约拒绝合入受保护路径）。
2. **语义化 Checkpoint（快照 + 意图 + 视觉证据绑定）**
   - Checkpoint 不仅记录 `lore_revision`，还强制绑定 `task_id`、`summary`、`test_status` 与 S3 截帧/录屏预览 URL，让 Coordinator 审核与人类验收所见即所得。
3. **外部 Git 双向归档桥（External Git ↔ Internal Lore Bridge）**
   - **`bridge.import(git_url, ref)`**：从用户外部 Git 同步基线到内部 Lore 分支。
   - **`bridge.export_checkpoint(checkpoint_id, target_git)`**：清洗内部试错噪声，推送到用户 Git 的专用分支（如 `exorig/cp-YYYYMMDD-nn`）并自动创建 PR，**永不直接强推用户 `main`**。
   - **大文件回流策略（`large_file_policy`）**：支持 `inline`（轻项目直接进 Git）、`git-lfs`（走用户 LFS）、`manifest-pointer`（超大二进制资产留在 L2/S3，只把版本指针清单归档进用户 Git，防触发 GitHub 100MB 限制）。
4. **内网通用缓存与产物存储**
   - 提供内网高速只读/读写缓存端点（上层可用作 UE Shared DDC、Godot 导出模板缓存或通用构建缓存）与 S3 产物签名预览链接。

---

### 3.4 L3 · 通用 1+N Agent 编排层（ACP + 可恢复无状态 Worker）

#### 1. 统一交互协议：ACP（Agent Client Protocol）
- L3 Coordinator 与 Web 控制台**只实现一套 ACP Client（JSON-RPC 2.0 over WebSocket / Streamable HTTP）**，完全屏蔽底层不同 Agent 的差异：
  - **标准生命周期**：`initialize` → `session/new` / `session/load` → `session/prompt` → 流式 `session/update`（思考、计划、工具调用、Diff）→ 协作审批 `session/request_permission`。
  - **多 Agent 适配器（可插拔）**：
    - **Claude Code**：通过 ACP Adapter（如 `claude-agent-acp`）接入
    - **Codex**：通过 ACP Adapter（如 `codex-acp`）接入
    - **Antigravity / Gemini CLI**：通过原生 ACP 或轻量 Adapter 接入
  - **天然闭环审批**：ACP 原生的 `session/request_permission` 直接透传到 Web 前端弹窗，实现危险操作/外部 Git 归档的人工审批。
  - **ACP 与 MCP 分工**：**ACP** 管「Control Plane/Coordinator ↔ Agent」的会话与控制流；**MCP** 管「Agent ↔ 工具（L2 Lore 锁/Checkpoint、L1 截屏/键鼠调试）」的能力调用。

#### 2. Worker 状态与云电脑彻底解耦（S3 快照 + 任意机器复活）
类似 Google Substrate 思路，**Worker 是一个持久逻辑实体（`worker_id`），云电脑只是它临时借用的“肉身”**：
- **状态双轨持久化到 S3**（`s3://exorig-state/{tenant_id}/workers/{worker_id}/snapshots/{seq}/`）：
  1. **原生状态快照（同构无损恢复）**：打包 Agent 自身的本地会话/状态目录（如 `~/.claude`、`~/.codex`、`~/.gemini` 等）与 ACP `sessionId` 映射；
  2. **标准化交接摘要（异构保底恢复）**：同步写入一份与具体 Agent 无关的 `handoff.json`（当前目标、Lore revision、已获租约锁、已完成步骤、产物链接）。
- **快照触发时机**：每轮 `session/prompt` 结束增量上传 + 空闲关机前强制上传 + AWS Spot 2 分钟中断预警时紧急上传（连同工作区未提交改动暂存至 L2 Lore WIP 分支）。
- **任意机器秒级复活流程**：
  1. Coordinator 向 L1 申请一台全新或唤醒的电脑（哪怕换了 GPU 规格或换了实例）；
  2. 机内极薄的 **Worker Sidecar Daemon** 从 S3 拉回该 `worker_id` 最新快照解压，并从 L2 Lore 水化对应工作区；
  3. 拉起对应 Agent 的 ACP Adapter（将 `stdio` 桥接为加密 WebSocket）：
     - 若同构 Agent 且声明 `loadSession: true` → 调 **`session/load`** 无损恢复上下文；
     - 若跨 Agent 接力（例如 Claude Code 换 Codex/Antigravity）→ 调 **`session/new`** 并自动注入 `handoff.json` 续跑。

#### 3. 常驻 Coordinator 与 Web-First 交互入口
- **常驻 Coordinator**：每租户 1 个轻量容器常驻 Linux Hub（合盖不掉线），负责任务拆解、向 L1 借还电脑、通过 ACP 驱动 4~6 个 Worker、并在等待人类拍板时先让 L1 停止 GPU 电脑省钱。
- **Web 控制台（V1 主力，多租户友好）**：
  - 统一的 OIDC 登录（与 CLI 共享 Auth）；
  - 实时流式展示 Coordinator 与各 Worker 的 ACP `session/update` 进度、L2 截帧/录屏预览、审批弹窗（`request_permission`）；
  - 租户实时花销仪表盘、一键打开 NICE DCV 进 3D 桌面试玩、一键紧急全停。
- **模型凭证隔离（BYOK / BYOS）**：租户凭证按 `tenants/{tenant_id}/secrets` 加密存于 AWS Secrets Manager，启动 Worker 时按需注入内存环境变量，支持通过租户级 LLM 路由网关（如 LiteLLM）做高低模型分流。

---

### 3.5 L4 · 业务工作负载层（Domain Packs）

所有具体游戏引擎、美术工具和项目规范完全收敛在 L4，随时可增删替换：

| Pack 类型 | 示例 | 交付给下层的形态 |
| :--- | :--- | :--- |
| **Environment Pack（镜像配方）** | `pack-godot-blender-win`（Godot 4.8 + Blender 5.2 + Python）<br>`pack-ue5-win`（未来按需：UE5 + VS Build Tools + RenderDoc） | 通过 Packer / EC2 Image Builder 产出的只读 AMI ID，作为参数喂给 **L1** |
| **Workflow Pack（协作规范）** | `example-game` 项目的 `AGENTS.md`、4~6 个 Worker 角色分工（玩法/美术/联机/QA）、二进制排他锁路径规则、截帧/回归验收脚本 | 随项目仓库同步，由 **L3** Coordinator 与 Worker 启动时加载 |

---

## 4. 成本控制四道防线与估算基准

### 四道硬防线
1. **秒级实时账本 + 硬预算熔断（L0→L1）**：每分钟统计租户运行中 EC2 时长并扣减额度；80% 预警，100% 自动打包 WIP 存 S3 后**强制停机/销毁**。
2. **轻重算力分层 + 三级自动回收（L1+L3）**：纯写代码/逻辑测试优先用廉价 CPU 机，图形调试/渲染按需借 GPU 机；配齐 `Idle Timeout (20m)` + `Max TTL (4h)` + Spot 抢占式实例（2 分钟中断预警自动暂存）。
3. **存储零膨胀（L1+L2）**：引擎放共享只读 AMI、编译缓存放免费本地 NVMe、版本数据块进 S3（按需水化），销毁机器自动清理临时 EBS 卷。
4. **费用边界清晰（L0+L3）**：平台只兜底/分摊 AWS 基础设施费用；LLM Token 费用走租户 BYOK 各自承担。

### 参考成本量级（5 位朋友共用单账号，每人每月 20 天 × 3 小时活跃）
- **固定摊薄（Hub + 共享 AMI 快照 + 个人 150GB 持久存储）**：约 **$40 / 人 / 月**
- **轻重分层甜点档**（4 台 CPU Worker + 按需 L4 Spot 渲染 + 1h/天 Windows A10G 交互）：约 **$125 / 人 / 月**
- **重度 UE5 优化档**（3 台 Windows A10G Spot + 1 台 On-Demand 交互机）：约 **$252 / 人 / 月**

---

## 5. 演进路线图（先跑通地基，按需反向扩展）

- **Phase 0 · 最小验证探针（1~2 天）**
  - 在本地/单台 AWS 机器上实测 `ghcr.io/epicgames/lore/loreserver` + Windows/Linux 客户端的检出、加锁、S3 后端与 `External Git ↔ Lore` 双向脚本可行性。
- **Phase 1 · V1 单人闭环（先解放 `example-game`）**
  - 用 AWS CDK / Terraform 实现 **L0（带 `tenant_id` 骨架 + 实时账本/熔断）+ L1（Windows `virtual-gui` & Linux `headless` + 自动关机）**；
  - 部署 **L2（Lore + 租约锁/Checkpoint/Git Bridge）**；
  - 跑通 **L3（Hub 常驻 Coordinator + 聊天/CLI 入口）+ L4（`pack-godot-blender-win`）**，用 `example-game` 实测 1 Coordinator + 4 Worker 并行截帧调试。
- **Phase 2 · 朋友多租户与 UE5 扩展**
  - 开放一键开租户命令（`tenant provision`），提前拉高 AWS `G/VT` vCPU 配额；
  - 按需构建 `pack-ue5-win` 镜像配方；仅在实测撞到瓶颈时，再向 L1/L2 反向补充通用能力（如热池预热、内网高速对象缓存）。

---

## 6. 已敲定技术选型与推荐仓库目录（`exorig`）

### 已敲定决策
- **项目名称**：`exorig`（ExoRig）
- **Region & IaC**：AWS `us-east-2` + **AWS CDK (TypeScript)** + **Packer (HCL)** 构建 Windows/Linux 黄金镜像
- **主力语言（方案 2：TS + Go 黄金组合）**：
  - **TypeScript**：AWS CDK (`infra/`)、Web 控制台 (`apps/web`: Vite + React + Tailwind，托管至 S3 + CloudFront)、L3 Orchestrator & Coordinator（紧贴 ACP / MCP / LLM SDK 生态）
  - **Go**：机内代理 **`exorig-sidecar`**（原生 Win32 API 穿透 Session 0、DXGI/桌面截屏与录屏、ACP `stdio↔WS` 桥接、流式 `zstd` S3 快照、Spot 2 分钟中断监控）、分发给用户的零依赖单文件 **`exorig` CLI**、以及 **L2 VCS Gateway**（高并发租约锁 + `lore` / Git 桥接）
  - **跨语言契约**：`packages/schemas/` 统一维护 JSON Schema / OpenAPI 规范，同时生成 TypeScript 与 Go 类型
- **状态存储**：**Amazon DynamoDB**（Serverless 按量计费，存租户账本、机器状态、TTL 租约锁、S3 快照索引，并与 `EpicGames/lore` 原生后端一致）
- **入口与鉴权**：**Web-First 多租户控制台 + 本地 CLI**，共用一套 Cognito / OIDC（Web 走 Auth Code + PKCE，CLI 走 Device Flow / Local PKCE），同时打通 Lore 与 NICE DCV
- **内部 VCS（L2）**：`EpicGames/lore`（S3 + DynamoDB 后端）+ Go 编写的薄层 AI-Native Lease/Checkpoint/Git Bridge
- **Agent 接入与状态恢复（L3）**：统一 **ACP (JSON-RPC 2.0)** 接入 Claude Code / Codex / Antigravity；Worker 状态按双轨（原生目录 + 标准 `handoff.json`）快照至 S3，与底层 EC2 电脑完全解耦

### 推荐 Monorepo 结构（严格按 L0~L4 分目录隔离）
```text
exorig/
├── ARCHITECTURE.md
├── packages/
│   └── schemas/             # JSON Schema / OpenAPI (TS & Go 共享层间契约)
├── infra/                   # L0 + L1: AWS CDK (TypeScript, us-east-2) + Packer
│   ├── l0-substrate/        # VPC, Cognito/OIDC, Tenant IAM/SG, DynamoDB, Budget Guard
│   ├── l1-machine-runtime/  # EC2 Launch Templates, Spot/OD, DCV Gateway, Idle Reaper
│   └── images/              # Packer (HCL): Windows virtual-gui & Linux headless 黄金镜像
├── services/
│   ├── l2-vcs-gateway/      # L2 (Go): Lore 部署 + Lease Lock + Checkpoint + Git Bridge
│   ├── l3-orchestrator/     # L3 (TS): Hub Coordinator + ACP Client + Worker Lifecycle
│   └── l3-worker-sidecar/   # L3 (Go): 机内单二进制代理 (Session 1 GUI + S3 快照 + ACP WS 桥)
├── apps/
│   ├── web/                 # TS (Vite+React): 多租户 Web 控制台 (PKCE + ACP 流式 + DCV)
│   └── cli/                 # Go: 本地单文件 exorig CLI (复用 Web OIDC 登录)
└── packs/                   # L4: 业务与环境包（唯一允许出现引擎名的目录！）
    ├── env-godot-blender-win/
    ├── env-ue5-win/         # 按需扩展
    └── workflow-game-studio-example/
```
