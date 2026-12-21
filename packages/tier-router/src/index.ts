import type { Context } from "koishi";

import type { TierRouterPluginConfig } from "./config.js";
import { TierRouterToolcallEngine } from "./engine.js";

export const name = "ishiki-tier-router";
export const inject = ["ishiki"];
export { TierRouterConfigSchema as Config } from "./config.js";

export * from "./config.js";
export * from "./decision.js";
export * from "./engine.js";
export * from "./model.js";
export * from "./prompt.js";

/** Registers the `tier-router` ToolcallEngine provider for Ishiki profiles. */
export default function apply(ctx: Context, config: TierRouterPluginConfig): void {
  ctx.plugin(TierRouterToolcallEngine, config);
}
