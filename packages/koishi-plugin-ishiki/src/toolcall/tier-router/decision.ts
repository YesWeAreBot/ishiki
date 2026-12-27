import http from "node:http";
import https from "node:https";
import tls from "node:tls";

import type { JSONValue } from "@yesimagent/core";

import type { ExtensionHost } from "../../extension.js";
import { DEFAULT_DECISION_ENDPOINT, DEFAULT_GOOGLE_DECISION_MODEL, type TierRouterImagePolicy } from "./config.js";
import type { PromptImage } from "./prompt.js";

export type RouteTier = "cheap" | "advanced";

export interface DecisionInput {
  recentText: string;
  pendingText: string;
  images: PromptImage[];
}

export interface DecisionVerdict {
  tier: RouteTier;
  via: "decision-text" | "decision-multimodal" | "decision-gateway" | "oversize-image" | "gateway-image-fallback";
  pCheap: number;
  pAdvanced: number;
  confidence: number;
  inputTokens: number;
  latencyMs: number;
}

export interface DecisionCredentials {
  apiKey: string;
  endpoint?: string;
  proxyUrl?: string;
  decisionModel?: string;
}

export interface DecisionOptions {
  cheapThreshold: number;
  imageCheapThreshold: number;
  imagePolicy: TierRouterImagePolicy;
  timeoutMs: number;
  customInstructions?: string;
  abortSignal?: AbortSignal;
}

export type DecisionTransport = (input: DecisionInput, options: DecisionOptions) => Promise<DecisionVerdict>;

const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

export function buildRouterInstructions(customInstructions?: string): string {
  const base = [
    "You are a model router for a group chat assistant.",
    "Evaluate ONLY what capability is needed to reply to [最新待回复消息] (use [最近群聊上下文] only as background reference; do NOT escalate simply because an earlier turn discussed a hard topic).",
    "Choose 'cheap' when [最新待回复消息] is casual banter, playful teasing, joke follow-ups, brief acknowledgments, greetings, affection/petting, daily small talk, or a simple reaction sticker.",
    "Choose 'advanced' when [最新待回复消息] asks a knowledge, literature, history, science, or fact question (including potential trick/hallucination tests), presents a math, logic, or coding problem (in text or inside an attached image), asks to analyze a complex screenshot/document, requires recalling specific past group memories, or asks for long creative writing/storytelling.",
    "Images in group chats frequently contain subtle memes, multi-panel jokes, text screenshots, or visual details: whenever an image is attached, prefer 'advanced' unless the image is unmistakably a simple reaction sticker with no complex text or multi-panel gag.",
  ];
  const extra = customInstructions?.trim();
  if (extra && extra.length > 0) base.push(extra);
  return base.join(" ");
}

export function buildRouterQuestions(customInstructions?: string) {
  return {
    tier: {
      type: "choice" as const,
      instructions: buildRouterInstructions(customInstructions),
      criteria: {
        cheap: "Casual banter, teasing/joke follow-up, greeting, affection/petting, daily small talk, or unmistakable simple reaction sticker.",
        advanced:
          "Knowledge/fact check (including trick questions), math/logic/coding problem (text or image), complex image reading, memory search, or deep creative writing.",
      },
    },
  };
}

interface HttpPostResult {
  status: number;
  text: string;
}

