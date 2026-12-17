import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import type Ishiki from "../index.js";
import { ManagementError } from "./errors.js";
import type { ManagementEventBus } from "./events.js";
import { baseReference, domainLabel } from "./reference.js";
import type {
  CorruptLine,
  LogEntry,
  RuntimeMeta,
  RuntimeState,
  SessionEntries,
  SessionEntryFilters,
  SessionFilters,
  SessionReadDirection,
  SessionSummary,
  UsageRecord,
} from "./types.js";

interface SessionRecord {
  id: string;
  profileId: string;
  home: string;
  file: string;
  meta: RuntimeMeta;
  active: boolean;
}

interface FileStats {
  size: number;
  mtimeMs: number;
  entries: number;
  messages: number;
  turns: number;
  tokens: number;
  corrupt: number;
  lastActivity?: number;
  lines: number;
}

interface FileScanCheckpoint {
  size: number;
  mtimeMs: number;
  ino: number;
  birthtimeMs: number;
  completeNewline: boolean;
  lines: number;
  head: Buffer;
}

interface StatsScan extends FileScanCheckpoint {
  stats: FileStats;
}

interface UsageScan extends FileScanCheckpoint {
  records: UsageRecord[];
  turnsWithUsage: Set<string>;
}

export interface SessionArchiveResult {
  sessionId: string;
  profileId: string;
  path: string;
  files: string[];
}

export interface SessionArchivePlan {
  sessionId: string;
  profileId: string;
  files: string[];
}

const CHUNK = 64 * 1024;
const HEAD_FINGERPRINT_BYTES = 64;

/** 归档目录名：本地时间 `YYYYMMDD-HHmmss` 加 uuid，避免同一秒内冲突。 */
function archiveStamp(date: Date): string {
  const months = twoDigits(date.getMonth() + 1);
  const days = twoDigits(date.getDate());
  const hours = twoDigits(date.getHours());
  const minutes = twoDigits(date.getMinutes());
  const seconds = twoDigits(date.getSeconds());
  return `${date.getFullYear()}${months}${days}-${hours}${minutes}${seconds}`;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

/** 逐行读取 JSONL；只处理回调需要的那段，游标是字节偏移加行号。 */
async function scanLines(
  file: string,
  startOffset: number,
  startLine: number,
  visit: (text: string, offset: number, line: number, nextOffset: number) => boolean | void,
): Promise<void> {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    let position = startOffset;
    let line = startLine;
    let lineStart = startOffset;
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    while (position < info.size) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK, info.size - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      buffer += decoder.write(chunk.subarray(0, bytesRead));
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const raw = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const text = raw.replace(/\r$/, "");
        const offset = lineStart;
        lineStart += Buffer.byteLength(raw, "utf8") + 1;
        const stop = visit(text, offset, line, lineStart);
        line++;
        if (stop) return;
        index = buffer.indexOf("\n");
      }
    }
    buffer += decoder.end();
    if (buffer.length > 0) visit(buffer.replace(/\r$/, ""), lineStart, line, lineStart + Buffer.byteLength(buffer, "utf8"));
  } finally {
    await handle.close();
  }
}

/**
 * 逐行扫描 JSONL，并支持在文件仅发生完整行追加时从上次字节偏移增量续读。
 * 当文件被截断、原地覆写或上次末尾未以换行符结束时，自动调用 `onReset` 并从偏移 0 全量重扫。
 */
