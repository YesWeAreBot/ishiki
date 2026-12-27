import { readFileSync, statSync } from "node:fs";

import type { LanguageModelV4 } from "@yesimagent/core";
import { Service, type Context } from "koishi";

import type { ExtensionHost } from "../../extension.js";
import { FailoverModel } from "../../failover.js";
import type { EngineConfig, FailoverConfig } from "../../profile/index.js";
import { ToolcallEngine, ToolcallEngineInstance, type ToolcallEngines } from "../engine.js";
import { DEFAULT_DECISION_ENDPOINT, DEFAULT_GOOGLE_DECISION_MODEL, TierRouterToolcallConfig } from "./config.js";
import { queryGatewayDecision, queryGoogleDecisions, type DecisionCredentials, type DecisionTransport } from "./decision.js";
import { TierRouterModel, type TierRouterModelSettings } from "./model.js";

const DEFAULT_FAILOVER: FailoverConfig = { attempts: 2, backoffMs: 400, failoverOn: "unavailable" };

declare module "../engine.js" {
  interface ToolcallEngines {
    "tier-router": TierRouterToolcallConfig;
  }
}

interface CredentialCacheEntry {
  mtimeMs: number;
  size: number;
  credentials: Partial<DecisionCredentials>;
}

function expandEnv(value: string): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/giu, (match, name: string) => process.env[name] ?? match);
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
  public readonly Schema = TierRouterToolcallConfig;

  private readonly credentialCache = new Map<string, CredentialCacheEntry>();

  constructor(ctx: Context) {
    super(ctx, "tier-router");
  }

  private readCredentialFile(file: string, logger: { warn(message: string): void }): Partial<DecisionCredentials> {
    try {
      const info = statSync(file);
      const cached = this.credentialCache.get(file);
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return cached.credentials;
      }
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      const credentials: Partial<DecisionCredentials> = {
        ...(typeof parsed.apiKey === "string" ? { apiKey: parsed.apiKey.trim() } : {}),
        ...(typeof parsed.proxyUrl === "string" ? { proxyUrl: parsed.proxyUrl.trim() } : {}),
        ...(typeof parsed.decisionModel === "string" ? { decisionModel: parsed.decisionModel.trim() } : {}),
        ...(typeof parsed.endpoint === "string" ? { endpoint: parsed.endpoint.trim() } : {}),
      };
      this.credentialCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, credentials });
      return credentials;
    } catch (error) {
      logger.warn(`[tier-router] failed to read credentialFile "${file}": ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  public resolveCredentials(cfg: TierRouterToolcallConfig, logger: { warn(message: string): void }): DecisionCredentials {
    const file = cfg.credentialFile.trim();
    const fileCreds = file.length > 0 ? this.readCredentialFile(file, logger) : {};
    const apiKey = expandEnv(cfg.apiKey.trim()) || fileCreds.apiKey || "";
    const endpoint = cfg.endpoint.trim() || fileCreds.endpoint || DEFAULT_DECISION_ENDPOINT;
    const proxyUrl = cfg.proxyUrl.trim() || fileCreds.proxyUrl || "";
    const decisionModel = cfg.decisionModel.trim() || fileCreds.decisionModel || DEFAULT_GOOGLE_DECISION_MODEL;
    return {
      apiKey,
      endpoint,
      ...(proxyUrl.length > 0 ? { proxyUrl } : {}),
      decisionModel,
    };
  }

  public [Service.invoke](host: ExtensionHost, config: EngineConfig<Pick<ToolcallEngines, "tier-router">>): ToolcallEngineInstance {
    const resolved = TierRouterToolcallConfig(config["tier-router"] ?? {});
    const cheapModelRef = resolved.cheapModel.trim();
    if (cheapModelRef.length === 0) {
      throw new Error('tier-router requires "cheapModel" in profile toolcall.tier-router config');
    }

    const cheapModel = new FailoverModel(host.gateway, cheapModelRef, DEFAULT_FAILOVER, host.logger);

    const transport: DecisionTransport =
      resolved.backend === "gateway"
        ? (input, options) => {
            const decisionModel = resolved.decisionModel.trim();
            if (decisionModel.length === 0) {
              throw new Error('tier-router backend="gateway" requires "decisionModel" referencing a type: decision entry in models.yaml');
            }
            return queryGatewayDecision(host.gateway, decisionModel, input, options);
          }
        : (input, options) => {
            const credentials = this.resolveCredentials(resolved, host.logger);
            if (credentials.apiKey.length === 0) {
              throw new Error('tier-router backend="google-decisions" requires "apiKey" or "credentialFile"');
            }
            return queryGoogleDecisions(input, credentials, options);
          };

    const settings: TierRouterModelSettings = {
      cheapThreshold: resolved.cheapThreshold,
      imagePolicy: resolved.imagePolicy,
      imageCheapThreshold: resolved.imageCheapThreshold,
      stickerMaxBytes: resolved.stickerMaxBytes,
      maxImages: resolved.maxImages,
      timeoutMs: resolved.timeoutMs,
      enableFastRule: resolved.enableFastRule,
      fastRuleMaxChars: resolved.fastRuleMaxChars,
      botNames: resolved.botNames,
      decisionInstructions: resolved.decisionInstructions,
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
