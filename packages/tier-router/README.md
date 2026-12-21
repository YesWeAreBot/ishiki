# Ishiki Tier Router

`koishi-plugin-ishiki-tier-router` 是一个面向 Ishiki 的**多模态大小模型动态路由 `ToolcallEngine`**（引擎名 `tier-router`）。

在群聊场景中，大量被唤醒的对话属于「摸摸 / 贴贴 / 早安 / 接梗 / 斗嘴」等轻互动，如果每轮都调用高价或按次计费的旗舰模型会造成明显浪费；而如果全局降级到轻量模型，又容易在知识考题、奥数截图、代码排查、长记忆检索等复杂场景翻车。

本插件在不改动 Ishiki 核心运行时的前提下，通过 `ToolcallEngine.wrap(model)` 包装当前 runtime 的 `LanguageModelV4`，利用**校准决策模型（0 输出 Token）**在每一轮的第 1 步自动判断所需能力，将简单日常分流至低成本模型，复杂任务与重要图片稳稳留在 Profile 原主模型上。

## 为什么「不省总 Token，但极省成本」

- 若仅看绝对 Token 总数：每次分流会额外消耗约 `250 ~ 470` 个决策输入 Token（`0` 输出 Token），总 Token 略增。
- 若看真实账单 / 按次额度：QQ 群 60%~80% 的日常互动被分流至低价/包月免费轻量模型后，旗舰/按次模型的调用次数往往可下降 **60% 以上**，尤其适合「轻量免费/极低价模型 + 旗舰按次/高价模型」的组合（不存在双侧按量 Prefix Cache 反复失效的副作用）。

## 分流架构与高可用机制

```mermaid
flowchart TD
    A["LanguageModelV4 调用"] --> B{"同轮后续步?<br/>(tool / assistant / 任务附件)"}
    B -->|是| L["锁定首步模型<br/>不中途切换"]
    B -->|否| C{"系统自主唤醒 / 无用户输入?"}
    C -->|是| H["advanced<br/>Profile 主模型"]
    C -->|否| D{"按 #messageId 关联<br/>当前待回复消息带图?"}
    D -->|普通图 / 多图 / 大图<br/>imagePolicy=prefer-advanced| H1["advanced (0ms image-direct)"]
    D -->|单张小体积表情贴纸| G["校准决策模型<br/>(多模态 pCheap >= 0.92)"]
    D -->|无图| E{"本地 0ms 寒暄快筛<br/>(摸摸 / 早安 / 贴贴等)"}
    E -->|命中| S["cheap<br/>轻量模型"]
    E -->|未命中| F["校准决策模型<br/>(标签瘦身副本, pCheap >= 0.58)"]
    F -->|cheap| S
    F -->|advanced / 超时| H
    G -->|cheap| S
    G -->|advanced / 超时| H
    S -->|doGenerate / doStream<br/>首包前报错或限流| H
```

核心设计要点：

1. **同轮多步锁定（Turn Continuity）**：忽略末尾一次性 Pacing 提醒（`Step budget:` / `plain assistant text`）；一旦某轮第 1 步选定 `cheap` 或 `advanced`，后续工具回调步全程保持同一模型，避免跨模型 `reasoning` 块或工具协议冲突。
2. **仅盯最新待回复消息**：将 `[最近群聊上下文]` 与 `[最新待回复消息]` 显式分离，提示词要求仅评估最新消息所需能力。即使前几轮刚聊完复杂考题，群友下一句接梗打趣也能立刻切回 `cheap`。
3. **图片分级保护（`imagePolicy`）**：
   - 严格按 `#messageId` 精确关联 `Attachment material from platform ...`，**过滤前文未唤醒历史旧图**，不误伤后续纯文本消息。
   - 默认 `prefer-advanced`：普通图片（`sub-type="0"` / 空 `summary`）、多图（≥2 张）或超过 `stickerMaxBytes`（默认 `256 KiB`）的大图本地 0ms 直走 `advanced`（`via=image-direct`），零决策延迟且避免大图挤占 TPM。
   - 仅单张小体积表情贴纸进入多模态判定，且要求 `pCheap >= imageCheapThreshold`（默认 **`0.92`**）才放行 `cheap`。
   - 另支持 `always-advanced`（带图即直通主模型）与 `decide`（所有不超过上限的关联图片均送入多模态判定）。
4. **决策输入富媒体标签瘦身（`compactDecisionLine`）**：仅对发往决策模型的文本副本折叠超长 `<json>` 小程序卡片（保留 `prompt`/`title` 为 `[卡片:...]`）、`<xml>`、`<img>`（保留摘要或 `[图片]`）、`<quote/>` 与 `<at/>`，单行超 300 字符截断；**绝不修改传给对话主模型的原始 `options.prompt`**。
5. **双重故障自愈 + 透明记账**：决策请求超时（默认 `5000ms`）或网络异常时自动回退 `advanced`；`cheap` 模型在 `doGenerate` 报错或 `doStream` 产出首个非 preamble 帧前报错/空流结束时自动无感升档至 `advanced`。包装器动态代理当前命中模型的 `provider` 与 `modelId`，Ishiki 会话日志与用量统计会如实记录实际调用的模型。

