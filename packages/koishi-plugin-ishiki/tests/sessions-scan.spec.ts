import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { App, type Context, Service } from "koishi";
import { afterEach, describe, expect, it, vi } from "vitest";

import Ishiki from "../src/index.js";

const MODELS = [
  "providers:",
  "  mock:",
  "    api: openai-completions",
  "    baseUrl: https://fixture.invalid/v1",
  "    apiKey: test-only-secret",
  "    models:",
  "      - id: vision",
  "        type: language",
  "        input: [text]",
  "",
].join("\n");

function userMessage(id: string, timestamp: number, text: string) {
  return {
    id,
    type: "message",
    timestamp,
    data: { role: "user", content: [{ type: "text", text }] },
  };
}

function assistantMessage(id: string, timestamp: number, turnId: string, input: number, output: number) {
  return {
    id,
    type: "message",
    timestamp,
    turnId,
    data: {
      role: "assistant",
      content: [],
      provider: "mock",
      modelId: "mock:vision",
      usage: {
        inputTokens: input,
        outputTokens: output,
        totalTokens: input + output,
        inputTokenDetails: { noCacheTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    },
  };
}

function turnDone(id: string, timestamp: number, turnId: string, input: number, output: number) {
  return {
    id,
    type: "event",
    timestamp,
    turnId,
    data: {
      type: "turn.done",
      turnId,
      totalUsage: {
        inputTokens: input,
        outputTokens: output,
        totalTokens: input + output,
        inputTokenDetails: { noCacheTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    },
  };
}

class FakeConsole extends Service {
  public clients: Record<string, object> = {};
  public readonly broadcasts: Array<{ type: string; body: unknown }> = [];
  public readonly deliveredData: Array<{ key: string; value: unknown }> = [];

  constructor(ctx: Context) {
    super(ctx, "console", true);
  }

  public async broadcast(type: string, body: unknown): Promise<void> {
    this.broadcasts.push({ type, body });
    const handles = Object.values(this.clients);
    if (handles.length === 0) return;
    if (typeof body === "function") {
      const results = await Promise.all(handles.map((client) => (body as (target: object) => Promise<{ key: string; value: unknown }>)(client)));
      this.deliveredData.push(...results);
    }
  }

  public addListener(): void {}
  public addEntry(): void {}
}

describe("Sessions incremental scan and console refresh throttling", () => {
  const apps: App[] = [];
  let dataPath: string | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    while (apps.length > 0) {
      await apps.pop()?.stop();
    }
    if (dataPath !== undefined) await rm(dataPath, { recursive: true, force: true });
    dataPath = undefined;
  });

  async function startApp(root: string, withConsole = false): Promise<App> {
    const app = new App();
    if (withConsole) app.plugin(FakeConsole);
    app.plugin(Ishiki, { dataPath: root, dumpRequests: false, debugStream: false, logLevel: 0 });
    await app.start();
    apps.push(app);
    return app;
  }

  async function setupDataDir(): Promise<{ root: string; file: string }> {
    dataPath = await mkdtemp(path.join(tmpdir(), "ishiki-scan-"));
    const home = path.join(dataPath, "profiles", "demo", "runtimes", "main");
    await mkdir(home, { recursive: true });
    await writeFile(path.join(dataPath, "models.yaml"), MODELS);
    await writeFile(path.join(home, "runtime.json"), JSON.stringify({ id: "demo/main", profileId: "demo", domain: { mode: "cross" }, createdAt: 1 }));
    return { root: dataPath, file: path.join(home, "events.jsonl") };
  }

  it("matches full-scan results across appends, partial trailing lines, truncation, and in-place overwrites", async () => {
    const { root, file } = await setupDataDir();
    const app = await startApp(root);
    const management = app.get("ishiki")!.management;

    async function expectParityWithFreshScan() {
      const fresh = await startApp(root);
      const freshManagement = fresh.get("ishiki")!.management;
      const [incList, refList] = await Promise.all([management.sessions.list(), freshManagement.sessions.list()]);
      const [incUsage, refUsage] = await Promise.all([management.sessions.usageRecords(), freshManagement.sessions.usageRecords()]);
      expect(incList).toEqual(refList);
      expect(incUsage).toEqual(refUsage);
      return { summary: incList[0], usage: incUsage };
    }

    // 初始写入并冷扫描
    const initial = [
      JSON.stringify(userMessage("m1", 100, "hello")),
      JSON.stringify(assistantMessage("a1", 200, "t1", 10, 5)),
      JSON.stringify(turnDone("d1", 210, "t1", 10, 5)),
    ].join("\n");
    await writeFile(file, `${initial}\n`);
    const first = await expectParityWithFreshScan();
    expect(first.summary).toMatchObject({ entries: 3, messages: 2, turns: 1, tokens: 15, corrupt: 0, lastActivity: 210 });
    expect(first.usage).toHaveLength(1);

    // 完整行追加（包含损坏行和仅 turn.done 兜底用量）
    const appended = ["{corrupt-json", JSON.stringify(turnDone("d2", 300, "t2", 20, 4))].join("\n");
    await appendFile(file, `${appended}\n`);
    const second = await expectParityWithFreshScan();
    expect(second.summary).toMatchObject({ entries: 4, messages: 2, turns: 2, tokens: 15, corrupt: 1, lastActivity: 300 });
    expect(second.usage).toHaveLength(2);

    // 末尾无换行符的半行写入 -> 随后补全该行，触发自动回退重扫
    await appendFile(file, '{"id":"m2","type":"message",');
    const partial = await expectParityWithFreshScan();
    expect(partial.summary).toMatchObject({ entries: 4, corrupt: 2 });

    await appendFile(file, '"timestamp":400,"data":{"role":"user","content":[{"type":"text","text":"tail"}]}}\n');
    const completed = await expectParityWithFreshScan();
    expect(completed.summary).toMatchObject({ entries: 5, messages: 3, corrupt: 1, lastActivity: 400 });

    // 截断变短 -> 回退全量重扫
    await writeFile(file, `${JSON.stringify(userMessage("m3", 500, "short"))}\n`);
    const truncated = await expectParityWithFreshScan();
    expect(truncated.summary).toMatchObject({ entries: 1, messages: 1, turns: 0, tokens: 0, corrupt: 0, lastActivity: 500 });
    expect(truncated.usage).toHaveLength(0);

    // 同文件原地覆写为更长的不同内容 -> 头部指纹变化触发全量重扫
    const overwritten = [
      JSON.stringify(userMessage("m4", 600, "completely-different-first-line-padding-for-head-fingerprint")),
      JSON.stringify(assistantMessage("a4", 700, "t4", 30, 12)),
      JSON.stringify(turnDone("d4", 710, "t4", 30, 12)),
    ].join("\n");
    await writeFile(file, `${overwritten}\n`);
    const replaced = await expectParityWithFreshScan();
    expect(replaced.summary).toMatchObject({ entries: 3, messages: 2, turns: 1, tokens: 42, corrupt: 0, lastActivity: 710 });
    expect(replaced.usage).toHaveLength(1);
    expect(replaced.usage[0]).toMatchObject({ input: 30, output: 12, total: 42 });
  });

  it("reads only newly appended lines incrementally and deduplicates concurrent in-flight scans", async () => {
    const { root, file } = await setupDataDir();
    const initialLines = Array.from({ length: 120 }, (_, index) => JSON.stringify(userMessage(`m-${index}`, 1000 + index, `msg-${index}`)));
    await writeFile(file, `${initialLines.join("\n")}\n`);

    const app = await startApp(root);
    const management = app.get("ishiki")!.management;

    // 冷扫描建立检查点
    const initialList = await management.sessions.list();
    expect(initialList[0]?.entries).toBe(120);
    expect(await management.sessions.usageRecords()).toHaveLength(0);

    // 追加 2 行后，增量扫描只应解析新增的 2 行（绝不重扫前 120 行）
    const delta = [JSON.stringify(assistantMessage("a-new", 2000, "t-new", 15, 5)), JSON.stringify(turnDone("d-new", 2010, "t-new", 15, 5))].join("\n");
    await appendFile(file, `${delta}\n`);

    const parseSpy = vi.spyOn(JSON, "parse");
    const [statsBatch, usageBatch] = await Promise.all([
      Promise.all(Array.from({ length: 6 }, () => management.sessions.list())),
      Promise.all(Array.from({ length: 6 }, () => management.sessions.usageRecords())),
    ]);
    // 12 次并发调用里，readMeta 可能各读一次 runtime.json，但 statsOf 与 usageOf 各自只应增量解析新增的 2 行（远小于 122 行全量）
    const parsedCalls = parseSpy.mock.calls.length;
    parseSpy.mockRestore();

    expect(parsedCalls).toBeLessThan(30);
    for (const batch of statsBatch) {
      expect(batch[0]).toMatchObject({ entries: 122, messages: 121, turns: 1, tokens: 20, lastActivity: 2010 });
    }
    for (const batch of usageBatch) {
      expect(batch).toHaveLength(1);
      expect(batch[0]).toMatchObject({ input: 15, output: 5, total: 20 });
    }
  });

  it("coalesces concurrent provider reads across multiple console clients and refreshes cleanly", async () => {
    const { root, file } = await setupDataDir();
    await writeFile(file, `${JSON.stringify(assistantMessage("a1", 100, "t1", 8, 2))}\n`);

    const app = await startApp(root, true);
    const fakeConsole = app.get("console") as unknown as FakeConsole;
    const host = app.get("ishiki")!;
    const sessionsProvider = app.get("console.services.ishikiSessions")!;
    const usageProvider = app.get("console.services.ishikiUsage")!;

    const listSpy = vi.spyOn(host.management.sessions, "list");
    const syncSpy = vi.spyOn(host.management.usage, "sync");

    // 4 个控制台客户端并发拉取时只计算一次
    fakeConsole.clients = { c1: {}, c2: {}, c3: {}, c4: {} };
    const sessionsBatch = await Promise.all([sessionsProvider.get(), sessionsProvider.get(), sessionsProvider.get(), sessionsProvider.get()]);
    const usageBatch = await Promise.all([usageProvider.get(), usageProvider.get(), usageProvider.get(), usageProvider.get()]);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(sessionsBatch[0]).toBe(sessionsBatch[3]);
    expect(usageBatch[0]).toBe(usageBatch[3]);

    // 主动 refresh 会清空短缓存，并通过 broadcast 让 4 个客户端共享同一次新快照
    await appendFile(file, `${JSON.stringify(assistantMessage("a2", 200, "t2", 12, 3))}\n`);
    fakeConsole.deliveredData.length = 0;
    await sessionsProvider.refresh();
    await usageProvider.refresh();

    await vi.waitFor(() => {
      expect(fakeConsole.deliveredData.filter((item) => item.key === "ishikiSessions")).toHaveLength(4);
      expect(fakeConsole.deliveredData.filter((item) => item.key === "ishikiUsage")).toHaveLength(4);
    });
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect((await sessionsProvider.get()).sessions[0]?.entries).toBe(2);
    expect((await usageProvider.get()).totals.calls).toBe(2);
  });

  it("invalidates an in-flight stale read when refresh() is triggered concurrently", async () => {
    const { root, file } = await setupDataDir();
    await writeFile(file, `${JSON.stringify(assistantMessage("a1", 100, "t1", 8, 2))}\n`);

    const app = await startApp(root, true);
    const fakeConsole = app.get("console") as unknown as FakeConsole;
    const host = app.get("ishiki")!;
    const sessionsProvider = app.get("console.services.ishikiSessions")!;
    fakeConsole.clients = { c1: {}, c2: {} };

    const staleLoaded = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const originalList = host.management.sessions.list.bind(host.management.sessions);
    let callCount = 0;
    vi.spyOn(host.management.sessions, "list").mockImplementation(async (...args) => {
      callCount += 1;
      if (callCount === 1) {
        const stale = await originalList(...args);
        staleLoaded.resolve();
        await gate.promise;
        return stale;
      }
      return originalList(...args);
    });

    const staleRead = sessionsProvider.get();
    await staleLoaded.promise;
    await appendFile(file, `${JSON.stringify(assistantMessage("a2", 200, "t2", 12, 3))}\n`);
    fakeConsole.deliveredData.length = 0;
    await sessionsProvider.refresh();

    await vi.waitFor(() => {
      expect(fakeConsole.deliveredData.filter((item) => item.key === "ishikiSessions")).toHaveLength(2);
    });
    const delivered = fakeConsole.deliveredData.filter((item) => item.key === "ishikiSessions");
    const deliveredSnapshot = delivered[0]?.value as { sessions: Array<{ entries: number }> } | undefined;
    expect(deliveredSnapshot?.sessions[0]?.entries).toBe(2);

    // 旧请求延迟返回后不得污染短缓存
    gate.resolve();
    expect((await staleRead).sessions[0]?.entries).toBe(1);
    expect((await sessionsProvider.get()).sessions[0]?.entries).toBe(2);
  });

  it("throttles sessions.appended console refreshes, skips when idle, and cleans up timers on dispose", async () => {
    const { root, file } = await setupDataDir();
    await writeFile(file, `${JSON.stringify(userMessage("m1", 100, "hi"))}\n`);

    vi.useFakeTimers();

    const app = await startApp(root, true);
    const fakeConsole = app.get("console") as unknown as FakeConsole;
    const host = app.get("ishiki")!;
    const sessionsService = app.get("console.services.ishikiSessions")!;
    const usageService = app.get("console.services.ishikiUsage")!;
    const sessionsRefreshSpy = vi.spyOn(sessionsService, "refresh").mockResolvedValue();
    const usageRefreshSpy = vi.spyOn(usageService, "refresh").mockResolvedValue();

    // 无客户端连接时，仅实时广播事件，不触发重快照刷新
    fakeConsole.clients = {};
    for (let i = 0; i < 5; i++) {
      host.management.sessions.notifyAppended({ id: "demo/main", profileId: "demo" }, 100 + i);
    }
    expect(fakeConsole.broadcasts.filter((item) => item.type === "sessions.appended")).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sessionsRefreshSpy).not.toHaveBeenCalled();
    expect(usageRefreshSpy).not.toHaveBeenCalled();

    // 有控制台客户端连接时，高频 append 合并为 3s 一次会话刷新、10s 一次用量刷新
    fakeConsole.clients = { c1: {}, c2: {} };
    for (let i = 0; i < 10; i++) {
      host.management.sessions.notifyAppended({ id: "demo/main", profileId: "demo" }, 200 + i);
    }
    await vi.advanceTimersByTimeAsync(2999);
    expect(sessionsRefreshSpy).not.toHaveBeenCalled();
    expect(usageRefreshSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(sessionsRefreshSpy).toHaveBeenCalledTimes(1);
    expect(usageRefreshSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(7000);
    expect(usageRefreshSpy).toHaveBeenCalledTimes(1);

    // 卸载时清理待触发定时器
    sessionsRefreshSpy.mockClear();
    usageRefreshSpy.mockClear();
    host.management.sessions.notifyAppended({ id: "demo/main", profileId: "demo" }, 300);
    await app.stop();
    apps.pop();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sessionsRefreshSpy).not.toHaveBeenCalled();
    expect(usageRefreshSpy).not.toHaveBeenCalled();
  });
});