async function scanLinesTracked(
  file: string,
  checkpoint: FileScanCheckpoint | undefined,
  onReset: () => void,
  visit: (text: string, offset: number, line: number, nextOffset: number) => boolean | void,
): Promise<FileScanCheckpoint> {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    let canIncremental =
      checkpoint !== undefined &&
      checkpoint.size > 0 &&
      checkpoint.completeNewline &&
      checkpoint.ino === info.ino &&
      checkpoint.birthtimeMs === info.birthtimeMs &&
      info.size >= checkpoint.size;
    if (canIncremental && checkpoint !== undefined && checkpoint.head.length > 0) {
      const probe = Buffer.allocUnsafe(checkpoint.head.length);
      const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
      if (bytesRead !== checkpoint.head.length || !probe.equals(checkpoint.head)) {
        canIncremental = false;
      }
    }

    let position = canIncremental && checkpoint !== undefined ? checkpoint.size : 0;
    let line = canIncremental && checkpoint !== undefined ? checkpoint.lines + 1 : 1;
    let lineStart = position;
    if (!canIncremental) onReset();

    let head = canIncremental && checkpoint !== undefined ? checkpoint.head : Buffer.allocUnsafe(Math.min(HEAD_FINGERPRINT_BYTES, info.size));
    let headFilled = canIncremental ? head.length : 0;
    let buffer = "";
    let lastByte = -1;
    let readAny = false;
    const decoder = new StringDecoder("utf8");
    while (position < info.size) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK, info.size - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      readAny = true;
      lastByte = chunk[bytesRead - 1];
      if (headFilled < head.length) {
        const take = Math.min(head.length - headFilled, bytesRead);
        chunk.copy(head, headFilled, 0, take);
        headFilled += take;
      }
      position += bytesRead;
      buffer += decoder.write(chunk.subarray(0, bytesRead));
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const raw = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const text = raw.replace(/\r$/, "");
        const offset = lineStart;
        lineStart += Buffer.byteLength(raw, "utf8") + 1;
        const stop = visit(text, offset, line, lineStart);
        line++;
        if (stop) break;
        index = buffer.indexOf("\n");
      }
    }
    buffer += decoder.end();
    if (buffer.length > 0) {
      visit(buffer.replace(/\r$/, ""), lineStart, line, lineStart + Buffer.byteLength(buffer, "utf8"));
      line++;
    }
    if (headFilled < head.length) head = head.subarray(0, headFilled);
    const completeNewline = info.size === 0 ? true : readAny ? lastByte === 10 : canIncremental;
    return {
      size: info.size,
      mtimeMs: info.mtimeMs,
      ino: info.ino,
      birthtimeMs: info.birthtimeMs,
      completeNewline,
      lines: line - 1,
      head,
    };
  } finally {
    await handle.close();
  }
}

/** 从游标前一行开始反向读取 JSONL，用于优先返回最新记录。 */
async function scanLinesBackward(
  file: string,
  endOffset: number,
  endLine: number,
  visit: (text: string, offset: number, line: number) => boolean | void,
): Promise<void> {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    let lineEnd = Math.min(endOffset, info.size);
    let line = endLine - 1;
    if (lineEnd <= 0) return;

    // 游标位于行首；文件末尾的换行不能生成一个额外空行。
    const lastByte = Buffer.allocUnsafe(1);
    await handle.read(lastByte, 0, 1, lineEnd - 1);
    if (lastByte[0] === 10) lineEnd--;

    while (lineEnd >= 0) {
      let boundary = -1;
      let scanEnd = lineEnd;
      while (scanEnd > 0 && boundary < 0) {
        const scanStart = Math.max(0, scanEnd - CHUNK);
        const chunk = Buffer.allocUnsafe(scanEnd - scanStart);
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, scanStart);
        if (bytesRead === 0) break;
        const index = chunk.subarray(0, bytesRead).lastIndexOf(10);
        if (index >= 0) boundary = scanStart + index;
        scanEnd = scanStart;
      }

      const start = boundary < 0 ? 0 : boundary + 1;
      const length = lineEnd - start;
      const bytes = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(bytes, filled, length - filled, start + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      const text = bytes.subarray(0, filled).toString("utf8").replace(/\r$/, "");
      if (visit(text, start, line)) return;
      if (start === 0) return;
      lineEnd = start - 1;
      line--;
    }
  } finally {
    await handle.close();
  }
}

function parseCursor(cursor: string | null | undefined): { offset: number; line: number } {
  if (cursor === undefined || cursor === null || cursor.length === 0) return { offset: 0, line: 1 };
  const [offset, line] = cursor.split(":");
  const parsedOffset = Number(offset);
  const parsedLine = Number(line);
  if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0 || !Number.isSafeInteger(parsedLine) || parsedLine < 1) {
    throw new ManagementError("invalid", `会话游标无效: ${cursor}`);
  }
  return { offset: parsedOffset, line: parsedLine };
}

