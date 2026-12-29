# DSH模型调度器（dsh-model-dispatcher）

> Ding JM 设计 / Designed by Jim Ding

DSH（DeepSeek Harness）主机插件：**按任务类型或团队角色把并行子代理分配给不同模型执行**，让多个模型各展所长协作完成任务；支持用 `[role:角色]` 标签按团队角色路由、用 `[model:模型]` 标签精确指定某个子代理的模型、同一角色/规则配置多个模型并**轮换分配**，并附带主模型 5xx 故障转移。把原来散落在个人 profile 里的 `model-failover` 脚本做成了可安装、可配置的标准插件。

## 功能

**1. 任务路由** —— 每个 `subagent` / `subagent_fork` / `workflow` 派生的子代理会话，按其任务类型选择模型：

- 匹配对象是委派任务的**描述**（`subagent` 工具的 `description` 参数，即子代理的创建标签），以及任务的第一条提示词；
- 依序匹配 `routing.routes` 规则（正则，不区分大小写），**第一条命中即生效**；
- 每条规则携带**有序候选列表 `targets`**：插件自动扫描本机所有已注册 provider（远程网关、本地模型一视同仁）的模型清单，取**本机实际存在的第一顺位候选**，通过官方 `agent.model.select()` 让子代理**从第一步就用目标模型**；
- 模型增删即时生效（监听 `llm/adapters-updated` / `llm/models-updated`），新配置的模型自动纳入，无需重启；
- 候选解析规则：**指名了 provider 的候选只在该 provider 上精确匹配**（绝不猜别的 provider——列出某模型不代表能服务它）；**未指名 provider 的候选跨所有 provider 按模型 ID 搜索**，优先"与模型同名的 provider"（单模型网关惯例）。**默认候选就是未指名形式，只认模型 ID，不依赖 provider 的命名**——你或同事怎么命名 provider 路由都不影响匹配；
- 所有候选都不存在 → 跳过该规则（记日志），子代理回退继承路由——**插件永远不会导致任务失败**；
- 主对话（根代理）永远不会被改动。

在关键词规则之上，插件还支持两种**结构化标签**（由委派方写在任务 `description`/首条提示词里），让路由更贴近「智能体团队协作」的心智模型：

- **团队角色路由 `[role:角色]`** —— 在 `routing.roles` 里定义 `planner` / `coder` / `reviewer` / `researcher` 等角色及其候选链，委派任务时带上 `[role:coder]` 标签即按该角色路由，**先于关键词规则匹配**；未知或候选不可用的角色自动回退到关键词路由，绝不报错；
- **精确指定模型 `[model:模型]`**（或 `[model:provider/模型]`）—— 该子代理**精确固定**到指定模型（按本机清单解析），相当于 DSH 原生「按子代理指定模型」能力，与关键词/角色路由共存；不可用时告警并回退到下一层路由；
- **轮换分配 `strategy: round-robin`** —— 同一条 `routes` 规则或 `roles` 角色可配置多个候选模型，连续命中时按顺序轮流分配（第 1 个用第 1 个模型、第 2 个用第 2 个……用完从头循环），让多个同质模型分担负载。

默认规则（安装即用，可在设置中修改）：

| 规则 | 匹配关键词（示例） | 候选（按优先级） |
|---|---|---|
| 编码/实现类 | implement, code, refactor, debug, fix, build, tdd, deploy… | `deepseek-v4-pro` → `glm-5.2` |
| 研究/阅读类 | research, search, review, analyze, docs, find, verify… | `DeepSeek-V4-Flash` → `glm-5.2` |

> 同事环境里没有默认模型也没关系：候选按**模型 ID**匹配（不指名 provider），你或同事用什么名字命名 provider 路由都能自动找到；本地 Ollama 模型同样适用。所有候选都缺时规则自动跳过、不报错。

**2. 故障转移** —— 保留自原 `model-failover` 插件：主 provider（默认 `deepseek-v4-pro`）在**尚未输出任何内容**时返回 5xx，则按 `failover.fallbacks` 链依次用备选模型重试同一请求（备选同样做可用性检查，配不了的自动跳过）；非 5xx 错误与正常调用原样透传。

**版本要求**：DSH ≥ 0.2.2-rc.5（package.json `engines.dsh`，旧版安装时会被拦截）。

## 安装

方式一（本地目录）：

1. 把 `dsh-model-dispatcher/` 目录发给同事（或放入共享仓库）；
2. DSH 中打开 **插件（Plugins）** > **添加插件（Add plugin）**，选择该目录；
3. 或由助手执行 `plugin_manager` 的 `install_bundle`，target 为该目录的绝对路径。

方式二（npm / 插件市场）：包结构已按可发布格式准备（`files`、`exports`、`peerDependencies` 齐全），`npm publish` 后即可从市场安装。

