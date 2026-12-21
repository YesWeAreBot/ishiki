import { readFileSync } from "node:fs";

import { Service, type Context } from "koishi";
import { FailoverModel, ToolcallEngine, ToolcallEngineInstance } from "koishi-plugin-ishiki";
import type { EngineConfig, ExtensionHost, FailoverConfig, LanguageModelV4, ToolcallEngines } from "koishi-plugin-ishiki";

import {
  DEFAULT_DECISION_ENDPOINT,
  DEFAULT_GOOGLE_DECISION_MODEL,
  TierRouterEngineConfigSchema,
  type TierRouterBackend,
  type TierRouterEngineConfig,
  type TierRouterPluginConfig,
} from "./config.js";
import { queryGatewayDecision, queryGoogleDecisions, type DecisionCredentials, type DecisionTransport } from "./decision.js";
import { TierRouterModel, type TierRouterModelSettings } from "./model.js";

const DEFAULT_FAILOVER: FailoverConfig = { attempts: 2, backoffMs: 400, failoverOn: "unavailable" };

declare module "koishi-plugin-ishiki" {
  interface ToolcallEngines {
    "tier-router": TierRouterEngineConfig;
  }
}

function expandEnv(value: string): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/giu, (match, name: string) => process.env[name] ?? match);
}

function readCredentialFile(file: string, logger: { warn(message: string): void }): Partial<DecisionCredentials> {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    return {
      ...(typeof parsed.apiKey === "string" ? { apiKey: parsed.apiKey.trim() } : {}),
      ...(typeof parsed.proxyUrl === "string" ? { proxyUrl: parsed.proxyUrl.trim() } : {}),
      ...(typeof parsed.decisionModel === "string" ? { decisionModel: parsed.decisionModel.trim() } : {}),
      ...(typeof parsed.endpoint === "string" ? { endpoint: parsed.endpoint.trim() } : {}),
    };
  } catch (error) {
    logger.warn(`[tier-router] failed to read credentialFile "${file}": ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

export interface TierRouterToolcallInstanceOptions {
  runtimeId: string;
  cheapModel: LanguageModelV4;
  cheapModelRef: string;
  settings: TierRouterModelSettings;
  transport: DecisionTransport;
  logger: ExtensionHost["logger"];
}

export class TierRouterToolcallInstance extends ToolcallEngineInstance {
  private readonly options: TierRouterToolcallInstanceOptions;

  constructor(options: TierRouterToolcallInstanceOptions) {
    super();
    this.options = options;
  }

  protected middleware = (): undefined => undefined;

  override wrap(model: LanguageModelV4): LanguageModelV4 {
    return new TierRouterModel({
      runtimeId: this.options.runtimeId,
      advancedModel: model,
      advancedModelRef: model.modelId || "profile-model",
      cheapModel: this.options.cheapModel,
      cheapModelRef: this.options.cheapModelRef,
      settings: this.options.settings,
      transport: this.options.transport,
      logger: this.options.logger,
    });
  }
}

export class TierRouterToolcallEngine extends ToolcallEngine<"tier-router"> {
  static inject = ["ishiki"];

  private readonly pluginConfig: TierRouterPluginConfig;

  constructor(ctx: Context, pluginConfig: TierRouterPluginConfig) {
    super(ctx, "tier-router");
    this.pluginConfig = pluginConfig;
    this.Schema = TierRouterEngineConfigSchema;
  }

  private resolveCredentials(decisionModelOverride: string | undefined, logger: ExtensionHost["logger"]): DecisionCredentials {
    const fileCreds = this.pluginConfig.credentialFile.trim().length > 0 ? readCredentialFile(this.pluginConfig.credentialFile.trim(), logger) : {};
    const apiKey = expandEnv(this.pluginConfig.apiKey.trim()) || fileCreds.apiKey || "";
    const endpoint = this.pluginConfig.endpoint.trim() || fileCreds.endpoint || DEFAULT_DECISION_ENDPOINT;
    const proxyUrl = this.pluginConfig.proxyUrl.trim() || fileCreds.proxyUrl || "";
    const decisionModel = decisionModelOverride?.trim() || fileCreds.decisionModel || this.pluginConfig.decisionModel.trim() || DEFAULT_GOOGLE_DECISION_MODEL;
    return {
      apiKey,
      endpoint,
      ...(proxyUrl.length > 0 ? { proxyUrl } : {}),
      decisionModel,
    };
  }

  public [Service.invoke](host: ExtensionHost, config: EngineConfig<Pick<ToolcallEngines, "tier-router">>): ToolcallEngineInstance {
    const override: TierRouterEngineConfig = config["tier-router"] ?? {};
    const cheapModelRef = (override.cheapModel?.trim() || this.pluginConfig.defaultCheapModel.trim()).trim();
    if (cheapModelRef.length === 0) {
      throw new Error('tier-router requires "cheapModel" in profile toolcall config or "defaultCheapModel" in plugin config');
    }

    const backend: TierRouterBackend = override.backend ?? this.pluginConfig.backend;
    const decisionModel = override.decisionModel?.trim() || this.pluginConfig.decisionModel.trim();
    const cheapModel = new FailoverModel(host.gateway, cheapModelRef, DEFAULT_FAILOVER, host.logger);

    const transport: DecisionTransport =
      backend === "gateway"
        ? (input, options) => {
            if (decisionModel.length === 0) {
              throw new Error('tier-router backend="gateway" requires "decisionModel" referencing a type: decision entry in models.yaml');
            }
            return queryGatewayDecision(host.gateway, decisionModel, input, options);
          }
        : (input, options) => {
            const credentials = this.resolveCredentials(override.decisionModel, host.logger);
            if (credentials.apiKey.length === 0) {
              throw new Error('tier-router backend="google-decisions" requires "apiKey" or "credentialFile"');
            }
            return queryGoogleDecisions(input, credentials, options);
          };

    const settings: TierRouterModelSettings = {
      cheapThreshold: override.cheapThreshold ?? this.pluginConfig.cheapThreshold,
      imagePolicy: override.imagePolicy ?? this.pluginConfig.imagePolicy,
      imageCheapThreshold: override.imageCheapThreshold ?? this.pluginConfig.imageCheapThreshold,
      stickerMaxBytes: override.stickerMaxBytes ?? this.pluginConfig.stickerMaxBytes,
      maxImages: override.maxImages ?? this.pluginConfig.maxImages,
      timeoutMs: override.timeoutMs ?? this.pluginConfig.timeoutMs,
      enableFastRule: override.enableFastRule ?? this.pluginConfig.enableFastRule,
      fastRuleMaxChars: override.fastRuleMaxChars ?? this.pluginConfig.fastRuleMaxChars,
      botNames: override.botNames ?? this.pluginConfig.botNames,
      decisionInstructions: override.decisionInstructions ?? this.pluginConfig.decisionInstructions,
    };

    return new TierRouterToolcallInstance({
      runtimeId: host.runtimeId,
      cheapModel,
      cheapModelRef,
      settings,
      transport,
      logger: host.logger,
    });
  }
}
