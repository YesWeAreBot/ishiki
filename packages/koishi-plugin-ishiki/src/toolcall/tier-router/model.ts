import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from "@yesimagent/core";

import type { TierRouterImagePolicy } from "./config.js";
import type { DecisionTransport, RouteTier } from "./decision.js";
import { analyzePromptForRouting, matchesFastCheapRule } from "./prompt.js";

const PREAMBLE_PARTS = new Set(["stream-start", "response-metadata", "raw"]);

export interface TierRouterLogger {
  info(message: string): void;
  warn(message: string): void;
  debug?(message: string): void;
}

export interface TierRouterModelSettings {
  cheapThreshold: number;
  imagePolicy: TierRouterImagePolicy;
  imageCheapThreshold: number;
  stickerMaxBytes: number;
  maxImages: number;
  timeoutMs: number;
  enableFastRule: boolean;
  fastRuleMaxChars: number;
  botNames: readonly string[];
  decisionInstructions?: string;
}

export interface TierRouterModelOptions {
  runtimeId: string;
  advancedModel: LanguageModelV4;
  cheapModel: LanguageModelV4;
  advancedModelRef: string;
  cheapModelRef: string;
  settings: TierRouterModelSettings;
  transport: DecisionTransport;
  logger: TierRouterLogger;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  if (error === null || typeof error !== "object") return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === "AbortError" || record.code === "ABORT_ERR";
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 预读取流式响应头部直至收到首个非 preamble 帧，确保便宜模型在首包报错/限流时仍可无感升档回退高级模型。
 */
async function guardCheapStream(source: ReadableStream<LanguageModelV4StreamPart>): Promise<ReadableStream<LanguageModelV4StreamPart>> {
  const reader = source.getReader();
  const head: LanguageModelV4StreamPart[] = [];

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        throw new Error("cheap model stream ended before producing content");
      }
      if (value.type === "error") {
        throw value.error instanceof Error ? value.error : new Error(String(value.error));
      }
      head.push(value);
      if (!PREAMBLE_PARTS.has(value.type)) break;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  }

  return new ReadableStream<LanguageModelV4StreamPart>({
    async pull(controller) {
      if (head.length > 0) {
        controller.enqueue(head.shift()!);
        return;
      }
      const next = await reader.read();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

/**
 * 包装单 runtime 的主模型与便宜模型：
 * - 同轮多步工具回调锁定首步模型不中途切换；
 * - 动态透传当前命中模型的 `provider` 与 `modelId`，便于用量账本准确区分；
 * - 决策超时/异常或便宜模型首包失败时自动无感回退高级模型。
 */
export class TierRouterModel implements LanguageModelV4 {
  readonly specificationVersion = "v4";

  private activeTier: RouteTier = "advanced";
  private readonly runtimeId: string;
  private readonly advancedModel: LanguageModelV4;
  private readonly cheapModel: LanguageModelV4;
  private readonly advancedModelRef: string;
  private readonly cheapModelRef: string;
  private readonly settings: TierRouterModelSettings;
  private readonly transport: DecisionTransport;
  private readonly logger: TierRouterLogger;

  constructor(options: TierRouterModelOptions) {
    this.runtimeId = options.runtimeId;
    this.advancedModel = options.advancedModel;
    this.cheapModel = options.cheapModel;
    this.advancedModelRef = options.advancedModelRef;
    this.cheapModelRef = options.cheapModelRef;
    this.settings = options.settings;
    this.transport = options.transport;
    this.logger = options.logger;
  }

  private get currentTarget(): LanguageModelV4 {
    return this.activeTier === "cheap" ? this.cheapModel : this.advancedModel;
  }

  get provider(): string {
    return this.currentTarget.provider;
  }

  get modelId(): string {
    return this.currentTarget.modelId;
  }

  get supportedUrls(): LanguageModelV4["supportedUrls"] {
    return this.currentTarget.supportedUrls ?? {};
  }

  get currentTier(): RouteTier {
    return this.activeTier;
  }

  private async selectTier(options: LanguageModelV4CallOptions): Promise<RouteTier> {
    const scan = analyzePromptForRouting(options.prompt, {
      maxImages: this.settings.maxImages,
      imagePolicy: this.settings.imagePolicy,
      stickerMaxBytes: this.settings.stickerMaxBytes,
      botNames: this.settings.botNames,
    });

    if (scan.kind === "continuation") {
      this.logger.debug?.(`[tier-router] ${this.runtimeId} continuation -> keep ${this.activeTier}`);
      return this.activeTier;
    }

    if (scan.kind === "fallback-advanced") {
      this.activeTier = "advanced";
      this.logger.info(`[tier-router] ${this.runtimeId} tier=advanced (${this.advancedModelRef}) via=${scan.reason}`);
      return "advanced";
    }

    if (
      this.settings.enableFastRule &&
      matchesFastCheapRule(scan.focusLines, scan.images, {
        maxChars: this.settings.fastRuleMaxChars,
        botNames: this.settings.botNames,
      })
    ) {
      this.activeTier = "cheap";
      this.logger.info(`[tier-router] ${this.runtimeId} tier=cheap (${this.cheapModelRef}) via=fast-rule`);
      return "cheap";
    }

    try {
      const verdict = await this.transport(scan, {
        cheapThreshold: this.settings.cheapThreshold,
        imageCheapThreshold: this.settings.imageCheapThreshold,
        imagePolicy: this.settings.imagePolicy,
        timeoutMs: this.settings.timeoutMs,
        customInstructions: this.settings.decisionInstructions,
        abortSignal: options.abortSignal,
      });
      this.activeTier = verdict.tier;
      const label = verdict.tier === "cheap" ? this.cheapModelRef : this.advancedModelRef;
      this.logger.info(
        `[tier-router] ${this.runtimeId} tier=${verdict.tier} (${label}) via=${verdict.via} pCheap=${verdict.pCheap.toFixed(3)} tokens=${verdict.inputTokens} ${verdict.latencyMs}ms`,
      );
      return verdict.tier;
    } catch (error) {
      if (isAbortError(error, options.abortSignal)) throw error;
      this.activeTier = "advanced";
      this.logger.warn(`[tier-router] ${this.runtimeId} decision error (${formatError(error)}), fallback -> advanced`);
      return "advanced";
    }
  }

  async doGenerate(options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
    const tier = await this.selectTier(options);
    if (tier === "cheap") {
      try {
        return await this.cheapModel.doGenerate(options);
      } catch (error) {
        if (isAbortError(error, options.abortSignal)) throw error;
        this.logger.warn(`[tier-router] ${this.runtimeId} cheap model (${this.cheapModelRef}) generate failed (${formatError(error)}), escalating -> advanced`);
        this.activeTier = "advanced";
        return await this.advancedModel.doGenerate(options);
      }
    }
    return await this.advancedModel.doGenerate(options);
  }

  async doStream(options: LanguageModelV4CallOptions): Promise<LanguageModelV4StreamResult> {
    const tier = await this.selectTier(options);
    if (tier === "cheap") {
      try {
        const result = await this.cheapModel.doStream(options);
        const stream = await guardCheapStream(result.stream);
        return { ...result, stream };
      } catch (error) {
        if (isAbortError(error, options.abortSignal)) throw error;
        this.logger.warn(`[tier-router] ${this.runtimeId} cheap model (${this.cheapModelRef}) stream failed (${formatError(error)}), escalating -> advanced`);
        this.activeTier = "advanced";
        return await this.advancedModel.doStream(options);
      }
    }
    return await this.advancedModel.doStream(options);
  }
}
