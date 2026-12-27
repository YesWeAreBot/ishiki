import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Prompt, LanguageModelV4StreamPart } from "@yesimagent/core";
import { App, Context } from "koishi";
import { afterEach, describe, expect, it, vi } from "vitest";

import Ishiki, {
  TierRouterModel,
  TierRouterToolcallConfig,
  TierRouterToolcallEngine,
  ToolcallEngine,
  analyzePromptForRouting,
  compactDecisionLine,
  isStickerOnlyFocus,
  matchesFastCheapRule,
  queryGatewayDecision,
  queryGoogleDecisions,
  type DecisionVerdict,
  type ExtensionHost,
} from "../src/index.js";

function makeMockModel(
  provider: string,
  modelId: string,
  options: {
    failGenerate?: boolean;
    failStream?: boolean;
    onStreamCancel?: () => void;
    capturePrompt?: (prompt: LanguageModelV4Prompt) => void;
  } = {},
) {
  let calls = 0;
  const model: LanguageModelV4 & { getCalls(): number } = {
    specificationVersion: "v4",
    provider,
    modelId,
    supportedUrls: {},
    getCalls: () => calls,
    async doGenerate(callOptions: LanguageModelV4CallOptions) {
      calls += 1;
      options.capturePrompt?.(callOptions.prompt);
      if (options.failGenerate) throw new Error(`${modelId} unavailable`);
      return {
        content: [{ type: "text", text: `from:${modelId}` }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
        warnings: [],
      };
    },
    async doStream(callOptions: LanguageModelV4CallOptions) {
      calls += 1;
      options.capturePrompt?.(callOptions.prompt);
      if (options.failStream) {
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({ type: "error", error: new Error(`${modelId} rate limited`) });
            },
            cancel() {
              options.onStreamCancel?.();
            },
          }),
        };
      }
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-delta", id: "t1", delta: `stream:${modelId}` });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      };
    },
  };
  return model;
}

async function readStreamText(stream: ReadableStream<LanguageModelV4StreamPart>): Promise<string> {
  const reader = stream.getReader();
  const chunks: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.type === "text-delta") chunks.push(value.delta);
  }
  return chunks.join("");
}

function makeLogger() {
  return {
    info: vi.fn<(message: string) => void>(),
    warn: vi.fn<(message: string) => void>(),
    debug: vi.fn<(message: string) => void>(),
  };
}

const DEFAULT_SETTINGS = {
  cheapThreshold: 0.58,
  imagePolicy: "prefer-advanced" as const,
  imageCheapThreshold: 0.92,
  stickerMaxBytes: 262_144,
  maxImages: 2,
  timeoutMs: 5000,
  enableFastRule: true,
  fastRuleMaxChars: 10,
  botNames: ["小助手"],
};