依赖：`@deepseek-ai/schemastery`（DSH 自带，无需安装）。

## 配置（详细）

### 在哪改

打开 DSH **设置（Settings）→ 插件（Plugins）**，找到「DSH模型调度器」的配置表单。全部字段都有默认值，改动**即时保存生效**；只有改插件代码才需要重启 DSH。

### 让它生效的四步

1. **注册模型**：插件只负责「选模型」，模型本身要先在 DSH **设置 → 模型（Models）** 里注册（自定义网关 / 本地 Ollama / 官方付费均可），才会被扫描进本机清单；
2. **写进候选**：把要用的模型写进某条 `routes` 或 `roles` 的 `targets`（扫描 ≠ 使用——只注册但不写候选的模型不会被选中）；
3. **触发路由**：派发子代理任务时，让 `description` 带任务类型关键词（如 `Implement`/`Research`），或带 `[role:角色]` 标签；
4. **（可选）教给 agent**：在项目的 `AGENTS.md` 里写清角色/模型标签约定，否则 `[role:…]` / `[model:…]` 标签没人会打。

### 字段说明

```yaml
routing:
  enabled: true              # 总开关；false = 完全不做任务路由
  routes:                    # 关键词规则，顺序即优先级，首条命中生效
    - note: 编码/实现类         # 仅用于显示
      match: '\b(implement|code|refactor|debug|fix|build|tdd|deploy)\b'   # 正则源码（不带斜杠），i 标志
      strategy: round-robin        # round-robin=轮换（默认）；first=取第一个可用候选
      targets:               # 有序候选；默认只写模型 ID，跨所有 provider 按 ID 搜索
        - { model: deepseek-v4-pro }
        - { model: glm-5.2 }
        - { provider: my-gateway, model: qwen3-coder }   # 指名 provider = 仅在该 provider 严格匹配
    - note: 研究/阅读类
      match: '\b(research|search|review|analyze|docs|find|verify)\b'
      strategy: first
      targets:
        - { model: DeepSeek-V4-Flash }
        - { model: glm-5.2 }
  roles: []                  # 团队角色规则（[role:角色] 标签，先于 routes 匹配；默认空 = 仅关键词）
    # - role: coder           # 角色名，大小写不敏感，对应 [role:coder] 标签
    #   strategy: round-robin # 多个 coder 子代理在候选间轮流分配
    #   targets:
    #     - { model: deepseek-v4-pro }
    #     - { model: glm-5.2 }
    #     - { model: qwen3-coder }
  respectExplicit: true      # 尊重任务里的 [model:模型] / [model:provider/模型] 精确指定标签
  unmatchedProvider: ''      # 所有规则都不命中时的 provider；留空 = 保持继承路由
  unmatchedModel: ''
failover:
  enabled: true
  primaryProvider: deepseek-v4-pro
  fallbacks:                 # 主模型 5xx 时依次尝试，不可用的自动跳过
    - { provider: deepseek-v4-flash, model: DeepSeek-V4-Flash }
    - { provider: glm-5-2, model: glm-5.2 }
    - { provider: kimi-2-6, model: kimi-k2.6 }
```

规则里的 `match` 是正则**源码字符串**（不要带斜杠定界符），内部以 `i` 标志编译；无效正则会被跳过并在日志中告警，不影响其他规则。

### 轮换策略（round-robin）

`routes` 和 `roles` 的每条规则都支持 `strategy`：

- **`round-robin`（默认）**：候选链是「负载轮换」语义——同一条规则/角色命中时，连续的子代理依次用第 1、2、3… 个候选，用完从头循环。**配多个候选默认就自动轮换**。
- **`first`**：候选链是「故障回退」语义——取本机存在的第一顺位，用它；它不可用才轮到下一个。

以角色 `coder` 配置 3 个模型为例：

```yaml
roles:
  - role: coder
    strategy: round-robin
    targets:
      - { model: deepseek-v4-pro }
      - { model: glm-5.2 }
      - { model: qwen3-coder }
```

则：第 1 个 `[role:coder]` 子代理 → deepseek-v4-pro；第 2 个 → glm-5.2；第 3 个 → qwen3-coder；第 4 个 → 回到 deepseek-v4-pro，依此类推。

轮换只在本机**可用**的候选之间进行（被「失败自愈」临时移除的模型自动退出轮换，恢复后重新加入）；每个规则/角色各自计数、互不影响；计数在进程内累计，**重启 DSH 后从第一个重新开始**。

## 语义与限制

**"自动适配"分三层**，理解这个边界很重要：