function fields(value: unknown): Record<string, unknown> | undefined {
  // JSON 解析结果在边界处没有类型，先确认是普通对象再逐字段检查。
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function textField(source: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = source?.[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(source: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = source?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

interface ReadUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

function readUsage(source: unknown): ReadUsage | undefined {
  const usage = fields(source);
  if (usage === undefined) return undefined;
  const inputDetails = fields(usage.inputTokenDetails);
  const input = numberField(usage, "inputTokens");
  const output = numberField(usage, "outputTokens");
  const total = numberField(usage, "totalTokens");
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: numberField(inputDetails, "cacheReadTokens") ?? 0,
    cacheWrite: numberField(inputDetails, "cacheWriteTokens") ?? 0,
    total: total ?? (input ?? 0) + (output ?? 0),
  };
}

function entryCost(entry: LogEntry): number {
  if (entry.type !== "message") return 0;
  const message = fields(entry.data);
  if (textField(message, "role") !== "assistant") return 0;
  return readUsage(message?.usage)?.total ?? 0;
}

export class SessionsManager {
  private readonly statsCache = new Map<string, StatsScan>();
  private readonly usageCache = new Map<string, UsageScan>();
  private readonly statsPending = new Map<string, Promise<FileStats>>();
  private readonly usagePending = new Map<string, Promise<UsageRecord[]>>();

  constructor(
    private readonly host: Ishiki,
    private readonly events: ManagementEventBus,
  ) {}

  public notifyAppended(record: { id: string; profileId: string }, timestamp = Date.now()): void {
    this.events.emit("sessions.appended", {
      sessionId: record.id,
      profileId: record.profileId,
      runtimeId: record.id,
      timestamp,
    });
  }

  public async list(filters: SessionFilters = {}): Promise<SessionSummary[]> {
    const records = await this.records();
    const limit = filters.limit ?? 200;
    const summaries: SessionSummary[] = [];
    for (const record of records) {
      if (filters.profileId !== undefined && record.profileId !== filters.profileId) continue;
      const stats = await this.statsOf(record.file);
      const summary = this.summaryOf(record, stats);
      if (filters.keyword !== undefined) {
        const haystack = `${summary.id} ${summary.profileId} ${summary.domainLabel}`.toLowerCase();
        if (!haystack.includes(filters.keyword.toLowerCase())) continue;
      }
      if (filters.from !== undefined && (summary.lastActivity ?? 0) < filters.from) continue;
      if (filters.to !== undefined && (summary.lastActivity ?? 0) > filters.to) continue;
      summaries.push(summary);
      if (summaries.length >= limit) break;
    }
    return summaries.sort((left, right) => (right.lastActivity ?? 0) - (left.lastActivity ?? 0));
  }

  public async read(
    sessionId: string,
    cursor: string | null | undefined,
    limit: number,
    filters: SessionEntryFilters = {},
    direction: SessionReadDirection = "forward",
  ): Promise<SessionEntries> {
    const record = (await this.records()).find((entry) => entry.id === sessionId);
    if (record === undefined) throw new ManagementError("not-found", `会话不存在: ${sessionId}`);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new ManagementError("invalid", "单次读取条数需要在 1 到 500 之间");
    }
    if (direction !== "forward" && direction !== "backward") {
      throw new ManagementError("invalid", `会话读取方向无效: ${direction}`);
    }
    if (!existsSync(record.file)) {
      return {
        sessionId,
        entries: [],
        corrupt: [],
        tailCursor: "0:1",
        stats: { entries: 0, messages: 0, turns: 0, tokens: 0, corrupt: 0 },
      };
    }

    const stats = await this.statsOf(record.file);
    const tailCursor = `${stats.size}:${stats.lines + 1}`;
    if (direction === "backward") {
      const entries: LogEntry[] = [];
      const corrupt: CorruptLine[] = [];
      const boundary = cursor === undefined || cursor === null || cursor.length === 0 ? undefined : parseCursor(cursor);
      let previousCursor: string | undefined;
      await scanLinesBackward(record.file, boundary?.offset ?? stats.size, boundary?.line ?? stats.lines + 1, (text, offset, line) => {
        if (text.length === 0) return false;
        let entry: LogEntry;
        try {
          entry = JSON.parse(text) as LogEntry;
        } catch (error) {
          corrupt.push({ line, error: error instanceof Error ? error.message : String(error) });
          return false;
        }
        if (!matches(entry, filters)) return false;
        entries.push(entry);
        if (entries.length < limit) return false;
        // 已到文件起点时不能再向前分页，避免返回重复游标。
        if (offset > 0) previousCursor = `${offset}:${line}`;
        return true;
      });
      entries.reverse();
      corrupt.reverse();
      return {
        sessionId,
        entries,
        corrupt,
        previousCursor,
        tailCursor,
        stats: {
          entries: stats.entries,
          messages: stats.messages,
          turns: stats.turns,
          tokens: stats.tokens,
          corrupt: stats.corrupt,
        },
      };
    }

    const start = parseCursor(cursor);
    const entries: LogEntry[] = [];
    const corrupt: CorruptLine[] = [];
    let nextCursor: string | undefined;
    let lastOffset = start.offset;
    let lastLine = start.line;

    await scanLines(record.file, start.offset, start.line, (text, offset, line, nextOffset) => {
      lastOffset = nextOffset;
      lastLine = line + 1;
      if (text.length === 0) return false;
      let entry: LogEntry;
      try {
        entry = JSON.parse(text) as LogEntry;
      } catch (error) {
        corrupt.push({ line, error: error instanceof Error ? error.message : String(error) });
        return false;
      }
      if (!matches(entry, filters)) return false;
      entries.push(entry);
      if (entries.length < limit) return false;
      nextCursor = `${nextOffset}:${line + 1}`;
      return true;
    });

    return {
      sessionId,
      entries,
      corrupt,
      nextCursor: nextCursor ?? (lastOffset < stats.size ? `${lastOffset}:${lastLine}` : undefined),
      tailCursor,
      stats: {
        entries: stats.entries,
        messages: stats.messages,
        turns: stats.turns,
        tokens: stats.tokens,
        corrupt: stats.corrupt,
      },
    };
  }

  public async stats(sessionId: string): Promise<SessionEntries["stats"]> {
    const record = (await this.records()).find((entry) => entry.id === sessionId);
    if (record === undefined) throw new ManagementError("not-found", `会话不存在: ${sessionId}`);
    const stats = await this.statsOf(record.file);
    return { entries: stats.entries, messages: stats.messages, turns: stats.turns, tokens: stats.tokens, corrupt: stats.corrupt };
  }

  /** 汇总所有会话里可推导出的用量，供用量账本增量记账。 */
  public async usageRecords(): Promise<UsageRecord[]> {
    const records = await this.records();
    const collected: UsageRecord[] = [];
    for (const record of records) {
      collected.push(...(await this.usageOf(record)));
    }
    return collected;
  }

  public async stateOf(sessionId: string, runtimeState: (id: string) => RuntimeState | undefined): Promise<RuntimeState> {
    const record = (await this.records()).find((entry) => entry.id === sessionId);
    if (record === undefined) return "stopped";
    return runtimeState(record.id) ?? (record.active ? "idle" : "stopped");
  }

  /** 归档前检查：会话存在、已停止且至少有一份可移动的文件。 */
  public async planArchive(sessionId: string): Promise<SessionArchivePlan> {
    const record = await this.recordOf(sessionId);
    if (record.active) {
      throw new ManagementError("conflict", `会话 ${sessionId} 仍在运行，请先执行 ishiki.runtime.stop ${sessionId}`);
    }
    const files = ["resources", "events.jsonl"].filter((name) => existsSync(path.join(record.home, name)));
    if (files.length === 0) throw new ManagementError("not-found", `会话 ${sessionId} 没有可归档的文件`);
    return { sessionId: record.id, profileId: record.profileId, files };
  }

  /** 归档会话：把 events.jsonl 与 resources 移到实例目录下的 archives/<时间>_<uuid>。 */
  public async archive(plan: SessionArchivePlan): Promise<SessionArchiveResult> {
    const record = await this.recordOf(plan.sessionId);
    if (record.active) {
      throw new ManagementError("conflict", `会话 ${plan.sessionId} 仍在运行，请先执行 ishiki.runtime.stop ${plan.sessionId}`);
    }
    const targets = plan.files.map((name) => path.join(record.home, name)).filter((target) => existsSync(target));
    if (targets.length === 0) throw new ManagementError("not-found", `会话 ${plan.sessionId} 没有可归档的文件`);
    const destination = path.join(record.home, "archives", `${archiveStamp(new Date())}_${randomUUID()}`);
    await mkdir(destination, { recursive: true });
    // resources 先移，events.jsonl 最后移：它是会话在列表中可见的条件，作为归档完成的标记。
    for (const target of targets) await rename(target, path.join(destination, path.basename(target)));
    this.statsCache.delete(record.file);
    this.usageCache.delete(record.file);
    const result: SessionArchiveResult = {
      sessionId: plan.sessionId,
      profileId: record.profileId,
      path: destination,
      files: targets.map((target) => path.basename(target)),
    };
    return result;
  }

  private async recordOf(sessionId: string): Promise<SessionRecord> {
    const record = (await this.records()).find((entry) => entry.id === sessionId);
    if (record === undefined) throw new ManagementError("not-found", `会话不存在: ${sessionId}`);
    return record;
  }

  private summaryOf(record: SessionRecord, stats: FileStats): SessionSummary {
    return {
      id: record.id,
      profileId: record.profileId,
      runtimeId: record.id,
      domainLabel: domainLabel(record.meta.domain),
      mode: record.meta.domain.mode,
      state: record.active ? "idle" : "stopped",
      entries: stats.entries,
      messages: stats.messages,
      turns: stats.turns,
      tokens: stats.tokens,
      lastActivity: stats.lastActivity,
      file: record.file,
      corrupt: stats.corrupt,
    };
  }

  private async records(): Promise<SessionRecord[]> {
    const records = new Map<string, SessionRecord>();
    for (const [id, runtime] of this.host.runtimes) {
      const meta = await this.readMeta(runtime.home, id);
      records.set(runtime.home, {
        id: meta.id,
        profileId: meta.profileId,
        home: runtime.home,
        file: path.join(runtime.home, "events.jsonl"),
        meta,
        active: true,
      });
    }

    const profilesRoot = path.join(this.host.dataPath, "profiles");
    if (existsSync(profilesRoot)) {
      for (const profileEntry of await readdir(profilesRoot, { withFileTypes: true })) {
        if (!profileEntry.isDirectory()) continue;
        const runtimesRoot = path.join(profilesRoot, profileEntry.name, "runtimes");
        if (!existsSync(runtimesRoot)) continue;
        for (const runtimeEntry of await readdir(runtimesRoot, { withFileTypes: true })) {
          if (!runtimeEntry.isDirectory()) continue;
          const home = path.join(runtimesRoot, runtimeEntry.name);
          if (records.has(home)) continue;
          if (!existsSync(path.join(home, "events.jsonl"))) continue;
          const meta = await this.readMeta(home, `${profileEntry.name}/${runtimeEntry.name}`);
          records.set(home, { id: meta.id, profileId: meta.profileId, home, file: path.join(home, "events.jsonl"), meta, active: false });
        }
      }
    }
    return [...records.values()];
  }

  private async readMeta(home: string, fallbackId: string): Promise<RuntimeMeta> {
    const file = path.join(home, "runtime.json");
    if (existsSync(file)) {
      try {
        const meta = JSON.parse(await readFile(file, "utf8")) as RuntimeMeta;
        if (typeof meta.id === "string" && typeof meta.profileId === "string") return meta;
      } catch {
        // 元数据损坏时用目录结构推断，日志本身仍然可读。
      }
    }
    const profileId = fallbackId.split("/")[0];
    return { id: fallbackId, profileId, domain: { mode: "cross" }, createdAt: 0 };
  }

  private async statsOf(file: string): Promise<FileStats> {
    if (!existsSync(file)) {
      this.statsCache.delete(file);
      return { size: 0, mtimeMs: 0, entries: 0, messages: 0, turns: 0, tokens: 0, corrupt: 0, lines: 0 };
    }
    const info = await stat(file);
    const cached = this.statsCache.get(file);
    if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.stats;
    const pending = this.statsPending.get(file);
    if (pending !== undefined) return pending;

    const task = this.scanStats(file).finally(() => {
      if (this.statsPending.get(file) === task) this.statsPending.delete(file);
    });
    this.statsPending.set(file, task);
    return task;
  }

  private async scanStats(file: string): Promise<FileStats> {
    const latest = this.statsCache.get(file);
    let stats: FileStats =
      latest !== undefined ? { ...latest.stats } : { size: 0, mtimeMs: 0, entries: 0, messages: 0, turns: 0, tokens: 0, corrupt: 0, lines: 0 };
    const checkpoint = await scanLinesTracked(
      file,
      latest,
      () => {
        stats = { size: 0, mtimeMs: 0, entries: 0, messages: 0, turns: 0, tokens: 0, corrupt: 0, lines: 0 };
      },
      (text) => {
        stats.lines++;
        if (text.length === 0) return false;
        let entry: LogEntry;
        try {
          entry = JSON.parse(text) as LogEntry;
        } catch {
          stats.corrupt++;
          return false;
        }
        stats.entries++;
        const timestamp = typeof entry.timestamp === "number" ? entry.timestamp : undefined;
        if (timestamp !== undefined && (stats.lastActivity === undefined || timestamp > stats.lastActivity)) stats.lastActivity = timestamp;
        if (entry.type === "message") {
          stats.messages++;
          stats.tokens += entryCost(entry);
        }
        if (entry.type === "event" && textField(fields(entry.data), "type") === "turn.done") stats.turns++;
        return false;
      },
    );
    stats.size = checkpoint.size;
    stats.mtimeMs = checkpoint.mtimeMs;
    this.statsCache.set(file, { ...checkpoint, lines: stats.lines, stats });
    return stats;
  }

  private async usageOf(record: SessionRecord): Promise<UsageRecord[]> {
    if (!existsSync(record.file)) {
      this.usageCache.delete(record.file);
      return [];
    }
    const info = await stat(record.file);
    const cached = this.usageCache.get(record.file);
    if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.records;
    const pending = this.usagePending.get(record.file);
    if (pending !== undefined) return pending;

    const task = this.scanUsage(record).finally(() => {
      if (this.usagePending.get(record.file) === task) this.usagePending.delete(record.file);
    });
    this.usagePending.set(record.file, task);
    return task;
  }

  private async scanUsage(record: SessionRecord): Promise<UsageRecord[]> {
    const latest = this.usageCache.get(record.file);
    let collected: UsageRecord[] = latest !== undefined ? [...latest.records] : [];
    let turnsWithUsage = latest !== undefined ? new Set(latest.turnsWithUsage) : new Set<string>();
    const checkpoint = await scanLinesTracked(
      record.file,
      latest,
      () => {
        collected = [];
        turnsWithUsage = new Set<string>();
      },
      (text) => {
        if (text.length === 0) return false;
        let entry: LogEntry;
        try {
          entry = JSON.parse(text) as LogEntry;
        } catch {
          return false;
        }
        const data = fields(entry.data);
        if (entry.type === "message") {
          if (textField(data, "role") !== "assistant") return false;
          if (entry.turnId !== undefined) turnsWithUsage.add(entry.turnId);
          collected.push(
            this.usageRecord(record, entry, { provider: textField(data, "provider"), modelId: textField(data, "modelId"), usage: readUsage(data?.usage) }),
          );
        } else if (entry.type === "ishiki.chat.compact") {
          const attempts = Array.isArray(data?.attempts) ? data.attempts : [];
          for (const [index, item] of attempts.entries()) {
            const attempt = fields(item);
            const usage = readUsage(attempt?.usage);
            if (usage === undefined) continue;
            collected.push(
              this.usageRecord(
                record,
                entry,
                { provider: textField(attempt, "provider"), modelId: textField(attempt, "modelId"), usage },
                `${entry.id}-attempt-${index + 1}`,
              ),
            );
          }
        } else if (entry.type === "event") {
          if (textField(data, "type") !== "turn.done") return false;
          const usage = readUsage(data?.totalUsage);
          if (usage === undefined) return false;
          const turnId = textField(data, "turnId") ?? entry.turnId ?? "turn";
          if (turnsWithUsage.has(turnId)) return false;
          collected.push(this.usageRecord(record, entry, { usage }, `turn:${turnId}`));
        }
        return false;
      },
    );
    this.usageCache.set(record.file, { ...checkpoint, records: collected, turnsWithUsage });
    return collected;
  }

  private usageRecord(
    record: SessionRecord,
    entry: LogEntry,
    details: { provider?: string; modelId?: string; usage?: ReadUsage },
    suffix?: string,
  ): UsageRecord {
    const usage = details.usage;
    const reference = baseReference(details.modelId ?? record.meta.model ?? "unknown");
    const [provider, modelId] = reference.split(":");
    return {
      id: `${record.id}:${entry.id}${suffix === undefined ? "" : `:${suffix}`}`,
      timestamp: entry.timestamp,
      profileId: record.profileId,
      runtimeId: record.id,
      sessionId: record.id,
      provider: details.provider ?? provider ?? "unknown",
      modelId: details.modelId ?? modelId ?? "unknown",
      reference,
      input: usage?.input ?? 0,
      output: usage?.output ?? 0,
      cacheRead: usage?.cacheRead ?? 0,
      cacheWrite: usage?.cacheWrite ?? 0,
      total: usage?.total ?? 0,
    };
  }
}

function matches(entry: LogEntry, filters: SessionEntryFilters): boolean {
  if (filters.from !== undefined && entry.timestamp < filters.from) return false;
  if (filters.to !== undefined && entry.timestamp > filters.to) return false;
  if (filters.role !== undefined) {
    const role = entry.type === "message" ? textField(fields(entry.data), "role") : entry.type;
    if (role !== filters.role) return false;
  }
  if (filters.keyword !== undefined && filters.keyword.length > 0) {
    const haystack = JSON.stringify(entry.data).toLowerCase();
    if (!haystack.includes(filters.keyword.toLowerCase())) return false;
  }
  return true;
}