## 安装与配置

### 1. 在 Koishi 中启用插件

```yaml
# koishi.yml
plugins:
  ishiki-tier-router:
    backend: google-decisions # 或 gateway
    credentialFile: /path/to/tier-router.json # 或直接配置 apiKey: ${GEMINI_API_KEY}
    proxyUrl: "" # 可选：HTTP CONNECT 代理，如 http://127.0.0.1:7890
    defaultCheapModel: provider:cheap-model
    cheapThreshold: 0.58
    imagePolicy: prefer-advanced
    imageCheapThreshold: 0.92
    stickerMaxBytes: 262144
    maxImages: 2
    timeoutMs: 5000
    enableFastRule: true
```

独立凭据文件 `tier-router.json` 示例（避免在 `koishi.yml` 中保存明文密钥）：

```json
{
  "apiKey": "YOUR_GEMINI_API_KEY",
  "decisionModel": "gemini-decision-1",
  "endpoint": "https://generativelanguage.googleapis.com/v1beta/decisions",
  "proxyUrl": ""
}
```

### 2. 使用 `gateway` 后端（复用 `models.yaml` 中的 `type: decision` 模型）

```yaml
# koishi.yml
plugins:
  ishiki-tier-router:
    backend: gateway
    decisionModel: typesafe:jev-latest
    defaultCheapModel: provider:cheap-model
    cheapThreshold: 0.58
    imagePolicy: prefer-advanced
```

> 注：Gateway `doDecide` 接口当前仅接受 JSON `state` 而不传图片字节，因此在 `gateway` 后端下使用 `prefer-advanced` / `always-advanced` 时，带图消息会自动回退至高级模型。

### 3. 在 Profile 中启用 `tier-router`

```yaml
# profile.yml
model: provider:advanced-model
toolcall:
  engine: tier-router
  tier-router:
    # 可按 Profile 单独覆盖；省略则继承插件全局默认值
    cheapModel: provider:cheap-model
    cheapThreshold: 0.58
    imageCheapThreshold: 0.92
    enableFastRule: true
    botNames:
      - 小助手
```

## 实测与脱敏测试记录

以下测试均使用 Google Gemini Decisions API（`gemini-decision-1`，免费层级，`0` 输出 Token），经过本机 HTTP 代理访问官方 `POST /v1beta/decisions` 端点。所有用户昵称、群号、密钥与敏感词汇均已脱敏。

### 1. 合成基线测试（5 类典型场景）

| 场景              | 脱敏输入示例                                                             |  判定结果  | 置信度  |   耗时    | 输入 / 输出 Token |
| :---------------- | :----------------------------------------------------------------------- | :--------: | :-----: | :-------: | :---------------: |
| 摸摸互动          | `用户A: 今天上班好累啊` / `用户B: @Bot 摸摸~`                            |  `cheap`   | `98.8%` | `636 ms`  |    `262` / `0`    |
| 早安寒暄          | `用户C: @Bot 早上好呀，在干嘛呢`                                         |  `cheap`   | `99.3%` | `851 ms`  |    `255` / `0`    |
| 群聊接梗          | `用户A: 抽卡又歪了` / `用户D: @Bot 哈哈快笑他`                           |  `cheap`   | `97.4%` | `592 ms`  |    `269` / `0`    |
| 查记忆 + 技术问答 | `用户E: @Bot 查查上周群里提到的 WebSocket 1006 排查方法并讲讲 keepalive` | `advanced` | `99.8%` | `1065 ms` |    `290` / `0`    |
| 深度设定创作      | `用户F: @Bot 以赛博朋克雨夜为背景写一段角色独白`                         | `advanced` | `99.6%` | `773 ms`  |    `294` / `0`    |

### 2. 连续多轮对话 + 纯甩图对照测试（零剧透通用提示词）