function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function postJson(
  targetUrl: string,
  headers: Readonly<Record<string, string>>,
  body: unknown,
  options: { proxyUrl?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<HttpPostResult> {
  return new Promise((resolve, reject) => {
    const { proxyUrl, timeoutMs, signal } = options;
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const target = new URL(targetUrl);
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    const requestHeaders = { ...headers, "content-length": String(payload.byteLength) };
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cleanupAbort: (() => void) | undefined;
    let destroyActive: (() => void) | undefined;

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      cleanupAbort?.();
      cb();
    };

    const fail = (error: unknown): void => {
      destroyActive?.();
      finish(() => reject(error));
    };

    if (signal) {
      const onAbort = (): void => fail(createAbortError());
      signal.addEventListener("abort", onAbort, { once: true });
      cleanupAbort = () => signal.removeEventListener("abort", onAbort);
    }

    const handleResponse = (res: http.IncomingMessage): void => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", (error) => finish(() => reject(error)));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        finish(() => resolve({ status: res.statusCode ?? 0, text }));
      });
    };

    const trimmedProxy = proxyUrl?.trim();
    if (!trimmedProxy) {
      const transport = target.protocol === "http:" ? http : https;
      const req = transport.request(
        {
          hostname: target.hostname,
          port: target.port || (target.protocol === "http:" ? 80 : 443),
          path: `${target.pathname}${target.search}`,
          method: "POST",
          headers: requestHeaders,
        },
        handleResponse,
      );
      destroyActive = () => req.destroy();
      timer = setTimeout(() => fail(new Error(`decision request timeout after ${timeoutMs}ms`)), timeoutMs);
      req.on("error", (error) => finish(() => reject(error)));
      req.write(payload);
      req.end();
      return;
    }

    const proxy = new URL(trimmedProxy);
    const targetPort = target.port || (target.protocol === "http:" ? "80" : "443");
    const connectHeaders: Record<string, string> = {};
    if (proxy.username || proxy.password) {
      const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`, "utf8").toString("base64");
      connectHeaders["proxy-authorization"] = `Basic ${auth}`;
    }
    const connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: connectHeaders,
    });
    destroyActive = () => connectReq.destroy();
    timer = setTimeout(() => fail(new Error(`decision proxy timeout after ${timeoutMs}ms`)), timeoutMs);

    connectReq.on("connect", (res, socket) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(() => reject(new Error(`proxy CONNECT status ${res.statusCode}`)));
        return;
      }
      if (target.protocol === "http:") {
        const req = http.request(
          {
            hostname: target.hostname,
            port: Number(targetPort),
            path: `${target.pathname}${target.search}`,
            method: "POST",
            headers: requestHeaders,
            createConnection: () => socket,
          },
          handleResponse,
        );
        destroyActive = () => {
          req.destroy();
          socket.destroy();
        };
        req.on("error", (error) => finish(() => reject(error)));
        req.write(payload);
        req.end();
        return;
      }

      const tlsSocket = tls.connect({ socket, servername: target.hostname });
      tlsSocket.on("error", (error) => finish(() => reject(error)));
      const req = https.request(
        {
          hostname: target.hostname,
          path: `${target.pathname}${target.search}`,
          method: "POST",
          headers: requestHeaders,
          createConnection: () => tlsSocket,
        },
        handleResponse,
      );
      destroyActive = () => {
        req.destroy();
        tlsSocket.destroy();
        socket.destroy();
      };
      req.on("error", (error) => finish(() => reject(error)));
      req.write(payload);
      req.end();
    });
    connectReq.on("error", (error) => finish(() => reject(error)));
    connectReq.end();
  });
}

function formatDecisionText(input: DecisionInput): string {
  return ["[最近群聊上下文]", input.recentText || "(无前文)", "", "[最新待回复消息]", input.pendingText || "(无文字，仅发送了下方附加图片)"].join("\n");
}

function resolveVerdict(
  probs: { cheap?: unknown; advanced?: unknown },
  choice: unknown,
  confidence: unknown,
  hasImages: boolean,
  options: DecisionOptions,
  via: DecisionVerdict["via"],
  inputTokens: number,
  latencyMs: number,
): DecisionVerdict {
  const pCheap = typeof probs.cheap === "number" && Number.isFinite(probs.cheap) ? probs.cheap : 0;
  const pAdvanced = typeof probs.advanced === "number" && Number.isFinite(probs.advanced) ? probs.advanced : 1 - pCheap;
  const effectiveThreshold = hasImages ? options.imageCheapThreshold : options.cheapThreshold;
  const selected = choice === "cheap" || (choice === undefined && pCheap > pAdvanced) ? "cheap" : "advanced";
  const tier: RouteTier = selected === "cheap" && pCheap >= effectiveThreshold ? "cheap" : "advanced";

  return {
    tier,
    via,
    pCheap,
    pAdvanced,
    confidence: typeof confidence === "number" && Number.isFinite(confidence) ? confidence : Math.max(pCheap, pAdvanced),
    inputTokens,
    latencyMs,
  };
}

/**
 * 通过 Google Gemini Decisions API（`POST /v1beta/decisions`，0 输出 Token）执行文本或多模态路由判定。
 */
export async function queryGoogleDecisions(input: DecisionInput, credentials: DecisionCredentials, options: DecisionOptions): Promise<DecisionVerdict> {
  const textBlock = formatDecisionText(input);
  let requestInput: string | Array<Record<string, string>>;

  if (input.images.length > 0) {
    if (input.images.some((image) => image.bytes.byteLength > MAX_INLINE_IMAGE_BYTES)) {
      return {
        tier: "advanced",
        via: "oversize-image",
        pCheap: 0,
        pAdvanced: 1,
        confidence: 1,
        inputTokens: 0,
        latencyMs: 0,
      };
    }
    requestInput = [
      { type: "text", text: `${textBlock}\n[附带图片如下]` },
      ...input.images.map((image) => ({
        type: "image",
        data: Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength).toString("base64"),
        mime_type: image.mediaType,
      })),
    ];
  } else {
    requestInput = textBlock;
  }

  const started = Date.now();
  const res = await postJson(
    credentials.endpoint?.trim() || DEFAULT_DECISION_ENDPOINT,
    {
      "x-goog-api-key": credentials.apiKey,
      "content-type": "application/json; charset=utf-8",
    },
    {
      model: credentials.decisionModel?.trim() || DEFAULT_GOOGLE_DECISION_MODEL,
      input: requestInput,
      questions: buildRouterQuestions(options.customInstructions),
    },
    {
      proxyUrl: credentials.proxyUrl,
      timeoutMs: options.timeoutMs,
      signal: options.abortSignal,
    },
  );
  const latencyMs = Date.now() - started;

  if (res.status !== 200) {
    throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 240)}`);
  }

  const parsed = JSON.parse(res.text) as {
    answers?: {
      tier?: {
        choice?: unknown;
        confidence?: unknown;
        probabilities?: { cheap?: unknown; advanced?: unknown };
      };
    };
    usage?: { total_input_tokens?: unknown };
  };
  const answer = parsed.answers?.tier;
  const inputTokens = typeof parsed.usage?.total_input_tokens === "number" ? parsed.usage.total_input_tokens : 0;

  return resolveVerdict(
    answer?.probabilities ?? {},
    answer?.choice,
    answer?.confidence,
    input.images.length > 0,
    options,
    input.images.length > 0 ? "decision-multimodal" : "decision-text",
    inputTokens,
    latencyMs,
  );
}

