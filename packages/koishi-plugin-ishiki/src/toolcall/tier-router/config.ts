import Schema from "schemastery";

export type TierRouterBackend = "gateway" | "google-decisions";

export type TierRouterImagePolicy = "prefer-advanced" | "always-advanced" | "decide";

export const DEFAULT_DECISION_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const DEFAULT_GOOGLE_DECISION_MODEL = "gemini-decision-1";
export const DEFAULT_CHEAP_THRESHOLD = 0.58;
export const DEFAULT_IMAGE_POLICY: TierRouterImagePolicy = "prefer-advanced";
export const DEFAULT_IMAGE_CHEAP_THRESHOLD = 0.92;
export const DEFAULT_STICKER_MAX_BYTES = 262_144;
export const DEFAULT_MAX_IMAGES = 2;
export const DEFAULT_TIMEOUT_MS = 5000;
export const DEFAULT_FAST_RULE_MAX_CHARS = 10;

/** Profile 级 `toolcall.tier-router` 配置。 */
export interface TierRouterToolcallConfig {
  /** 简单日常消息路由到的便宜模型或模型组引用（必填）。 */
  cheapModel: string;
  /** 决策后端：`google-decisions`（支持多模态传图）或 `gateway`（复用 models.yaml 中的 decision 模型）。 */
  backend: TierRouterBackend;
  /** `google-decisions` 接口地址；留空时优先采用 `credentialFile.endpoint`，否则使用官方默认端点。 */
  endpoint: string;
  /** 决策模型 ID 或 `models.yaml` 中的 `type: decision` 引用；留空时优先采用 `credentialFile.decisionModel`。 */
  decisionModel: string;
  /** `google-decisions` API Key，支持 `${ENV_VAR}` 环境变量展开；留空时读取 `credentialFile.apiKey`。 */
  apiKey: string;
  /** 可选：存放 `{ apiKey, proxyUrl?, decisionModel?, endpoint? }` 的独立 JSON 凭据文件路径。 */
  credentialFile: string;
  /** 可选：HTTP CONNECT 代理地址（如 `http://127.0.0.1:7890`）。 */
  proxyUrl: string;
  /** 纯文本判定为 cheap 所需的最低校准概率。 */
  cheapThreshold: number;
  /** 当前待回复消息带图时的路由策略。 */
  imagePolicy: TierRouterImagePolicy;
  /** 带图判定为 cheap 所需的最低校准概率。 */
  imageCheapThreshold: number;
  /** `prefer-advanced` 模式下允许单张表情贴纸进入多模态判定的字节上限。 */
  stickerMaxBytes: number;
  /** 送入多模态决策的最大图片张数。 */
  maxImages: number;
  /** 决策请求超时时间（毫秒），超时自动回退至高级模型。 */
  timeoutMs: number;
  /** 是否对无图超短寒暄启用本地 0ms 直通规则。 */
  enableFastRule: boolean;
  /** 本地快筛允许的最大有效字符数。 */
  fastRuleMaxChars: number;
  /** 可选：Bot 昵称列表，用于剥离 `@名称` 提及。 */
  botNames: string[];
  /** 可选：追加给决策模型的自定义路由规则说明。 */
  decisionInstructions: string;
}

export const TierRouterToolcallConfig: Schema<Partial<TierRouterToolcallConfig>, TierRouterToolcallConfig> = Schema.object({
  cheapModel: Schema.string().role("model").default("").description("简单日常消息路由到的便宜模型或模型组引用"),
  backend: Schema.union(["google-decisions", "gateway"] as const)
    .default("google-decisions")
    .description("决策后端：google-decisions（支持多模态图片决策）或 gateway（复用 models.yaml 中的 type: decision 模型）"),
  endpoint: Schema.string().default("").description("google-decisions 接口地址（留空时回退至 credentialFile 或官方默认端点）"),
  decisionModel: Schema.string().default("").description("决策模型 ID 或 models.yaml 中的 decision 模型引用"),
  apiKey: Schema.string().role("secret").default("").description("google-decisions API Key（支持 ${ENV_VAR} 环境变量引用）"),
  credentialFile: Schema.string().default("").description("可选：独立 JSON 凭据文件路径（包含 apiKey、proxyUrl、decisionModel、endpoint）"),
  proxyUrl: Schema.string().default("").description("可选：HTTP CONNECT 代理地址"),
  cheapThreshold: Schema.number().min(0.5).max(0.99).default(DEFAULT_CHEAP_THRESHOLD).description("纯文本路由到便宜模型所需的最低概率阈值"),
  imagePolicy: Schema.union(["prefer-advanced", "always-advanced", "decide"] as const)
    .default(DEFAULT_IMAGE_POLICY)
    .description("带图消息路由策略：prefer-advanced（普通图/多图/大图直通高级模型，小表情贴纸走判定）、always-advanced、decide"),
  imageCheapThreshold: Schema.number().min(0.5).max(0.99).default(DEFAULT_IMAGE_CHEAP_THRESHOLD).description("带图消息路由到便宜模型所需的最低概率阈值"),
  stickerMaxBytes: Schema.number().min(1024).max(4_194_304).default(DEFAULT_STICKER_MAX_BYTES).description("表情贴纸进入多模态判定的字节上限"),
  maxImages: Schema.number().min(0).max(4).default(DEFAULT_MAX_IMAGES).description("送入多模态决策的最大图片张数"),
  timeoutMs: Schema.number().min(500).max(15_000).default(DEFAULT_TIMEOUT_MS).description("决策请求超时时间（毫秒），超时自动回退高级模型"),
  enableFastRule: Schema.boolean().default(true).description("是否对无图超短寒暄启用本地 0ms 直通规则"),
  fastRuleMaxChars: Schema.number().min(1).max(32).default(DEFAULT_FAST_RULE_MAX_CHARS).description("本地快筛允许的最大有效字符数"),
  botNames: Schema.array(Schema.string()).default([]).description("Bot 昵称列表，用于剥离 @名称 提及"),
  decisionInstructions: Schema.string().default("").description("可选：追加给决策模型的自定义路由规则说明"),
});