function makeVerdict(tier: "cheap" | "advanced", pCheap: number, via: DecisionVerdict["via"] = "decision-text"): DecisionVerdict {
  return { tier, via, pCheap, pAdvanced: 1 - pCheap, confidence: Math.max(pCheap, 1 - pCheap), inputTokens: 320, latencyMs: 120 };
}

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("tier-router prompt analysis", () => {
  it("matches short casual greetings and ignores quotes, links, images, and long text", () => {
    expect(matchesFastCheapRule(["[12-21 19:00] 用户A(10001) #m1: @小助手 摸摸~"], [], { botNames: ["小助手"] })).toBe(true);
    expect(matchesFastCheapRule(['[12-21 19:00] 用户A(10001) #m2: <at id="bot-1"/> 早安'], [], { botNames: ["小助手"] })).toBe(true);
    expect(matchesFastCheapRule(["[12-21 19:00] 用户A(10001) #m3: 摸摸 https://example.com"], [])).toBe(false);
    expect(matchesFastCheapRule(['[12-21 19:00] 用户A(10001) #m4: <quote id="m0"/> 摸摸'], [])).toBe(false);
    expect(matchesFastCheapRule(["[12-21 19:00] 用户A(10001) #m5: 摸摸"], [{ mediaType: "image/png", bytes: new Uint8Array([1]) }])).toBe(false);
  });

  it("compacts verbose card/image/quote/at XML tags on decision copy without losing card title", () => {
    const longJson =
      '<json data="{&quot;ver&quot;:&quot;1.0.0.1&quot;,&quot;prompt&quot;:&quot;[卡片]测试标题&quot;,&quot;extra&quot;:&quot;' +
      "x".repeat(600) +
      '&quot;}"/>';
    const compacted = compactDecisionLine(
      `[12-21 20:08] 用户A(10001) #c1: ${longJson} <img src="asset://abc" summary="" sub-type="0"/> <quote id="1"/> <at id="bot-1"/>`,
      ["bot-1"],
    );
    expect(compacted).not.toContain("asset://");
    expect(compacted).not.toContain("&quot;");
    expect(compacted).toContain("[卡片:[卡片]测试标题]");
    expect(compacted).toContain("[图片]");
    expect(compacted).toContain("[引用]");
    expect(compacted).toContain("@bot");
    expect(compactDecisionLine("a".repeat(500)).length).toBe(301);
  });

  it("isolates older history images and compacts rich XML for a fresh text turn", () => {
    const fakePng = new Uint8Array([137, 80, 78, 71]);
    const longJson = '<json data="{&quot;prompt&quot;:&quot;[小程序]示例卡片&quot;,&quot;pad&quot;:&quot;' + "z".repeat(400) + '&quot;}"/>';
    const prompt: LanguageModelV4Prompt = [
      { role: "system", content: "You are a helpful group assistant." },
      { role: "user", content: [{ type: "text", text: `[12-21 18:50] 用户A(10001) #old1: ${longJson}` }] },
      {
        role: "user",
        content: [{ type: "text", text: '[12-21 18:51] 用户B(10002) #pic1: <img src="asset://oldhash" summary="" sub-type="0"/>' }],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Attachment material from platform onebot:bot-1, channel group-1, message pic1. This is source data." },
          { type: "file", mediaType: "image/png", data: { type: "data", data: fakePng } },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "t1", toolName: "send_message", input: JSON.stringify({ messages: ["收到啦"] }) }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "t1", toolName: "send_message", output: { type: "json", value: { ok: true } } }],
      },
      { role: "user", content: [{ type: "text", text: '[12-21 18:55] 用户C(10003) #new1: <quote id="m0"/><at id="bot-1"/> 接上一句聊聊' }] },
    ];

    const scan = analyzePromptForRouting(prompt, { imagePolicy: "prefer-advanced" });
    expect(scan.kind).toBe("evaluate");
    if (scan.kind !== "evaluate") return;
    expect(scan.images).toHaveLength(0);
    expect(scan.recentText).toContain("[卡片:[小程序]示例卡片]");
    expect(scan.recentText).toContain("[图片]");
    expect(scan.recentText).not.toContain("asset://");
    expect(scan.recentText).toContain("assistant: 收到啦");
    expect(scan.pendingText).toContain("[引用]");
    expect(scan.pendingText).toContain("@提及");
  });

  it("extracts #messageId accurately when nickname contains '#' and keeps inline user images", () => {
    const smallPng = new Uint8Array([137, 80, 78, 71]);
    const stickerWithHashNick: LanguageModelV4Prompt = [
      { role: "user", content: [{ type: "text", text: '[12-21 19:00] 猫猫#01(10001) #s1: <img src="asset://s" summary="[动画表情]" sub-type="1"/>' }] },
      {
        role: "user",
        content: [
          { type: "text", text: "Attachment material from platform onebot:bot-1, channel group-1, message s1. This is source data." },
          { type: "file", mediaType: "image/png", data: { type: "data", data: smallPng } },
        ],
      },
    ];
    const scan = analyzePromptForRouting(stickerWithHashNick, { imagePolicy: "prefer-advanced" });
    expect(scan).toMatchObject({ kind: "evaluate", images: [expect.objectContaining({ messageId: "s1" })] });

    const directInlineImage: LanguageModelV4Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "[12-21 19:01] 用户A(10001) #m9: 看看这张图" },
          { type: "file", mediaType: "image/png", data: smallPng },
        ],
      },
    ];
    expect(analyzePromptForRouting(directInlineImage, { imagePolicy: "prefer-advanced" })).toEqual({
      kind: "fallback-advanced",
      reason: "image-direct",
    });
  });

  it("retains addressed questions in pendingText even when followed by bystander chatter in the same burst", () => {
    const prompt: LanguageModelV4Prompt = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: [
              '[12-21 19:00] 用户A(10001) #m1: <at id="bot-1"/> 帮我证明费马大定理的 n=4 情形',
              "[12-21 19:00] 路人B(10002) #m2: 哈哈",
              "[12-21 19:00] 路人C(10003) #m3: 草",
              "[12-21 19:00] 路人D(10004) #m4: 确实",
              "[12-21 19:00] 路人E(10005) #m5: 围观",
              "[12-21 19:00] 路人F(10006) #m6: +1",
              "[12-21 19:00] 路人G(10007) #m7: 看看",
            ].join("\n"),
          },
        ],
      },
    ];

    const scan = analyzePromptForRouting(prompt, { imagePolicy: "prefer-advanced" });
    expect(scan.kind).toBe("evaluate");
    if (scan.kind !== "evaluate") return;
    expect(scan.pendingText).toContain("费马大定理");
  });

  it("routes normal, multiple, and oversize images straight to advanced under prefer-advanced", () => {
    const smallPng = new Uint8Array([137, 80, 78, 71]);
    const normalPrompt: LanguageModelV4Prompt = [
      { role: "user", content: [{ type: "text", text: '[12-21 19:00] 用户A(10001) #img1: <img src="asset://a" summary="" sub-type="0"/>' }] },
      {
        role: "user",
        content: [
          { type: "text", text: "Attachment material from platform onebot:bot-1, channel group-1, message img1. This is source data." },
          { type: "file", mediaType: "image/png", data: { type: "data", data: smallPng } },
        ],
      },
    ];
    expect(analyzePromptForRouting(normalPrompt, { imagePolicy: "prefer-advanced" })).toEqual({
      kind: "fallback-advanced",
      reason: "image-direct",
    });

    const stickerFocus = ['[12-21 19:00] 用户A(10001) #s1: <img src="asset://s" summary="[动画表情]" sub-type="1"/>'];
    expect(isStickerOnlyFocus(stickerFocus, [{ mediaType: "image/png", bytes: smallPng }])).toBe(true);
    expect(isStickerOnlyFocus(stickerFocus, [{ mediaType: "image/png", bytes: new Uint8Array(262_145) }])).toBe(false);
    expect(
      isStickerOnlyFocus(stickerFocus, [
        { mediaType: "image/png", bytes: smallPng },
        { mediaType: "image/png", bytes: smallPng },
      ]),
    ).toBe(false);

    const stickerPrompt: LanguageModelV4Prompt = [
      { role: "user", content: [{ type: "text", text: stickerFocus[0]! }] },
      {
        role: "user",
        content: [
          { type: "text", text: "Attachment material from platform onebot:bot-1, channel group-1, message s1. This is source data." },
          { type: "file", mediaType: "image/png", data: { type: "data", data: smallPng } },
        ],
      },
    ];
    const evalScan = analyzePromptForRouting(stickerPrompt, { imagePolicy: "prefer-advanced" });
    expect(evalScan).toMatchObject({ kind: "evaluate", images: [expect.objectContaining({ mediaType: "image/png" })] });

    expect(analyzePromptForRouting(stickerPrompt, { imagePolicy: "always-advanced" })).toEqual({
      kind: "fallback-advanced",
      reason: "image-direct",
    });
  });
});

