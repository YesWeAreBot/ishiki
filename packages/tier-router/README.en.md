# Ishiki Tier Router

`koishi-plugin-ishiki-tier-router` provides a multimodal **model tier-routing `ToolcallEngine`** (`tier-router`) for Ishiki.

In active group chats, 60%–80% of wakeups are casual banter, greetings, or playful interactions. Calling a flagship or per-request model on every turn wastes budget, while downgrading the whole profile hurts knowledge questions, math screenshots, debugging, and long memory recall. This engine wraps the runtime's `LanguageModelV4` without changing Ishiki core, uses a calibrated decision model (0 output tokens) on the first step of each turn, and routes simple turns to a cheap model while keeping complex turns and non-trivial images on the profile's primary model.

## Key Features

- **Turn continuity**: Continuation steps (`role: "tool"`, `role: "assistant"`, tool/task attachments, ignoring trailing pacing reminders) stay locked to the model chosen at step 0.
- **Latest-message focus**: Splits `[最近群聊上下文]` and `[最新待回复消息]` so playful follow-ups after a hard topic drop right back to the cheap tier.
- **Image-aware policy (`imagePolicy`)**: Matches platform attachments strictly by `#messageId` so older unaddressed images do not affect fresh text turns. Under the default `prefer-advanced` policy, normal photos/screenshots, multiple images, and images larger than `stickerMaxBytes` (256 KiB) route straight to the primary model in 0ms (`via=image-direct`); only a single small reaction sticker enters multimodal evaluation with a strict `imageCheapThreshold` (`0.92`).
- **Decision-copy compaction (`compactDecisionLine`)**: Folds verbose `<json>`, `<xml>`, `<img>`, `<quote/>`, and `<at/>` tags on the decision-request copy only, without mutating the `options.prompt` sent to the answering model.
- **Dual decision backends**:
  - `google-decisions` (default): Calls Google Gemini Decisions API (`POST /v1beta/decisions`, e.g. `gemini-decision-1`) with optional HTTP CONNECT proxy and separate `credentialFile`.
  - `gateway`: Reuses any `type: decision` model declared in `models.yaml` via `host.gateway.decisionModel()`.
- **Dual failover & transparent usage**: Decision timeouts/errors fall back to the primary model; cheap model failures on `doGenerate` or pre-content `doStream` automatically escalate to the primary model. `provider` and `modelId` dynamically reflect the model actually invoked.

See [README.md](README.md) for the full configuration example and sanitized benchmark/field-test results.
