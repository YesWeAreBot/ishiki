import type { LanguageModelV4Message, LanguageModelV4Prompt } from "@yesimagent/core";

import { MEMORY_HEAD } from "../../context/render.js";
import { DEFAULT_FAST_RULE_MAX_CHARS, DEFAULT_IMAGE_POLICY, DEFAULT_MAX_IMAGES, DEFAULT_STICKER_MAX_BYTES, type TierRouterImagePolicy } from "./config.js";

export interface PromptImage {
  mediaType: string;
  bytes: Uint8Array;
  messageId?: string;
}

export type PromptRoutingAnalysis =
  | { kind: "continuation" }
  | { kind: "fallback-advanced"; reason: "empty-prompt" | "no-non-system-messages" | "no-pending-user-input" | "system-wakeup" | "image-direct" }
  | {
      kind: "evaluate";
      recentText: string;
      pendingText: string;
      focusLines: string[];
      images: PromptImage[];
    };

export interface AnalyzePromptOptions {
  maxImages?: number;
  imagePolicy?: TierRouterImagePolicy;
  stickerMaxBytes?: number;
  botNames?: readonly string[];
}

export interface FastRuleOptions {
  maxChars?: number;
  botNames?: readonly string[];
}

const FAST_CHEAP_RE =
  /^(?:摸+|摸摸头|蹭+|贴+|抱+|亲+|戳+|戳一戳|早|早安|早上好|早呀|早哦|午安|中午好|下午好|晚上好|晚安|晚安安|晚安呀|好梦|在吗|在不在|喵+|呜+|草+|哈+|嘿嘿|哼哼|\?+|？+|!+|！+|~+|～+)$/iu;

const CHAT_LINE_PREFIX_RE = /^\[\d{2}-\d{2}\s+\d{2}:\d{2}\]\s+.+?\s+#([^\s:]+):\s*/u;
const MEMORY_HEADER_PREFIX = MEMORY_HEAD.slice(0, 14);
const PLATFORM_ATTACHMENT_PREFIX = "Attachment material from platform ";
const TOOL_ATTACHMENT_PREFIX = "Attachment material from tool ";
const TASK_ATTACHMENT_PREFIX = "Attachment material from task ";
const MAX_FOCUS_LINES = 6;

function isPacingReminderText(text: string): boolean {
  return text.startsWith("Step budget: ") || text.startsWith("Your previous step ended with plain assistant text,");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toBytes(data: unknown): Uint8Array | undefined {
  if (!data) return undefined;
  if (data instanceof Uint8Array) return data;
  if (typeof data === "object" && "type" in data && data.type === "data" && "data" in data) {
    return toBytes(data.data);
  }
  if (typeof data === "string") {
    const comma = data.indexOf(",");
    const raw = data.startsWith("data:") && comma >= 0 ? data.slice(comma + 1) : data;
    try {
      return Buffer.from(raw, "base64");
    } catch {
      return undefined;
    }
  }
  return undefined;
}

interface ExtractedUserMessage {
  text: string;
  files: PromptImage[];
  isToolAttachment: boolean;
  isTaskAttachment: boolean;
}

function extractUserTextAndFiles(message: Extract<LanguageModelV4Message, { role: "user" }>): ExtractedUserMessage {
  const texts: string[] = [];
  const files: PromptImage[] = [];
  let isPlatformAttachment = false;
  let attachmentMessageId: string | undefined;
  let isToolAttachment = false;
  let isTaskAttachment = false;

  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text.startsWith(PLATFORM_ATTACHMENT_PREFIX)) {
        isPlatformAttachment = true;
        const match = part.text.match(/,\s*message\s+([^\s.]+)\./);
        if (match?.[1]) attachmentMessageId = match[1];
      } else if (part.text.startsWith(TOOL_ATTACHMENT_PREFIX)) {
        isToolAttachment = true;
      } else if (part.text.startsWith(TASK_ATTACHMENT_PREFIX)) {
        isTaskAttachment = true;
      } else {
        texts.push(part.text);
      }
    } else if (part.type === "file" && part.mediaType.startsWith("image/")) {
      const bytes = toBytes(part.data);
      if (bytes !== undefined && bytes.byteLength > 0) {
        files.push({
          mediaType: part.mediaType,
          bytes,
          ...(attachmentMessageId === undefined ? {} : { messageId: attachmentMessageId }),
        });
      }
    }
  }

  return {
    text: isPlatformAttachment || isToolAttachment || isTaskAttachment ? "" : texts.join("\n"),
    files:
      isToolAttachment || isTaskAttachment ? [] : files.map((file) => (attachmentMessageId === undefined ? file : { ...file, messageId: attachmentMessageId })),
    isToolAttachment,
    isTaskAttachment,
  };
}