describe("TierRouterModel orchestration and failover", () => {
  it("bypasses decision API on fast-rule and keeps turn continuity locked across tool steps and pacing reminders", async () => {
    const logger = makeLogger();
    const transport = vi.fn<() => Promise<DecisionVerdict>>(async () => makeVerdict("advanced", 0.02));
    const cheap = makeMockModel("cheap-provider", "cheap-model");
    const advanced = makeMockModel("adv-provider", "adv-model");

    const router = new TierRouterModel({
      runtimeId: "profile/group-1",
      advancedModel: advanced,
      cheapModel: cheap,
      advancedModelRef: "adv-provider:adv-model",
      cheapModelRef: "cheap-provider:cheap-model",
      settings: DEFAULT_SETTINGS,
      transport,
      logger,
    });

    const step0: LanguageModelV4Prompt = [
      { role: "system", content: "System prompt" },
      { role: "user", content: [{ type: "text", text: "[12-21 19:00] 用户A(10001) #m1: @小助手 摸摸~" }] },
    ];
    const res0 = await router.doGenerate({ prompt: step0 });
    expect(res0.content[0]).toEqual({ type: "text", text: "from:cheap-model" });
    expect(transport).not.toHaveBeenCalled();
    expect(router.provider).toBe("cheap-provider");
    expect(router.modelId).toBe("cheap-model");

    const step1: LanguageModelV4Prompt = [
      ...step0,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "sticker_send", input: "{}" }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "sticker_send", output: { type: "json", value: { ok: true } } }] },
      { role: "user", content: [{ type: "text", text: "Step budget: 1 step left in this waking." }] },
    ];
    await router.doGenerate({ prompt: step1 });
    expect(transport).not.toHaveBeenCalled();
    expect(cheap.getCalls()).toBe(2);
    expect(advanced.getCalls()).toBe(0);
  });

  it("does not mutate the original prompt sent to the underlying model", async () => {
    let seenText = "";
    const cheap = makeMockModel("cheap-provider", "cheap-model", {
      capturePrompt(prompt) {
        const last = prompt.at(-1);
        if (last?.role === "user" && last.content[0]?.type === "text") seenText = last.content[0].text;
      },
    });
    const advanced = makeMockModel("adv-provider", "adv-model");
    const router = new TierRouterModel({
      runtimeId: "profile/group-1",
      advancedModel: advanced,
      cheapModel: cheap,
      advancedModelRef: "adv-provider:adv-model",
      cheapModelRef: "cheap-provider:cheap-model",
      settings: DEFAULT_SETTINGS,
      transport: async () => makeVerdict("cheap", 0.91),
      logger: makeLogger(),
    });

    const originalLine = '[12-21 19:00] 用户A(10001) #m1: <json data="{&quot;prompt&quot;:&quot;card&quot;}"/> 聊聊这个';
    await router.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: originalLine }] }] });
    expect(seenText).toBe(originalLine);
  });

  it("falls back to advanced on decision error and cancels cheap stream when failing before content", async () => {
    const logger = makeLogger();
    const onStreamCancel = vi.fn<() => void>();
    const cheapBroken = makeMockModel("cheap-provider", "cheap-model", { failStream: true, failGenerate: true, onStreamCancel });
    const advanced = makeMockModel("adv-provider", "adv-model");
    const router = new TierRouterModel({
      runtimeId: "profile/group-1",
      advancedModel: advanced,
      cheapModel: cheapBroken,
      advancedModelRef: "adv-provider:adv-model",
      cheapModelRef: "cheap-provider:cheap-model",
      settings: DEFAULT_SETTINGS,
      transport: async () => {
        throw new Error("decision timeout");
      },
      logger,
    });

    const prompt: LanguageModelV4Prompt = [{ role: "user", content: [{ type: "text", text: "[12-21 19:00] 用户A(10001) #m1: 你觉得呢" }] }];
    const gen = await router.doGenerate({ prompt });
    expect(gen.content[0]).toEqual({ type: "text", text: "from:adv-model" });
    expect(cheapBroken.getCalls()).toBe(0);

    const streamRes = await router.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "[12-21 19:01] 用户A(10001) #m2: @小助手 早安" }] }],
    });
    expect(await readStreamText(streamRes.stream)).toBe("stream:adv-model");
    expect(onStreamCancel).toHaveBeenCalledOnce();
    expect(cheapBroken.getCalls()).toBe(1);
    expect(advanced.getCalls()).toBe(2);
    expect(router.currentTier).toBe("advanced");
  });
});