1. **感知（scan）**——插件自动扫描本机**所有已注册**的模型（远程网关、官方付费、本地模型一视同仁）：启动时加载、模型增删事件即时刷新、重启后自动重建清单；
2. **解析（resolve）**——规则候选按"本机实际存在"自动落位：候选默认**只写模型 ID**，跨所有 provider 按 ID 搜索（优先"与模型同名的 provider"，其次按注册顺序取第一个），**因此你或同事怎么命名 provider 路由都不影响匹配**；显式指名 provider 的候选则只在那个 provider 上严格匹配（防误路由）；
3. **使用（use）**——**只有进入规则候选列表的模型才会被选中**。新配置的模型会自动进入清单，但要被用起来，需把它加进某条规则的候选（这是"不猜模型能力"原则的边界，不会自动替你归类任务类型）。

其它边界：

- 路由发生在子代理**创建后、第一步之前**：优先用创建标签匹配；标签未命中时等待第一条任务消息（该事件先于驱动唤醒，同步派发），仍能赶上第一步选型。
- 规则按候选顺序解析，解析不到的候选/规则自动跳过，**任何情况下不因插件而失败任务**。
- **失败自愈**：当候选在实际请求中返回"确定性不可服务"错误（`NO_ADAPTER` provider 未注册、`UNKNOWN_MODEL` 模型不存在、`ACCOUNT_QUOTA` 账号无权使用该模型）时，自动将其从清单临时移除（模型增删事件或重启后恢复），**后续任务自动落到下一顺位候选**；瞬时错误（限流、用量配额、5xx）不会触发移除。
- 任务路由优先于 subagent 工具配置的默认子代理路由。当前部署的会话策略本就把逐次显式指定的路由限制为父级自己的路由，因此不会产生实际冲突；若你放宽了该策略并依赖逐次显式指定模型，请注意本插件会覆盖它。
- 需要目标 provider 已在本机 DSH 中注册（设置 > 模型中的自定义路由）；DSH 未注册的模型（如未添加路由的本机 Ollama）不在感知范围内。
- 修改已安装插件的代码后需重启 DSH 生效；仅修改配置则通过设置界面即时保存（模型清单变更也即时生效）。
- `[role:角色]` 与 `[model:模型]` 标签**只认方括号写法**（如 `[role:coder]`、`[model:glm-5.2]`、`[model:my-gateway/qwen3-coder]`），避免误匹配正文里的普通文字；二者都大小写不敏感，可出现在 `description` 或首条提示词的任意位置。
- 标签的优先级（从高到低）：**精确模型 `[model:…]` > 角色 `[role:…]` > 关键词 `routes` > `unmatched`**。精确标签不可用时会告警并继续往下层回退，而不是让任务失败。
- 轮换策略仅作用于「命中的那条规则/角色」；`strategy: round-robin` 时在**当前可用**候选间轮流分配，`first` 时仍取第一顺位。轮换计数按规则/角色独立、进程内累计、重启后归零。

## 验证记录（1.4.0）

在 DSH Desktop（desktop profile，DSH 0.2.2-rc.5）实测：

- 编码类任务子代理（描述 "Implement ..." 等）实际运行于网关 `deepseek-v4-pro`；研究类（"Research ..."）运行于 `DeepSeek-V4-Flash`；根对话模型不受影响；
- 本机清单实测扫描到 9 个 provider（4 个自定义网关路由 + 官方付费 `deepseek-account` + 4 个第三方插件路由），含官方付费模型；
- 适应测试：候选按模型 ID 跨 provider 搜索（同名 provider 优先）正确解析；候选指名不存在的 provider 时正确跳过；候选全部缺失时规则跳过、子代理继承父级路由正常完成；
- **失败自愈测试**：把编码规则第一候选指向"已注册且列出、但账号无权使用"的 `deepseek-account`/`deepseek-v4-pro`——第一个任务失败（实测失败码 `ACCOUNT_QUOTA`/402），该路由被自动降权，**后续同样的任务自动落到下一候选并正常完成**，无需任何人工干预；
- 1.4.0 起默认候选改为「只写模型 ID、不指名 provider」，因此**用户或同事如何命名 provider 路由都不影响匹配**；
- 故障转移逻辑与原 `model-failover` 逐行等价并增加备选可用性检查。

## 1.5.0 变更

在 1.4.0 的关键词路由 + 故障转移之上新增两项「向智能体团队协作靠拢」的能力（均为**可选、向后兼容**，默认行为不变）：

1. **团队角色路由**（`routing.roles`）—— 用 `[role:角色]` 标签按团队角色分配模型，先于关键词规则匹配；
2. **精确指定模型**（`routing.respectExplicit`）—— 用 `[model:模型]` / `[model:provider/模型]` 标签把某个子代理精确固定到指定模型，与关键词/角色路由共存。