function extractAssistantSpokenLines(message: Extract<LanguageModelV4Message, { role: "assistant" }>): string[] {
  const lines: string[] = [];
  for (const part of message.content) {
    if (part.type !== "tool-call") continue;
    if (part.toolName === "send_message") {
      try {
        const parsed: unknown = typeof part.input === "string" ? JSON.parse(part.input) : part.input;
        if (parsed !== null && typeof parsed === "object" && "messages" in parsed && Array.isArray(parsed.messages)) {
          const joined = parsed.messages
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .join(" ")
            .trim();
          if (joined.length > 0) lines.push(`assistant: ${joined.slice(0, 240)}`);
        }
      } catch {
        // Ignore malformed tool input.
      }
    } else if (part.toolName === "codemode" || part.toolName === "execute_code") {
      const code = typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? "");
      const match = code.match(/send_message\s*\(\s*\{\s*messages\s*:\s*\[\s*(["'`])([\s\S]*?)\1/);
      if (match?.[2]) lines.push(`assistant: ${match[2].slice(0, 240)}`);
    }
  }
  return lines;
}

/**
 * 仅对发往决策模型的文本副本折叠冗余 XML / 富媒体标签，不修改主模型原始 prompt。
 */
export function compactDecisionLine(line: string, botSelfIds: readonly string[] = []): string {
  const selfSet = new Set(botSelfIds);
  let text = String(line ?? "");

  text = text.replace(/<json\b[^>]*>[\s\S]*?<\/json>|<json\b[^>]*\/?>/giu, (match) => {
    const titleMatch = match.match(/(?:prompt|title)(?:&quot;|")\s*:\s*(?:&quot;|")([^"&]{1,40})/iu);
    return titleMatch?.[1] ? `[卡片:${titleMatch[1]}]` : "[卡片]";
  });
  text = text.replace(/<xml\b[\s\S]*?(?:<\/xml>|\/>)/giu, "[卡片]");
  text = text.replace(/<img\b[^>]*\/?>/giu, (match) => {
    const summaryMatch = match.match(/\bsummary="([^"]{1,24})"/iu);
    const summary = summaryMatch?.[1]?.trim() ?? "";
    return summary.length > 0 ? summary : "[图片]";
  });
  text = text.replace(/<(?:video|audio|file)\b[^>]*\/?>/giu, "[媒体]");
  text = text.replace(/<quote\b[^>]*\/?>/giu, "[引用]");
  text = text.replace(/<at\b[^>]*\/?>/giu, (match) => {
    const idMatch = match.match(/\bid="([^"]+)"/iu);
    if (idMatch?.[1] && selfSet.has(idMatch[1])) return "@bot";
    return "@提及";
  });
  text = text.replace(/[ \t]+/g, " ").trim();

  if (text.length > 300) {
    text = `${text.slice(0, 300)}…`;
  }
  return text;
}

/**
 * 仅当本轮待回复消息精确携带单张小体积表情贴纸（`sub-type="1|7|8|11"` 或 `[...]` 摘要）时返回 true。
 */
export function isStickerOnlyFocus(focusLines: readonly string[], images: readonly PromptImage[], stickerMaxBytes = DEFAULT_STICKER_MAX_BYTES): boolean {
  if (images.length !== 1) return false;
  const first = images[0];
  if (!first || first.bytes.byteLength > stickerMaxBytes) return false;
  const imgTags = focusLines.join("\n").match(/<img\b[^>]*>/giu);
  if (!imgTags || imgTags.length === 0) return false;
  return imgTags.every((tag) => /\bsub-type="(?:1|7|8|11)"/iu.test(tag) || /\bsummary="\[[^"\]]+\]"/iu.test(tag));
}

function stripChatPrefixAndMentions(line: string, botNames: readonly string[]): string {
  let body = line.replace(CHAT_LINE_PREFIX_RE, "");
  body = body.replace(/<at\b[^>]*\/?>|<\/at>/giu, " ");
  for (const name of botNames) {
    const trimmed = name.trim();
    if (trimmed.length === 0) continue;
    body = body.replace(new RegExp(`@${escapeRegExp(trimmed)}`, "giu"), " ");
  }
  const stripped = body.replace(/^[\s,，。.~～!！?？、]+|[\s,，。.~～!！?？、]+$/gu, "").trim();
  return stripped.length > 0 ? stripped : body.trim();
}

/**
 * 判断无图、无引用、无链接的单行超短日常寒暄，命中时可在本地 0ms 直走便宜模型。
 */
export function matchesFastCheapRule(focusLines: readonly string[], images: readonly PromptImage[], options: FastRuleOptions = {}): boolean {
  if (images.length > 0 || focusLines.length !== 1) return false;
  const line = focusLines[0] ?? "";
  if (line.includes("<quote") || line.includes("引用") || line.includes("http://") || line.includes("https://")) {
    return false;
  }
  const maxChars = options.maxChars ?? DEFAULT_FAST_RULE_MAX_CHARS;
  const botNames = options.botNames ?? [];
  const core = stripChatPrefixAndMentions(line, botNames);
  if (core.length === 0 || core.length > maxChars) return false;
  return FAST_CHEAP_RE.test(core);
}

/**
 * 检查 `LanguageModelV4Prompt`：
 * - 若处于同一轮的工具回调后续步，返回 `continuation`（锁定首步模型）；
 * - 若为新轮首步，拆分最近群聊上下文与最新待回复消息，按 `#messageId` 精确关联本轮图片，
 *   并按 `imagePolicy` 决定直接路由高级模型或进入决策模型判定。
 */
export function analyzePromptForRouting(prompt: LanguageModelV4Prompt, options: AnalyzePromptOptions = {}): PromptRoutingAnalysis {
  if (prompt.length === 0) {
    return { kind: "fallback-advanced", reason: "empty-prompt" };
  }

  let end = prompt.length - 1;
  while (end >= 0) {
    const message = prompt[end]!;
    if (message.role === "system") {
      end -= 1;
      continue;
    }
    if (message.role === "user" && message.content.length === 1 && message.content[0]?.type === "text" && isPacingReminderText(message.content[0].text)) {
      end -= 1;
      continue;
    }
    break;
  }

  if (end < 0) return { kind: "fallback-advanced", reason: "no-non-system-messages" };

  const tail = prompt[end]!;
  if (tail.role === "tool" || tail.role === "assistant") {
    return { kind: "continuation" };
  }
  if (tail.role === "user") {
    const tailInfo = extractUserTextAndFiles(tail);
    if (tailInfo.isToolAttachment || tailInfo.isTaskAttachment) {
      return { kind: "continuation" };
    }
  }

  let lastBotIdx = -1;
  for (let index = end; index >= 0; index -= 1) {
    const role = prompt[index]!.role;
    if (role === "assistant" || role === "tool") {
      lastBotIdx = index;
      break;
    }
  }

  const pendingLines: string[] = [];
  const pendingImages: PromptImage[] = [];
  for (let index = lastBotIdx + 1; index <= end; index += 1) {
    const message = prompt[index]!;
    if (message.role !== "user") continue;
    const info = extractUserTextAndFiles(message);
    if (info.files.length > 0) pendingImages.push(...info.files);
    const rawText = info.text.trim();
    if (rawText.length === 0 || isPacingReminderText(rawText) || rawText.startsWith(MEMORY_HEADER_PREFIX)) continue;
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("[channel target=")) continue;
      pendingLines.push(trimmed);
    }
  }

  if (pendingLines.length === 0 && pendingImages.length === 0) {
    return { kind: "fallback-advanced", reason: "no-pending-user-input" };
  }

  if (pendingImages.length === 0 && pendingLines.length === 1 && (pendingLines[0] === "Continue." || pendingLines[0]!.includes("后台任务 "))) {
    return { kind: "fallback-advanced", reason: "system-wakeup" };
  }

  const historyLines: string[] = [];
  for (let index = lastBotIdx; index >= 0 && historyLines.length < 12; index -= 1) {
    const message = prompt[index]!;
    if (message.role === "assistant") {
      const spoken = extractAssistantSpokenLines(message);
      for (let sub = spoken.length - 1; sub >= 0 && historyLines.length < 12; sub -= 1) {
        historyLines.push(spoken[sub]!);
      }
    } else if (message.role === "user") {
      const info = extractUserTextAndFiles(message);
      const rawText = info.text.trim();
      if (rawText.length === 0 || isPacingReminderText(rawText) || rawText.startsWith(MEMORY_HEADER_PREFIX)) continue;
      const lines = rawText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("[channel target="));
      for (let sub = lines.length - 1; sub >= 0 && historyLines.length < 12; sub -= 1) {
        historyLines.push(lines[sub]!);
      }
    }
  }
  historyLines.reverse();

  let focusLines = pendingLines;
  if (pendingLines.length > MAX_FOCUS_LINES) {
    const overflow = pendingLines.slice(0, -MAX_FOCUS_LINES);
    const tailLines = pendingLines.slice(-MAX_FOCUS_LINES);
    const addressedOverflow = overflow.filter((line) => /<(?:at|quote|img)\b/iu.test(line));
    historyLines.push(...overflow);
    focusLines = addressedOverflow.length > 0 ? [...addressedOverflow.slice(-2), ...tailLines] : tailLines;
  }

  const focusIds = new Set<string>();
  for (const line of focusLines) {
    const idMatch = line.match(CHAT_LINE_PREFIX_RE);
    if (idMatch?.[1]) focusIds.add(idMatch[1]);
  }

  const relevantImages = focusIds.size > 0 ? pendingImages.filter((image) => image.messageId === undefined || focusIds.has(image.messageId)) : pendingImages;
  const focusHasImgTag = focusLines.some((line) => /<img\b/iu.test(line));
  const hasFocusImage = relevantImages.length > 0 || focusHasImgTag;

  const imagePolicy = options.imagePolicy ?? DEFAULT_IMAGE_POLICY;
  const stickerMaxBytes = options.stickerMaxBytes ?? DEFAULT_STICKER_MAX_BYTES;
  const maxImages = Math.max(0, options.maxImages ?? DEFAULT_MAX_IMAGES);

  if (hasFocusImage) {
    if (imagePolicy === "always-advanced") {
      return { kind: "fallback-advanced", reason: "image-direct" };
    }
    if (imagePolicy === "prefer-advanced" && !isStickerOnlyFocus(focusLines, relevantImages, stickerMaxBytes)) {
      return { kind: "fallback-advanced", reason: "image-direct" };
    }
  }

  const recentText = historyLines
    .slice(-10)
    .map((line) => compactDecisionLine(line))
    .join("\n")
    .slice(-1400);
  const pendingText = focusLines
    .map((line) => compactDecisionLine(line))
    .join("\n")
    .slice(-1000);
  const images = relevantImages.slice(-maxImages);

  return {
    kind: "evaluate",
    recentText,
    pendingText,
    focusLines,
    images,
  };
}
