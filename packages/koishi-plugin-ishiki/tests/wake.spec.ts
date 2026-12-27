import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createCustomMessage, jsonSchema, tool, type Agent, type AgentMessage, type AgentPlugin, type CustomMessages, type ToolSet } from "@yesimagent/core";
import { createGateway } from "@yesimagent/gateway";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createFinish } from "../src/builtin-tools/finish.js";
import { collapse } from "../src/context/render.js";
import type { ExtensionInstance } from "../src/extension.js";
import { CodemodeConfig } from "../src/profile/config.js";
import { ResourceCenter } from "../src/resource/center.js";
import { AgentRuntime } from "../src/runtime.js";
import type { IshikiMessageCreated } from "../src/types/messages.js";
import {
  StandardWakeupInstance,
  WillingnessWakeupConfig,
  WillingnessWakeupInstance,
  type WakeupEngineInstance,
  type WillingnessAddress,
} from "../src/wakeup/index.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY7sAAAAASUVORK5CYII=";

/** 测试 logger 替身：只要 level 与不抛错的 sink，运行时只在失败路径上碰它。 */
const logger = {
  level: 1,
  debug: (message: string) => void message,
  info: (message: string) => void message,
  warn: (message: string) => void message,
  error: (message: string) => void message,
};

const homes: string[] = [];
const runtimes: AgentRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.stop();
  for (const home of homes.splice(0)) await fs.rm(home, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

type Call = { name: string; input: unknown; id?: string };
function reply(calls: Call[]): Response {
  const chunks =
    calls.length > 0
      ? [
          {
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: calls.map((call, index) => ({
                    index,
                    id: call.id ?? `call-${index}`,
                    type: "function",
                    function: { name: call.name, arguments: JSON.stringify(call.input) },
                  })),
                },
                finish_reason: null,
              },
            ],
          },
          { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        ]
      : [
          { choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ];
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify({ id: "response", object: "chat.completion.chunk", created: 1, model: "vision", ...chunk })}\n\n`).join("") +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

function createdIn(channelId: string, messageId: string, content = "hello", overrides: Partial<IshikiMessageCreated> = {}): CustomMessages {
  return createCustomMessage("ishiki.message.created", {
    platform: "test",
    selfId: "bot",
    channelId,
    messageId,
    timestamp: 1,
    content,
    isDirect: true,
    user: { id: "u" },
    ...overrides,
  });
}

function created(messageId: string, content = "hello"): CustomMessages {
  return createdIn("channel", messageId, content);
}

async function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** 等到条件成立：唤醒在事实提交后异步发生，不能只靠一次 read。 */
async function until(condition: () => Promise<boolean>): Promise<void> {
  for (let index = 0; index < 2000; index += 1) {
    if (await condition()) return;
    await sleep(5);
  }
  throw new Error("condition not reached");
}

async function storedMessages(runtime: AgentRuntime): Promise<AgentMessage[]> {
  return (await runtime.storage.read()).flatMap((entry) => (entry.type === "message" ? [entry.data] : []));
}

function createdIds(messages: readonly AgentMessage[]): string[] {
  return messages.flatMap((message) => (message.role === "custom" && message.type === "ishiki.message.created" ? [message.data.messageId] : []));
}

async function terminalTurns(runtime: AgentRuntime): Promise<number> {
  const entries = await runtime.storage.read();
  return entries.filter(
    (entry) => entry.type === "event" && (entry.data.type === "turn.done" || entry.data.type === "turn.failed" || entry.data.type === "turn.aborted"),
  ).length;
}

async function waitForTurns(runtime: AgentRuntime, expected: number): Promise<void> {
  await until(async () => (await terminalTurns(runtime)) >= expected);
}

const speakTool: ToolSet = {
  speak: tool({
    description: "say something",
    inputSchema: jsonSchema<{ text: string }>({ type: "object", properties: { text: { type: "string" } }, required: ["text"] }),
    execute: async (input) => ({ ok: true, text: input.text }),
  }),
};

function sendMessageTool(success: boolean): ToolSet {
  return {
    send_message: tool({
      description: "send a message",
      inputSchema: jsonSchema<{ messages: string[] }>({
        type: "object",
        properties: { messages: { type: "array", items: { type: "string" } } },
        required: ["messages"],
      }),
      execute: async () =>
        success
          ? { ok: true, ids: ["sent"] }
          : {
              ok: false,
              error: { name: "SendError", message: "failed" },
              sent: [],
              failedAt: 0,
            },
    }),
  };
}

/**
 * 订阅式测试唤醒引擎：对提交后的 created 事实逐条判定，判定为醒且空闲时直接 continue()。
 * 判定跑在独立任务里（订阅回调被 core await，不能阻塞提交边界），dispose 后不再唤醒。
 */
function judgeWakeup(decide: (message: IshikiMessageCreated, agent: Agent) => boolean | Promise<boolean>): WakeupEngineInstance {
  return {
    attach(agent) {
      let disposed = false;
      const unsubscribe = agent.channel.subscribe("agent", (event) => {
        if (event.type !== "message.appended") return;
        const message = event.message;
        if (message.role !== "custom" || message.type !== "ishiki.message.created") return;
        void (async () => {
          if (disposed || !(await decide(message.data, agent))) return;
          if (!disposed && agent.isIdle()) agent.continue();
        })().catch((error: unknown) => logger.warn(`wakeup judgement failed: ${String(error)}`));
      });
      return () => {
        disposed = true;
        unsubscribe();
      };
    },
  };
}

/** 订阅式测试引擎：首条 created 武装一次延迟唤醒，其后的输入合入同一次；dispose 撤销待触发唤醒。 */
function delayedWakeup() {
  const release = Promise.withResolvers<void>();
  const observed: string[] = [];
  const state = { armed: false, disposed: 0 };
  const engine: WakeupEngineInstance = {
    attach(agent) {
      let cancelled = false;
      const unsubscribe = agent.channel.subscribe("agent", (event) => {
        if (event.type !== "message.appended") return;
        const message = event.message;
        if (message.role !== "custom" || message.type !== "ishiki.message.created") return;
        observed.push(message.data.messageId);
        if (state.armed) return;
        state.armed = true;
        void (async () => {
          await release.promise;
          if (cancelled || !agent.isIdle()) return;
          agent.continue();
        })().catch((error: unknown) => logger.warn(`delayed wakeup failed: ${String(error)}`));
      });
      return () => {
        cancelled = true;
        state.disposed += 1;
        unsubscribe();
      };
    },
  };
  return { engine, observed, state, release: release.resolve };
}

async function makeRuntime(options: {
  steps: (index: number) => Call[];
  wakeup?: WakeupEngineInstance;
  gate?: (call: number) => Promise<void>;
  extensions?: ExtensionInstance[];
  externalPlugins?: readonly AgentPlugin[];
  tools?: ToolSet;
  codemode?: boolean;
}): Promise<{ runtime: AgentRuntime; bodies: unknown[] }> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ishiki-wake-"));
  homes.push(home);
  const bodies: unknown[] = [];
  let calls = 0;
  const gateway = createGateway({
    config: {
      providers: {
        mock: {
          api: "openai-completions",
          baseUrl: "https://fixture.invalid/v1",
          apiKey: "test-only",
          models: [{ id: "vision", type: "language", input: ["text"] }],
        },
      },
      groups: { vision: { models: ["mock:vision"] } },
    },
    fetch: async (_url, init) => {
      const call = calls++;
      bodies.push(JSON.parse(String(init?.body)));
      await options.gate?.(call);
      return reply(options.steps(call));
    },
  });
  const runtime = new AgentRuntime({
    id: "wake",
    home,
    model: gateway.languageModel("mock:vision"),
    instructions: "test",
    tools: { finish: createFinish(), ...speakTool, ...options.tools },
    extensions: options.extensions ?? [],
    externalPlugins: options.externalPlugins,
    // 真实 standard 引擎的投影：created 折成 user 行。
    context: { renderMessages: (messages) => collapse(messages) },
    wakeup: options.wakeup ?? judgeWakeup(() => false),
    codemode: CodemodeConfig({ enable: options.codemode ?? false }),
    pacing: { maxSteps: 20, wrapUpSteps: 0, progressAt: 0 },
    debugStream: false,
    logger: logger as never,
    resources: new ResourceCenter("wake", home),
    attachment: { imageInput: false } as never,
  });
  runtimes.push(runtime);
  return { runtime, bodies };
}

const promptOf = (body: unknown): string => JSON.stringify(body);

describe("AgentRuntime wakeup subscription", () => {
  it("decides after the commit and opens on the stored fact, with no synthetic input", async () => {
    let committed = false;
    const { runtime, bodies } = await makeRuntime({
      steps: () => [],
      wakeup: judgeWakeup(async (message, agent) => {
        const entries = await agent.storage.read();
        committed = entries.some(
          (entry) =>
            entry.type === "message" &&
            entry.data.role === "custom" &&
            entry.data.type === "ishiki.message.created" &&
            entry.data.data.messageId === message.messageId,
        );
        return true;
      }),
    });

    await runtime.deliver(created("m1"));
    await waitForTurns(runtime, 1);

    expect(committed).toBe(true);
    const messages = await storedMessages(runtime);
    expect(createdIds(messages)).toEqual(["m1"]);
    expect(messages.filter((message) => message.role === "user")).toEqual([]);
    // 无 prompt 的 continue 靠历史开轮：请求里只有投影后的原文，没有合成的 user 输入。
    const request = bodies[0] as { messages: Array<{ role: string }> };
    expect(request.messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(promptOf(bodies[0])).toContain("hello");
    expect(promptOf(bodies[0])).not.toContain("Continue.");
  });

  it("includes external AgentPlugin instructions in the model request", async () => {
    const { runtime, bodies } = await makeRuntime({
      steps: () => [],
      wakeup: judgeWakeup(() => true),
      externalPlugins: [
        {
          name: "prompt-overlay-test",
          enforce: "post",
          extendInstructions: () => "EXTERNAL_PROMPT_OVERLAY_SENTINEL",
        },
      ],
    });

    await runtime.deliver(created("overlay"));
    await waitForTurns(runtime, 1);

    expect(promptOf(bodies[0])).toContain("EXTERNAL_PROMPT_OVERLAY_SENTINEL");
  });

  it("stays silent when the engine declines while the fact stays stored", async () => {
    const { runtime, bodies } = await makeRuntime({ steps: () => [], wakeup: judgeWakeup(() => false) });

    await runtime.deliver(created("m1"));
    await until(async () => createdIds(await storedMessages(runtime)).length === 1);
    await sleep(50);

    expect(await terminalTurns(runtime)).toBe(0);
    expect(bodies).toHaveLength(0);
    expect(createdIds(await storedMessages(runtime))).toEqual(["m1"]);
  });

  it("merges a burst into one delayed round: input stored on arrival, nothing withheld", async () => {
    const debounce = delayedWakeup();
    const { runtime, bodies } = await makeRuntime({ steps: () => [], wakeup: debounce.engine });

    await runtime.deliver(created("m1", "first part"));
    await runtime.deliver(created("m2", "second part"));
    await runtime.deliver(created("m3", "third part"));
    await until(async () => debounce.observed.length === 3);

    // 输入到达即入事实流：延迟唤醒还没放行，模型请求为零，消息不攒在唤醒里。
    expect(createdIds(await storedMessages(runtime))).toEqual(["m1", "m2", "m3"]);
    expect(bodies).toHaveLength(0);
    expect(await terminalTurns(runtime)).toBe(0);

    debounce.release();
    await waitForTurns(runtime, 1);

    // 三段合入同一轮；这轮靠历史开轮，也没有任何合成的 user 输入。
    expect(await terminalTurns(runtime)).toBe(1);
    expect(promptOf(bodies[0])).toContain("first part");
    expect(promptOf(bodies[0])).toContain("second part");
    expect(promptOf(bodies[0])).toContain("third part");
    expect(promptOf(bodies[0])).not.toContain("Continue.");
    expect((await storedMessages(runtime)).filter((message) => message.role === "user")).toEqual([]);
  });

  it("ignores internal appends and wakes on a matching message through the real standard engine", async () => {
    const { runtime, bodies } = await makeRuntime({
      steps: () => [],
      wakeup: new StandardWakeupInstance({ direct: false, atSelf: false, quoteSelf: false, keywords: ["ishiki-ping"] }),
    });

    // init 与 deliver 落盘的内部附加消息既不该开轮，也必须照常存储。
    await runtime.deliver(created("m1", `<img src="data:image/png;base64,${PNG}"/>`));
    await until(async () => (await storedMessages(runtime)).some((message) => message.role === "custom" && message.type === "ishiki.attachment"));
    await sleep(50);
    expect(await terminalTurns(runtime)).toBe(0);
    const internal = await storedMessages(runtime);
    expect(createdIds(internal)).toEqual(["m1"]);

    await runtime.deliver(created("m2", "ishiki-ping"));
    await waitForTurns(runtime, 1);
    expect(promptOf(bodies[0])).toContain("ishiki-ping");
    expect(promptOf(bodies[0])).not.toContain("Continue.");
    // 这轮自己的 assistant 输出同样是内部附加：不自我唤醒，不追加第二轮。
    await sleep(50);
    expect(await terminalTurns(runtime)).toBe(1);
  });

  it("runtime.wake opens a round on the raw prompt and stores exactly it", async () => {
    const { runtime, bodies } = await makeRuntime({ steps: () => [], wakeup: judgeWakeup(() => false) });

    expect(typeof runtime.wake("first contact")).toBe("string");
    await waitForTurns(runtime, 1);

    const users = (await storedMessages(runtime)).filter((message) => message.role === "user");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ content: "first contact" });
    expect(promptOf(bodies[0])).toContain("first contact");
    expect(promptOf(bodies[0])).not.toContain("Continue.");
  });

  it("runtime.wake supplies content when the prompt is empty", async () => {
    const { runtime, bodies } = await makeRuntime({ steps: () => [], wakeup: judgeWakeup(() => false) });

    expect(typeof runtime.wake()).toBe("string");
    await waitForTurns(runtime, 1);
    expect(typeof runtime.wake("   ")).toBe("string");
    await waitForTurns(runtime, 2);

    const users = (await storedMessages(runtime)).filter((message) => message.role === "user");
    expect(users).toHaveLength(2);
    expect(users[0]).toMatchObject({ content: "Continue." });
    expect(users[1]).toMatchObject({ content: "Continue." });
    expect(promptOf(bodies[0])).toContain("Continue.");
    expect(promptOf(bodies[1])).toContain("Continue.");
  });

  it("a declared secs window opens the next round on stored history", async () => {
    const { runtime, bodies } = await makeRuntime({
      wakeup: judgeWakeup((message) => message.messageId === "m1"),
      steps: (index) => (index === 0 ? [{ name: "wait", input: { i: "等待下一轮", secs: 1 } }] : [{ name: "finish", input: { i: "结束" } }]),
    });

    await runtime.deliver(created("m1", "only an at-mention"));
    await waitForTurns(runtime, 1);
    // 没有任何新消息，纯靠 secs 截止开轮；触发原因要进入模型上下文，避免空唤醒。
    await waitForTurns(runtime, 2);

    expect(bodies).toHaveLength(2);
    expect(promptOf(bodies[1])).toContain("only an at-mention");
    expect(promptOf(bodies[1])).toContain("timer 1s expired");
    const stored = await storedMessages(runtime);
    expect(stored).toEqual(expect.arrayContaining([expect.objectContaining({ role: "user", content: "timer 1s expired" })]));
    expect(stored).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: "ishiki.wake" })]));
  }, 15_000);

  it("treats wait({msgs: 0}) as no declaration: later input opens no round", async () => {
    const { runtime, bodies } = await makeRuntime({
      wakeup: judgeWakeup(() => false),
      steps: () => [{ name: "wait", input: { i: "不声明等待", msgs: 0 } }],
    });

    runtime.wake("check in");
    await waitForTurns(runtime, 1);
    // 保持沉默也是收尾动作：wait 与其余动作同轮收轮，没有第二次模型调用。
    expect(bodies).toHaveLength(1);

    await runtime.deliver(created("m1", "hello"));
    await until(async () => createdIds(await storedMessages(runtime)).length === 1);
    await sleep(50);
    expect(await terminalTurns(runtime)).toBe(1);
  });

  it("does not self-wake without a declaration, and keeps conditions out of the facts", async () => {
    const { runtime, bodies } = await makeRuntime({
      wakeup: judgeWakeup(() => false),
      steps: () => [],
    });

    runtime.wake("scheduled");
    await waitForTurns(runtime, 1);

    // 轮末没有条件：安静地等，不来第二响。
    await sleep(100);
    expect(await terminalTurns(runtime)).toBe(1);
    expect(bodies).toHaveLength(1);

    // 条件是运行态：事实流里没有它的位置。
    const types = new Set((await runtime.storage.read()).map((entry) => entry.type));
    expect([...types]).not.toContain("ishiki.wait");
  });

  it("speaks and declares the next window in one step, without an extra idle step", async () => {
    const { runtime, bodies } = await makeRuntime({
      wakeup: judgeWakeup(() => false),
      steps: () => [
        { name: "wait", input: { i: "等待下一条", msgs: 1 } },
        { name: "speak", input: { i: "回复", text: "said and scheduled" } },
      ],
    });

    runtime.wake("first contact");
    await waitForTurns(runtime, 1);

    // 同一步里既说了话也声明了条件：整轮只有一次模型调用。
    expect(bodies).toHaveLength(1);
    expect(promptOf(bodies[0])).toContain("first contact");
    expect(promptOf(bodies[0])).not.toContain("Continue.");
  });

  it("hands extensions the runtime and disposes them with the runtime", async () => {
    const handles: AgentRuntime[] = [];
    const stopped: string[] = [];
    let disposed = 0;
    const extension: ExtensionInstance = {
      attach: (runtime) => {
        handles.push(runtime);
        return () => {
          disposed += 1;
        };
      },
      stop: () => {
        stopped.push("ext");
      },
    };
    const { runtime } = await makeRuntime({ steps: () => [], wakeup: judgeWakeup(() => true), extensions: [extension] });

    await handles[0]!.deliver(created("m1", "via handle"));
    await waitForTurns(runtime, 1);
    // continue 只在空闲时开轮：等终态事件之后队列真正排空再显式唤醒。
    await until(async () => runtime.agent.isIdle());
    expect(typeof handles[0]!.wake("scheduled")).toBe("string");
    await waitForTurns(runtime, 2);

    await runtime.stop();
    expect(stopped).toEqual(["ext"]);
    expect(disposed).toBe(1);
  });

  it("drops pending wake work on dispose: no late round after stop", async () => {
    const debounce = delayedWakeup();
    const { runtime, bodies } = await makeRuntime({ steps: () => [], wakeup: debounce.engine });

    await runtime.deliver(created("m1"));
    await until(async () => debounce.observed.length === 1);

    await runtime.stop();
    expect(debounce.state.disposed).toBe(1);
    debounce.release();
    await sleep(50);

    expect(await terminalTurns(runtime)).toBe(0);
    expect(bodies).toHaveLength(0);
  });
});

describe("willingness wakeup engine", () => {
  const context = {
    domain: { mode: "channel", platform: "test", selfId: "bot", channelId: "channel" },
    logger,
  } as never;

  it("keeps state isolated by platform, account, and channel", async () => {
    const engine = new WillingnessWakeupInstance(
      {
        base: 0,
        atMention: 100,
        isQuote: 15,
        isDirectMessage: 40,
        probabilityThreshold: 100,
        probabilityAmplifier: 0,
      },
      context,
    );
    const { runtime } = await makeRuntime({ steps: () => [], wakeup: engine });
    const platformAddress: WillingnessAddress = { platform: "test", selfId: "bot", channelId: "shared" };
    const accountAddress: WillingnessAddress = { platform: "other", selfId: "bot", channelId: "shared" };
    const selfAddress: WillingnessAddress = { platform: "test", selfId: "other", channelId: "shared" };

    await runtime.deliver(createdIn("shared", "platform", '<at id="bot"/>', { platform: "test", selfId: "bot", isDirect: false }));
    await runtime.deliver(createdIn("shared", "account", "plain", { platform: "other", selfId: "bot" }));
    await runtime.deliver(
      createdIn("shared", "self", "quoted", {
        platform: "test",
        selfId: "other",
        isDirect: false,
        quote: { id: "quoted", user: { id: "other" } },
      }),
    );

    await until(async () => engine.getCurrentWillingness(platformAddress) >= 99);
    await until(async () => engine.getCurrentWillingness(accountAddress) >= 39);
    await until(async () => engine.getCurrentWillingness(selfAddress) >= 14);
    expect(engine.getCurrentWillingness(platformAddress)).toBeGreaterThan(99);
    expect(engine.getCurrentWillingness(accountAddress)).toBeLessThan(41);
    expect(engine.getCurrentWillingness(selfAddress)).toBeLessThan(16);
  });

  it("adds image willingness only to the matching message", async () => {
    const engine = new WillingnessWakeupInstance(
      {
        base: 1,
        isDirectMessage: 0,
        imageGain: 60,
        probabilityThreshold: 100,
        probabilityAmplifier: 0,
      },
      context,
    );
    const { runtime } = await makeRuntime({ steps: () => [], wakeup: engine });
    const address: WillingnessAddress = { platform: "test", selfId: "bot", channelId: "channel" };

    await runtime.deliver(createdIn("channel", "plain", "plain", { isDirect: false }));
    await until(async () => engine.getCurrentWillingness(address) >= 0.9);
    await runtime.deliver(createdIn("channel", "image", `<img src="data:image/png;base64,${PNG}"/>`, { isDirect: false }));

    await until(async () => engine.getCurrentWillingness(address) > 60);
    expect(engine.getCurrentWillingness(address)).toBeLessThan(62);
  });

  it("charges reply cost once after a successful send_message call", async () => {
    const engine = new WillingnessWakeupInstance(
      {
        base: 0,
        isDirectMessage: 20,
        replyCost: 7,
        probabilityThreshold: 100,
        probabilityAmplifier: 0,
        directForce: true,
        participationWindowSeconds: 0,
      },
      context,
    );
    const { runtime } = await makeRuntime({
      steps: (index) => (index === 0 ? [{ name: "send_message", input: { messages: ["reply"] } }] : []),
      wakeup: engine,
      tools: sendMessageTool(true),
    });
    const address: WillingnessAddress = { platform: "test", selfId: "bot", channelId: "channel" };

    await runtime.deliver(created("m1"));
    await waitForTurns(runtime, 1);
    await until(async () => engine.getCurrentWillingness(address) < 20);
    expect(engine.getCurrentWillingness(address)).toBeGreaterThan(12);
  });

  it("leaves willingness unchanged when send_message reports failure", async () => {
    const engine = new WillingnessWakeupInstance(
      {
        base: 0,
        isDirectMessage: 20,
        replyCost: 7,
        probabilityThreshold: 100,
        probabilityAmplifier: 0,
        directForce: true,
        participationWindowSeconds: 0,
      },
      context,
    );
    const { runtime } = await makeRuntime({
      steps: (index) => (index === 0 ? [{ name: "send_message", input: { messages: ["reply"] } }] : []),
      wakeup: engine,
      tools: sendMessageTool(false),
    });
    const address: WillingnessAddress = { platform: "test", selfId: "bot", channelId: "channel" };

    await runtime.deliver(created("m1"));
    await waitForTurns(runtime, 1);
    await sleep(20);
    expect(engine.getCurrentWillingness(address)).toBeGreaterThan(19);
  });

  it("does not apply the participation bonus to a quote of someone else", async () => {
    const engine = new WillingnessWakeupInstance(
      {
        base: 10,
        atMention: 0,
        isQuote: 0,
        isDirectMessage: 0,
        replyCost: 0,
        probabilityThreshold: 100,
        probabilityAmplifier: 0,
        directForce: true,
        participationInfluence: 1,
      },
      context,
    );
    const { runtime } = await makeRuntime({
      steps: (index) => (index === 0 ? [{ name: "send_message", input: { messages: ["reply"] } }] : []),
      wakeup: engine,
      tools: sendMessageTool(true),
    });
    const address: WillingnessAddress = { platform: "test", selfId: "bot", channelId: "channel" };

    await runtime.deliver(created("m1"));
    await waitForTurns(runtime, 1);
    const before = engine.getCurrentWillingness(address);
    await runtime.deliver(
      createdIn("channel", "quoted", "quoted", {
        isDirect: false,
        quote: { id: "quoted", user: { id: "other" } },
      }),
    );
    await until(async () => engine.getCurrentWillingness(address) > before + 5);
    expect(engine.getCurrentWillingness(address) - before).toBeLessThan(15);
  });

  it("charges codemode sends from a channel without a turn source", async () => {
    const engine = new WillingnessWakeupInstance(
      {
        base: 20,
        isDirectMessage: 0,
        replyCost: 7,
        probabilityThreshold: 100,
        probabilityAmplifier: 0,
        participationWindowSeconds: 0,
      },
      context,
    );
    const { runtime } = await makeRuntime({
      steps: (index) => (index === 0 ? [{ name: "codemode", input: { i: "发送消息", js: 'await tools.send_message({ messages: ["reply"] });' } }] : []),
      wakeup: engine,
      tools: sendMessageTool(true),
      codemode: true,
    });
    const address: WillingnessAddress = { platform: "test", selfId: "bot", channelId: "channel" };

    await runtime.deliver(createdIn("channel", "m1", "plain", { isDirect: false }));
    await until(async () => engine.getCurrentWillingness(address) >= 19);
    runtime.wake();
    await waitForTurns(runtime, 1);
    await until(async () => engine.getCurrentWillingness(address) < 14);
    expect(engine.getCurrentWillingness(address)).toBeLessThan(14);
  });

  it("exports the wakeup schema with the documented defaults", () => {
    expect(WillingnessWakeupConfig({})).toMatchObject({
      base: 12,
      isDirectMessage: 40,
      imageGain: 8,
      maxWillingness: 100,
      probabilityThreshold: 55,
      replyCost: 35,
      participationInfluence: 0.5,
      debounceSeconds: 0,
      bareTriggerDebounceSeconds: 8,
      debounceMaxWaitSeconds: 15,
    });
  });
});

describe("WillingnessWakeupInstance debounce", () => {
  const context = {
    domain: { mode: "channel" as const, platform: "test", selfId: "bot", channelId: "channel" },
    logger,
  } as unknown as Parameters<typeof WillingnessWakeupInstance.prototype.constructor>[1];

  const baseDebounce = {
    base: 0,
    atMention: 100,
    isQuote: 100,
    isDirectMessage: 100,
    imageGain: 100,
    probabilityThreshold: 100,
    probabilityAmplifier: 0,
    atMentionForce: true,
    quoteForce: true,
    directForce: true,
    replyCost: 0,
    debounceSeconds: 0.08,
    bareTriggerDebounceSeconds: 0.18,
    debounceMaxWaitSeconds: 0.35,
  };

  it("normalizes debounce defaults and clamps bare/max wait bounds", () => {
    const disabled = new WillingnessWakeupInstance({ debounceSeconds: 0 }, context);
    expect(disabled.config.debounceSeconds).toBe(0);
    expect(disabled.config.bareTriggerDebounceSeconds).toBe(0);
    expect(disabled.config.debounceMaxWaitSeconds).toBe(0);

    const raised = new WillingnessWakeupInstance({ debounceSeconds: 10 }, context);
    expect(raised.config.debounceSeconds).toBe(10);
    expect(raised.config.bareTriggerDebounceSeconds).toBe(10);
    expect(raised.config.debounceMaxWaitSeconds).toBe(15);

    const raisedAll = new WillingnessWakeupInstance({ debounceSeconds: 20 }, context);
    expect(raisedAll.config.debounceSeconds).toBe(20);
    expect(raisedAll.config.bareTriggerDebounceSeconds).toBe(20);
    expect(raisedAll.config.debounceMaxWaitSeconds).toBe(20);

    const clampedBare = new WillingnessWakeupInstance({ debounceSeconds: 6, bareTriggerDebounceSeconds: 3 }, context);
    expect(clampedBare.config.bareTriggerDebounceSeconds).toBe(6);
  });

  it("merges consecutive messages from the trigger user into one turn", async () => {
    const engine = new WillingnessWakeupInstance(baseDebounce, context);
    const { runtime, bodies } = await makeRuntime({ wakeup: engine, steps: () => [] });

    await runtime.deliver(createdIn("channel", "m1", '<at id="bot"/> first part', { isDirect: false, user: { id: "u1" } }));
    await sleep(30);
    expect(bodies).toHaveLength(0);

    await runtime.deliver(createdIn("channel", "m2", "second part", { isDirect: false, user: { id: "u1" } }));
    await waitForTurns(runtime, 1);

    expect(bodies).toHaveLength(1);
    const prompt = promptOf(bodies[0]);
    expect(prompt).toContain("first part");
    expect(prompt).toContain("second part");
  }, 15_000);

  it("waits longer for bare @bot and bare image triggers, then switches back on text", async () => {
    const engine = new WillingnessWakeupInstance(
      { ...baseDebounce, debounceSeconds: 0.1, bareTriggerDebounceSeconds: 0.3, debounceMaxWaitSeconds: 0.6 },
      context,
    );
    const { runtime, bodies } = await makeRuntime({ wakeup: engine, steps: () => [] });

    // 纯 @bot 触发应等待更长的 bareTriggerDebounceSeconds（300ms）
    await runtime.deliver(createdIn("channel", "at-only", '<at id="bot"/>   \u200b', { isDirect: false, user: { id: "u1" } }));
    await sleep(140);
    expect(bodies).toHaveLength(0);
    await waitForTurns(runtime, 1);
    expect(bodies).toHaveLength(1);

    // 纯图片触发后同用户补发文字，切回常规防抖（100ms）并合并为同一轮
    const started = Date.now();
    await runtime.deliver(createdIn("channel", "img-only", `<img src="data:image/png;base64,${PNG}"/>`, { isDirect: true, user: { id: "u1" } }));
    await sleep(50);
    await runtime.deliver(createdIn("channel", "follow-text", "please check this", { isDirect: true, user: { id: "u1" } }));
    await waitForTurns(runtime, 2);

    const elapsed = Date.now() - started;
    expect(bodies).toHaveLength(2);
    expect(promptOf(bodies[1])).toContain("please check this");
    expect(elapsed).toBeGreaterThanOrEqual(120);
    expect(elapsed).toBeLessThan(290);
  }, 15_000);

  it("does not extend for unrelated bystander messages but extends for another @bot", async () => {
    const engine = new WillingnessWakeupInstance(
      { ...baseDebounce, debounceSeconds: 0.14, bareTriggerDebounceSeconds: 0.28, debounceMaxWaitSeconds: 0.6 },
      context,
    );
    const { runtime, bodies } = await makeRuntime({ wakeup: engine, steps: () => [] });

    const t0 = Date.now();
    await runtime.deliver(createdIn("channel", "a1", '<at id="bot"/> question', { isDirect: false, user: { id: "u1" } }));
    await sleep(80);
    await runtime.deliver(createdIn("channel", "b1", "unrelated chat", { isDirect: false, user: { id: "u2" } }));
    await waitForTurns(runtime, 1);
    expect(Date.now() - t0).toBeLessThan(220);

    const t1 = Date.now();
    await runtime.deliver(createdIn("channel", "a2", '<at id="bot"/> first ask', { isDirect: false, user: { id: "u1" } }));
    await sleep(80);
    await runtime.deliver(createdIn("channel", "c1", '<at id="bot"/> second ask', { isDirect: false, user: { id: "u3" } }));
    await waitForTurns(runtime, 2);
    expect(Date.now() - t1).toBeGreaterThanOrEqual(190);
    expect(promptOf(bodies[1])).toContain("first ask");
    expect(promptOf(bodies[1])).toContain("second ask");
  }, 15_000);

  it("caps continuous follow-ups at debounceMaxWaitSeconds", async () => {
    const engine = new WillingnessWakeupInstance(
      { ...baseDebounce, debounceSeconds: 0.12, bareTriggerDebounceSeconds: 0.24, debounceMaxWaitSeconds: 0.28 },
      context,
    );
    const { runtime, bodies } = await makeRuntime({ wakeup: engine, steps: () => [] });

    const started = Date.now();
    await runtime.deliver(createdIn("channel", "s0", '<at id="bot"/> start', { isDirect: false, user: { id: "u1" } }));
    for (let i = 1; i <= 5; i += 1) {
      await sleep(60);
      if (bodies.length > 0) break;
      await runtime.deliver(createdIn("channel", `s${i}`, `part ${i}`, { isDirect: false, user: { id: "u1" } }));
    }
    await waitForTurns(runtime, 1);
    const elapsed = Date.now() - started;
    expect(bodies).toHaveLength(1);
    expect(elapsed).toBeGreaterThanOrEqual(240);
    expect(elapsed).toBeLessThan(600);
  }, 15_000);

  it("cancels pending debounce timer on turn.start and dispose without affecting a newer attach", async () => {
    const engine1 = new WillingnessWakeupInstance(baseDebounce, context);
    const { runtime: rt1, bodies: bodies1 } = await makeRuntime({ wakeup: engine1, steps: () => [] });
    await rt1.deliver(createdIn("channel", "w1", '<at id="bot"/> hello', { isDirect: false, user: { id: "u1" } }));
    await sleep(25);
    rt1.wake();
    await waitForTurns(rt1, 1);
    await sleep(140);
    expect(bodies1).toHaveLength(1);

    const engine2 = new WillingnessWakeupInstance(baseDebounce, context);
    const { runtime: rt2, bodies: bodies2 } = await makeRuntime({ wakeup: engine2, steps: () => [] });
    await rt2.deliver(createdIn("channel", "w2", '<at id="bot"/> bye', { isDirect: false, user: { id: "u1" } }));
    await sleep(25);
    await rt2.stop();
    await sleep(140);
    expect(bodies2).toHaveLength(0);

    // 复用同一引擎实例先后挂载时，旧挂载的清理函数不得关闭新挂载的防抖唤醒
    const sharedEngine = new WillingnessWakeupInstance(baseDebounce, context);
    const { runtime: firstRt } = await makeRuntime({ wakeup: sharedEngine, steps: () => [] });
    const { runtime: secondRt, bodies: secondBodies } = await makeRuntime({ wakeup: sharedEngine, steps: () => [] });
    await firstRt.stop();
    await secondRt.deliver(createdIn("channel", "w3", '<at id="bot"/> still alive', { isDirect: false, user: { id: "u1" } }));
    await waitForTurns(secondRt, 1);
    expect(secondBodies).toHaveLength(1);
    expect(promptOf(secondBodies[0])).toContain("still alive");
  }, 15_000);
});

describe("declared wake windows (end-to-end)", () => {
  it("wakes on the declared msgs window alone, with no signal", async () => {
    const { runtime } = await makeRuntime({
      wakeup: judgeWakeup((message) => message.messageId === "m1"),
      steps: (index) => (index === 0 ? [{ name: "wait", input: { i: "等待两条", msgs: 2 } }] : []),
    });

    await runtime.deliver(created("m1"));
    await waitForTurns(runtime, 1);
    // 声明 msgs:2 —— 只来一条不够，不该开轮。
    await runtime.deliver(created("m2"));
    await sleep(50);
    expect(await terminalTurns(runtime)).toBe(1);

    // 第二条够数：条件触发，不需要信号。
    await runtime.deliver(created("m3"));
    await waitForTurns(runtime, 2);

    // 触发即清空：再来两条也不该继续开轮。
    await runtime.deliver(created("m4"));
    await runtime.deliver(created("m5"));
    await sleep(50);
    expect(await terminalTurns(runtime)).toBe(2);
  }, 15_000);

  it("answers a split sentence once, in the round the window opens", async () => {
    const { runtime, bodies } = await makeRuntime({
      wakeup: judgeWakeup((message) => message.messageId === "m1"),
      steps: (index) =>
        index === 0 ? [{ name: "wait", input: { i: "等待补全", msgs: 1 } }] : [{ name: "speak", input: { i: "回复", text: "both parts answered" } }],
    });

    await runtime.deliver(created("m1", "first part"));
    await waitForTurns(runtime, 1);
    // 首轮只有一步：wait 本身收尾，不再为空转多跑一次模型。
    expect(bodies).toHaveLength(1);
    expect(promptOf(bodies[0])).toContain("wait");

    await runtime.deliver(created("m2", "second part"));
    await waitForTurns(runtime, 2);

    // 窗口开的这一轮同时看到两段原文，合成一个模型步作答。
    expect(promptOf(bodies[1])).toContain("first part");
    expect(promptOf(bodies[1])).toContain("second part");
    const spoke = (await storedMessages(runtime)).some(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "tool-call" && part.toolName === "speak"),
    );
    expect(spoke).toBe(true);
  }, 15_000);

  it("settles a message that joined mid-turn into the round the window opens", async () => {
    const release = Promise.withResolvers<void>();
    const { runtime, bodies } = await makeRuntime({
      wakeup: judgeWakeup((message) => message.messageId === "m1"),
      gate: async (call) => {
        if (call === 0) await release.promise;
      },
      steps: (index) =>
        index === 0 ? [{ name: "wait", input: { i: "等待补全", msgs: 1 } }] : [{ name: "speak", input: { i: "回复", text: "follow-up sent" } }],
    });

    await runtime.deliver(created("m1", "opening line"));
    await until(async () => bodies.length >= 1);
    await runtime.deliver(created("m2", "arrived while responding"));
    release.resolve();
    await waitForTurns(runtime, 2);

    // 首轮开场时 m2 还没到：它 join 在轮内，随后被声明的窗口结算成下一轮。
    expect(promptOf(bodies[0])).not.toContain("arrived while responding");
    expect(promptOf(bodies[1])).toContain("opening line");
    expect(promptOf(bodies[1])).toContain("arrived while responding");
  }, 15_000);
});