> ⚠️ 本次改动需**重启 DSH** 后生效（配置类改动仍走设置界面即时保存）。代码已通过语法检查，但功能层面的完整回归（角色标签、精确标签、回退优先级）尚未在本机 DSH 重启后实测——请在重启后按需复验。

## 1.6.0 变更

1. **轮换分配**：`routes` 与 `roles` 的每条规则新增 `strategy` 字段，`round-robin` 让同一条规则/角色的多个候选模型轮流服务连续子代理（默认 `first`，多候选为故障回退）；
2. **配置文档重写**：新增「配置（详细）」一节，含「让它生效的四步」、逐字段说明与轮换策略示例。

> ⚠️ 代码改动需**重启 DSH** 生效；配置类改动即时生效。功能回归（round-robin 轮换、降权后退出轮换、重启归零）尚未在本机 DSH 重启后实测，请在重启后按需复验。

## 1.6.1 变更

1. **默认策略改为轮换**：`strategy` 字段默认值由 `first` 改为 `round-robin`——不写 `strategy` 时，多候选自动轮流分配；只有显式写 `strategy: first` 才会固定用第一个候选（故障回退语义）。

> ⚠️ 行为变更：升级到 1.6.1 后，之前依赖默认 `first`（固定用第一个）的规则会变为轮换。如需保持固定，显式加 `strategy: first`。

## 1.7.0 变更

1. **图形化配置表单**：插件详情页（设置 → 插件 → DSH模型调度器）新增配置表单，可直接在界面里编辑 `routing` + `failover`（JSON 格式），保存后即时生效、无需重启——不再需要手动改 `cordis.patch.yml`；
2. **配置热生效（volatile）**：`routing` 与 `failover` 声明为 `.volatile()`——插件在每次路由决策时实时读取配置分支，表单保存后规则立即重新编译生效，既不重启 DSH、也不重启插件进程；
3. 实现方式：新增 `client.js`（Web 客户端半体），同时注册官方 `plugins.bundle.config`（插件页内联表单，自带配置作用域）与 `plugins.row.config`（插件行「配置」按钮，页面注入表单）两个插槽，保存走 DSH 标准配置通道，带版本围栏与校验拒绝提示。

> 说明：表单只编辑 `routing` 与 `failover` 两个顶层键；旧版 1.6.x 及更早版本没有该表单（当时配置只能改 `cordis.patch.yml`）。配置仍写在 profile 的 `cordis.patch.yml`，表单只是图形化入口。

## 1.8.0 变更

1. **官方模型接入**：DSH 官方模型——provider `deepseek-official`（API key 路由）/ `deepseek-account`（账号路由），模型 `deepseek-v4-pro`、`deepseek-flash`——加入统一调度，与本地网关模型一视同仁；
2. **本地优先、官方兜底**：每条 `routes`/`roles` 规则的本地候选只要还有一个可用就绝不选官方；本地候选**全部**不可用时自动落到官方回退池（默认 `deepseek-v4-pro`、`deepseek-flash`，官方池内同样支持 round-robin/first 轮换策略）。官方回退池由插件自动追加、**无需写进 targets**；在 targets 里显式写官方 provider/model（如 `{ provider: deepseek-official, model: deepseek-v4-pro }`）则按配置优先、照常参与轮换（`unmatched` 共享路由不参与官方兜底，未命中仍保持继承路由）；
3. **额度门控**：账号路由使用前先查官方账号余额（`deepseekAccount.getBalance`），未登录、会话过期或余额为零时**整批跳过**官方账号模型（不逐个尝试）；余额查询失败不误杀——状态记为 unknown、候选保留，靠运行时错误兜底；
4. **运行时整批跳过**：官方路由请求报 `QUOTA`（key 路由，额度是 key 级）或 `ACCOUNT_QUOTA`（账号级）→ **整个 provider 一次性降权**，账号路由同时标记无额度；重新登录、余额恢复后自动重新探测并恢复；
5. **failover 链自动追加官方**：主模型 5xx 故障转移链末尾自动追加可用官方模型（按 provider+model 去重，官方候选以指名 provider 解析，不会被同名本地路由顶替）；
6. 新配置节 `official`（volatile，热生效）：`enabled`（默认 `true`）、`fallbackModels`（默认 `['deepseek-v4-pro', 'deepseek-flash']`）、`requireBalance`（默认 `true`）；
7. 另修复：`applyResolution` 透传配置 key，配置未变时不再每次决策都全量重扫 provider 清单（性能修复）。

配置示例（设置表单或 `cordis.patch.yml` 同款）：

```yaml
official:
  enabled: true
  fallbackModels: [deepseek-v4-pro, deepseek-flash]
  requireBalance: true
```

## 许可

MITNC-1.0
