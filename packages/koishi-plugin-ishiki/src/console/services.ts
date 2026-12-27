import { DataService, type Console } from "@koishijs/console";
import type { Context } from "koishi";

import type Ishiki from "../index.js";
import type { ModelsDocument, UsageSnapshot } from "../manage/types.js";
import { requireJevTrace, type JevSnapshot, type JevTrace } from "../wakeup/jev.engine.js";
import type { ProfilesSnapshot, RuntimesSnapshot, SessionsSnapshot } from "./types.js";

const SHARED_SNAPSHOT_TTL_MS = 1000;

abstract class IshikiService<T> extends DataService<T> {
  constructor(
    ctx: Context,
    key: keyof Console.Services,
    protected readonly host: Ishiki,
  ) {
    super(ctx, key, { authority: 1 });
  }
}

/**
 * 控制台广播时会按已连接客户端数量并发调用 `get()`；
 * 对客户端无关的重快照服务合并进行中的读取并在短窗口内复用，避免 N 倍重复扫描。
 */
abstract class SharedIshikiService<T> extends IshikiService<T> {
  private pending: Promise<T> | undefined;
  private cachedValue: T | undefined;
  private cachedAt = 0;
  private generation = 0;

  protected abstract load(): Promise<T>;

  override async refresh(forced = true): Promise<void> {
    this.generation += 1;
    this.cachedAt = 0;
    this.pending = undefined;
    await super.refresh(forced);
  }

  override async get(): Promise<T> {
    if (this.pending !== undefined) return this.pending;
    if (this.cachedValue !== undefined && Date.now() - this.cachedAt < SHARED_SNAPSHOT_TTL_MS) {
      return this.cachedValue;
    }
    const generation = this.generation;
    const task = this.load()
      .then((value) => {
        if (this.generation === generation) {
          this.cachedValue = value;
          this.cachedAt = Date.now();
        }
        return value;
      })
      .finally(() => {
        if (this.pending === task) this.pending = undefined;
      });
    this.pending = task;
    return task;
  }
}

export class ModelsProvider extends IshikiService<ModelsDocument> {
  constructor(ctx: Context, host: Ishiki) {
    super(ctx, "ishikiModels", host);
  }

  override async get(): Promise<ModelsDocument> {
    return this.host.management.models.read();
  }
}

export class ProfilesProvider extends IshikiService<ProfilesSnapshot> {
  constructor(ctx: Context, host: Ishiki) {
    super(ctx, "ishikiProfiles", host);
  }

  override async get(): Promise<ProfilesSnapshot> {
    const management = this.host.management;
    return {
      profiles: await management.profiles.list(),
      engines: management.engines(),
      extensions: management.extensions(),
    };
  }
}

export class RuntimesProvider extends IshikiService<RuntimesSnapshot> {
  constructor(ctx: Context, host: Ishiki) {
    super(ctx, "ishikiRuntimes", host);
  }

  override async get(): Promise<RuntimesSnapshot> {
    return { runtimes: this.host.management.runtimes.list() };
  }
}

export class SessionsProvider extends SharedIshikiService<SessionsSnapshot> {
  constructor(ctx: Context, host: Ishiki) {
    super(ctx, "ishikiSessions", host);
  }

  protected override async load(): Promise<SessionsSnapshot> {
    return { sessions: await this.host.management.sessions.list() };
  }
}

export class UsageProvider extends SharedIshikiService<UsageSnapshot> {
  constructor(ctx: Context, host: Ishiki) {
    super(ctx, "ishikiUsage", host);
  }

  protected override async load(): Promise<UsageSnapshot> {
    const usage = this.host.management.usage;
    await usage.sync();
    return usage.snapshot();
  }
}

export class JevProvider extends IshikiService<JevSnapshot> {
  private readonly trace: JevTrace;

  constructor(ctx: Context, host: Ishiki) {
    super(ctx, "ishikiJev", host);
    this.trace = requireJevTrace(ctx);
  }

  override async get(): Promise<JevSnapshot> {
    return this.trace.snapshot();
  }
}