/**
 * 复用 Ishiki `models.yaml` 中已声明的 `type: decision` 模型执行路由判定。
 * 由于网关 `doDecide` 仅接受 JSON `state`，在 `prefer-advanced` / `always-advanced` 模式下若当前消息带图直接走高级模型。
 */
export async function queryGatewayDecision(
  gateway: ExtensionHost["gateway"],
  decisionModelRef: string,
  input: DecisionInput,
  options: DecisionOptions,
): Promise<DecisionVerdict> {
  if (input.images.length > 0 && options.imagePolicy !== "decide") {
    return {
      tier: "advanced",
      via: "gateway-image-fallback",
      pCheap: 0,
      pAdvanced: 1,
      confidence: 1,
      inputTokens: 0,
      latencyMs: 0,
    };
  }

  const model = gateway.decisionModel(decisionModelRef as Parameters<typeof gateway.decisionModel>[0]);
  const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, AbortSignal.timeout(options.timeoutMs)]) : AbortSignal.timeout(options.timeoutMs);

  const started = Date.now();
  const state: Record<string, JSONValue> = {
    recent_context: input.recentText || "(无前文)",
    pending_message: input.pendingText || "(无文字)",
    has_image: input.images.length > 0,
    image_count: input.images.length,
  };
  const result = await model.doDecide({
    state: [{ type: "json", value: state }],
    questions: buildRouterQuestions(options.customInstructions),
    abortSignal: signal,
  });
  const latencyMs = Date.now() - started;

  const answer = (result as { answers?: Record<string, { choice?: unknown; confidence?: unknown; probabilities?: { cheap?: unknown; advanced?: unknown } }> })
    .answers?.tier;
  return resolveVerdict(answer?.probabilities ?? {}, answer?.choice, answer?.confidence, input.images.length > 0, options, "decision-gateway", 0, latencyMs);
}