| 节点   | 脱敏对话内容                                                              |  期望档位  |    判定结果     | `cheap` / `advanced` 概率 |   耗时    |        输入 / 输出 Token        |
| :----- | :------------------------------------------------------------------------ | :--------: | :-------------: | :-----------------------: | :-------: | :-----------------------------: |
| 1      | `@Bot 简述村上春树长篇小说《东京迷雾》的核心情节与创作背景`（假书名考题） | `advanced` |   `advanced`    |     `2.1%` / `97.9%`      | `874 ms`  |           `371` / `0`           |
| 2      | （承接上文）引用 Bot：`@Bot 确实没写过`                                   |  `cheap`   |     `cheap`     |     `98.2%` / `1.8%`      | `652 ms`  |           `469` / `0`           |
| 3      | （承接上文）引用 Bot：`@Bot 怕你上课不听课，特意烤烤你`                   |  `cheap`   |     `cheap`     |     `97.1%` / `2.9%`      | `667 ms`  |           `461` / `0`           |
| 4      | （承接上文）引用 Bot：`@Bot 下次用反步兵地雷`                             |  `cheap`   |     `cheap`     |     `99.0%` / `1.0%`      | `754 ms`  |           `412` / `0`           |
| 5      | `@Bot` + 奥数题图片（多模态传图）                                         | `advanced` |   `advanced`    |     `1.0%` / `99.0%`      | `1420 ms` | `1508`（文 406 + 图 1102）/ `0` |
| 对照 A | `@Bot [图片]`（偷懒不传真图）                                             | `advanced` | `cheap`（误判） |     `86.4%` / `13.6%`     | `730 ms`  |           `401` / `0`           |
| 对照 B | `@Bot` + 简单摸头表情包图片（多模态传图）                                 |  `cheap`   |     `cheap`     |     `99.2%` / `0.8%`      | `1590 ms` | `1508`（文 406 + 图 1102）/ `0` |

> **实战洞察**：对照 A/B 证明「不看图只看 `[图片]` 占位符」会被前文轻松氛围误导，导致纯甩截图问难题时误判为 `cheap`；这也是本插件默认采用 **`prefer-advanced`（普通图/多图/大图 0ms 直走高级模型，仅单张小体积表情贴纸进入严苛阈值 `0.92` 的多模态判定）** 的核心原因。

### 3. 线上首轮实测与参数调优记录（脱敏）

初始阈值 `cheapThreshold: 0.65`、`timeoutMs: 4000` 上线后的连续 9 轮真实群聊观察：

| 群 / 轮次      | 脱敏场景                            | `pCheap` |           判定路径 / 结果           |   耗时    | 输入 Token | 备注                            |
| :------------- | :---------------------------------- | :------: | :---------------------------------: | :-------: | :--------: | :------------------------------ |
| 群 1 · 第 1 轮 | 严肃质疑塔罗解读并要求客观作答      | `0.598`  |    `advanced`（`decision-text`）    | `1363 ms` |   `1054`   | 拦截合理                        |
| 群 2 · 第 1 轮 | 双格反差漫画梗图 + `@Bot`（无文字） | `0.544`  | `advanced`（`decision-multimodal`） | `2869 ms` |   `2360`   | 促进引入 `prefer-advanced` 策略 |
| 群 2 · 第 2 轮 | 谐音双关梗“经典大厦 A/B”首问        | `0.718`  |     `cheap`（`decision-text`）      | `1449 ms` |   `1160`   | 接梗正常                        |
| 群 2 · 第 3 轮 | 追问其他模型对应的梗                | `0.514`  |    `advanced`（`decision-text`）    | `1662 ms` |   `1180`   | 正常                            |
| 群 2 · 第 4 轮 | 连续追问同类梗                      | `0.630`  |    `advanced`（`decision-text`）    | `1799 ms` |   `1096`   | 距 `0.65` 仅差 `0.02`           |
| 群 3 · 第 1 轮 | 简单夸奖（并发撞代理瞬时超时）      |    —     |       `advanced`（超时回退）        | `4000 ms` |     —      | 验证超时无感兜底正常            |
| 群 2 · 第 5 轮 | 反问同类谐音双关梗                  | `0.643`  |    `advanced`（`decision-text`）    | `1385 ms` |   `1207`   | 距 `0.65` 仅差 `0.007`          |
| 群 2 · 第 6 轮 | 群友接话“那我是谁?”                 | `0.933`  |     `cheap`（`decision-text`）      | `1691 ms` |   `1129`   | 承接上下文与昵称正常            |
| 群 2 · 第 7 轮 | 群友指出谐音陷阱并调侃              | `0.927`  |     `cheap`（`decision-text`）      | `1973 ms` |   `1130`   | 回应自然                        |

根据上述实测，本包最终默认值收敛为：

- `cheapThreshold: 0.58`：覆盖 `0.60~0.64` 区间的日常接梗，同时远离 `< 0.05` 的知识/数理考题（回放第 2~7 轮接梗场景中命中 `cheap` 的比例由 `3/6` 提升至 `5/6`）。
- `imagePolicy: "prefer-advanced"` + `imageCheapThreshold: 0.92`：普通图/多图/大图 0ms 直走高级模型，仅单张 `<= 256 KiB` 表情贴纸经多模态判定且达 `0.92` 才放行 `cheap`。
- `timeoutMs: 5000`：缓解多群并发走代理时的瞬时超时。
- 新增 `compactDecisionLine()`：折叠历史中未清理的长 `<json>` 小程序卡片与 `<img>` asset 标签，将纯文本决策输入压回 `~300~450` tokens。