describe("decision backends, credentials, proxy cleanup, and core engine registration", () => {
  it("calls google-decisions REST endpoint with multimodal payload and enforces text/image thresholds", async () => {
    let lastBody: Record<string, unknown> | undefined;
    let lastKey: string | undefined;
    let pCheapToReturn = 0.8;

    const server = http.createServer((req, res) => {
      lastKey = String(req.headers["x-goog-api-key"] ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        lastBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            answers: {
              tier: {
                type: "choice",
                choice: "cheap",
                probabilities: { cheap: pCheapToReturn, advanced: 1 - pCheapToReturn },
                confidence: pCheapToReturn,
              },
            },
            usage: { total_input_tokens: 345, total_output_tokens: 0 },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const endpoint = `http://127.0.0.1:${port}/v1beta/decisions`;

    try {
      const imgVerdict = await queryGoogleDecisions(
        { recentText: "", pendingText: "[动画表情]", images: [{ mediaType: "image/png", bytes: new Uint8Array([137, 80, 78, 71]) }] },
        { apiKey: "test-key", endpoint, decisionModel: "gemini-decision-1" },
        { cheapThreshold: 0.58, imageCheapThreshold: 0.92, imagePolicy: "prefer-advanced", timeoutMs: 2000 },
      );
      expect(lastKey).toBe("test-key");
      expect(Array.isArray(lastBody?.input)).toBe(true);
      expect(imgVerdict.tier).toBe("advanced");
      expect(imgVerdict.via).toBe("decision-multimodal");

      pCheapToReturn = 0.63;
      const textVerdict = await queryGoogleDecisions(
        { recentText: "用户A: 上文", pendingText: "用户B: 接梗聊聊", images: [] },
        { apiKey: "test-key", endpoint, decisionModel: "gemini-decision-1" },
        { cheapThreshold: 0.58, imageCheapThreshold: 0.92, imagePolicy: "prefer-advanced", timeoutMs: 2000 },
      );
      expect(textVerdict.tier).toBe("cheap");
      expect(textVerdict.inputTokens).toBe(345);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it("destroys active tunneled proxy socket when request times out after CONNECT succeeds", async () => {
    const tunnelClosed = Promise.withResolvers<void>();
    const openSockets = new Set<import("node:net").Socket>();
    const proxyServer = http.createServer();
    proxyServer.on("connect", (_req, clientSocket) => {
      openSockets.add(clientSocket);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      clientSocket.resume();
      clientSocket.on("end", () => clientSocket.destroy());
      clientSocket.on("close", () => {
        openSockets.delete(clientSocket);
        tunnelClosed.resolve();
      });
    });

    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = proxyServer.address() as AddressInfo;

    try {
      await expect(
        queryGoogleDecisions(
          { recentText: "", pendingText: "你好", images: [] },
          {
            apiKey: "test-key",
            endpoint: "http://example.invalid/v1beta/decisions",
            proxyUrl: `http://127.0.0.1:${port}`,
          },
          { cheapThreshold: 0.58, imageCheapThreshold: 0.92, imagePolicy: "prefer-advanced", timeoutMs: 120 },
        ),
      ).rejects.toThrow("timeout");

      await expect(Promise.race([tunnelClosed.promise, new Promise((_, reject) => setTimeout(() => reject(new Error("socket leaked")), 1000))])).resolves.toBe(
        undefined,
      );
    } finally {
      for (const sock of openSockets) sock.destroy();
      proxyServer.closeAllConnections();
      await new Promise<void>((resolve, reject) => proxyServer.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it("supports gateway decisionModel backend and reports gateway-image-fallback on images", async () => {
    const doDecide = vi.fn<() => Promise<Record<string, unknown>>>(async () => ({
      answers: { tier: { type: "choice", choice: "cheap", probabilities: { cheap: 0.72, advanced: 0.28 }, confidence: 0.72 } },
    }));
    const gateway = { decisionModel: vi.fn<() => { doDecide: typeof doDecide }>(() => ({ doDecide })) } as unknown as ExtensionHost["gateway"];

    const verdict = await queryGatewayDecision(
      gateway,
      "typesafe:jev-latest",
      { recentText: "", pendingText: "聊聊今天天气", images: [] },
      { cheapThreshold: 0.58, imageCheapThreshold: 0.92, imagePolicy: "prefer-advanced", timeoutMs: 2000 },
    );
    expect(verdict.tier).toBe("cheap");
    expect(verdict.via).toBe("decision-gateway");
    expect(doDecide).toHaveBeenCalledOnce();

    const imageFallback = await queryGatewayDecision(
      gateway,
      "typesafe:jev-latest",
      { recentText: "", pendingText: "[图片]", images: [{ mediaType: "image/png", bytes: new Uint8Array([1, 2, 3]) }] },
      { cheapThreshold: 0.58, imageCheapThreshold: 0.92, imagePolicy: "prefer-advanced", timeoutMs: 2000 },
    );
    expect(imageFallback.tier).toBe("advanced");
    expect(imageFallback.via).toBe("gateway-image-fallback");
  });

  it("honors credentialFile endpoint when profile endpoint is omitted and respects explicit overrides", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ishiki-tier-router-"));
    tempDirs.push(dir);
    const credFile = path.join(dir, "creds.json");
    await writeFile(
      credFile,
      JSON.stringify({
        apiKey: "file-key",
        endpoint: "https://custom.invalid/v1beta/decisions",
        decisionModel: "file-decision-model",
        proxyUrl: "http://127.0.0.1:7890",
      }),
    );

    const ctx = new Context();
    const engine = new TierRouterToolcallEngine(ctx);
    const logger = makeLogger();

    const fromFile = engine.resolveCredentials(TierRouterToolcallConfig({ cheapModel: "cheap:m", credentialFile: credFile }), logger);
    expect(fromFile).toEqual({
      apiKey: "file-key",
      endpoint: "https://custom.invalid/v1beta/decisions",
      decisionModel: "file-decision-model",
      proxyUrl: "http://127.0.0.1:7890",
    });

    const overridden = engine.resolveCredentials(
      TierRouterToolcallConfig({
        cheapModel: "cheap:m",
        credentialFile: credFile,
        endpoint: "https://override.invalid/v1beta/decisions",
        decisionModel: "override-model",
      }),
      logger,
    );
    expect(overridden.endpoint).toBe("https://override.invalid/v1beta/decisions");
    expect(overridden.decisionModel).toBe("override-model");
    expect(overridden.apiKey).toBe("file-key");
  });

  it("auto-registers ishiki.engine.toolcall.tier-router as a built-in core engine", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ishiki-tier-core-"));
    tempDirs.push(dir);
    const app = new App();
    app.plugin(Ishiki, { dataPath: dir, dumpRequests: false, debugStream: false, logLevel: 0 });
    await app.start();
    try {
      expect(typeof ToolcallEngine.GetService(app, "tier-router")).toBe("function");
    } finally {
      await app.stop();
    }
  });
});
