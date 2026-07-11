import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode-ai/plugin";

const PLUGIN_ID = "thinking-signature-guard";

// Anthropic rejects a replayed request with
//   400 messages.N.content.M: Invalid `signature` in `thinking` block
// once the history contains an assistant turn whose thinking signature no
// longer validates. This happens for turns where Anthropic engaged safety
// redaction: they carry `redacted_thinking` blocks plus short "lightweight"
// signatures (~236 chars, metadata-only) that are NOT replayable. One such
// turn permanently poisons every later request in the session.
//
// This plugin runs right before OpenCode serializes messages for the model
// and removes the reasoning parts from poisoned assistant turns, leaving the
// turn's text + tool calls intact. Anthropic accepts a completed tool-use
// turn that has no thinking block, so the request succeeds again. Healthy
// turns (normal long signatures, no redaction) are left untouched so their
// prompt cache and reasoning continuity are preserved.

type Mode = "redacted" | "all-stale" | "off";

export type GuardOptions = {
  mode?: Mode;
  shortSignatureThreshold?: number;
  dryRun?: boolean;
  verbose?: boolean;
  log?: boolean;
};

type AnthropicReasoningMeta = {
  signature?: string;
  redactedData?: string;
  [key: string]: unknown;
};

type PartMetadata = {
  anthropic?: AnthropicReasoningMeta;
  [key: string]: unknown;
};

export type Part = {
  type?: string;
  text?: string;
  metadata?: PartMetadata;
  [key: string]: unknown;
};

type MessageInfo = {
  id?: string;
  role?: "user" | "assistant" | string;
  [key: string]: unknown;
};

export type ChatMessage = { info: MessageInfo; parts: Part[] };

type ResolvedOptions = {
  mode: Mode;
  shortSignatureThreshold: number;
  dryRun: boolean;
  verbose: boolean;
  log: boolean;
};

export type StripResult = {
  changed: boolean;
  strippedParts: number;
  strippedTurns: number;
  mode: Mode;
};

const DEFAULTS: ResolvedOptions = {
  mode: "redacted",
  shortSignatureThreshold: 256,
  dryRun: false,
  verbose: false,
  log: false,
};

const LOG_DIR = join(homedir(), ".local", "share", "opencode");
const LOG_FILE = join(LOG_DIR, `${PLUGIN_ID}.log`);

function envMode(): Mode | undefined {
  const value = process.env.THINKING_SIGNATURE_GUARD_MODE;
  return value === "redacted" || value === "all-stale" || value === "off" ? value : undefined;
}

function resolveOptions(pluginOptions?: unknown): ResolvedOptions {
  const opts = (pluginOptions && typeof pluginOptions === "object" ? pluginOptions : {}) as GuardOptions;
  const envThreshold = Number(process.env.THINKING_SIGNATURE_GUARD_SHORT_SIG);
  return {
    mode: opts.mode ?? envMode() ?? DEFAULTS.mode,
    shortSignatureThreshold:
      typeof opts.shortSignatureThreshold === "number"
        ? opts.shortSignatureThreshold
        : Number.isFinite(envThreshold) && envThreshold > 0
          ? envThreshold
          : DEFAULTS.shortSignatureThreshold,
    dryRun: opts.dryRun ?? process.env.THINKING_SIGNATURE_GUARD_DRYRUN === "1",
    verbose: opts.verbose ?? process.env.THINKING_SIGNATURE_GUARD_VERBOSE === "1",
    log: opts.log ?? process.env.THINKING_SIGNATURE_GUARD_LOG === "1",
  };
}

function isReasoningPart(part: Part): boolean {
  return part?.type === "reasoning";
}

function isRedactedReasoning(part: Part): boolean {
  const redacted = part.metadata?.anthropic?.redactedData;
  return typeof redacted === "string" && redacted.length > 0;
}

function hasShortSignature(part: Part, threshold: number): boolean {
  const signature = part.metadata?.anthropic?.signature;
  return typeof signature === "string" && signature.length < threshold;
}

function isPoisonedReasoning(part: Part, threshold: number): boolean {
  if (!isReasoningPart(part)) return false;
  return isRedactedReasoning(part) || hasShortSignature(part, threshold);
}

function turnHasPoison(message: ChatMessage, threshold: number): boolean {
  return message.info?.role === "assistant" && message.parts.some((part) => isPoisonedReasoning(part, threshold));
}

function lastRealUserIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.info?.role === "user") return i;
  }
  return -1;
}

// OpenCode keeps its own reference to each message's parts array after the
// hook returns, so parts must be removed by in-place splice; `message.parts =
// filtered` would not reach the outbound request. A single-space text part is
// kept if a turn would otherwise be emptied, since Anthropic rejects an empty
// assistant message.
function stripReasoningFromMessage(message: ChatMessage): number {
  const parts = message.parts;
  if (!Array.isArray(parts)) return 0;
  let removed = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part && isReasoningPart(part)) {
      parts.splice(i, 1);
      removed += 1;
    }
  }
  if (removed > 0 && parts.length === 0) {
    parts.push({ type: "text", text: " " });
  }
  return removed;
}

function stripStaleThinking(messages: ChatMessage[], options: ResolvedOptions): StripResult {
  const result: StripResult = { changed: false, strippedParts: 0, strippedTurns: 0, mode: options.mode };
  if (options.mode === "off" || !Array.isArray(messages)) return result;

  const threshold = options.shortSignatureThreshold;
  const lastUser = lastRealUserIndex(messages);

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message) continue;
    if (message.info?.role !== "assistant") continue;

    const poisoned = turnHasPoison(message, threshold);
    // "all-stale": drop reasoning from every completed turn before the active
    // user boundary. "redacted": only touch poisoned turns.
    const isCompleted = lastUser < 0 || i < lastUser;
    const shouldStrip = options.mode === "all-stale" ? isCompleted || poisoned : poisoned;
    if (!shouldStrip) continue;

    const removed = stripReasoningFromMessage(message);
    if (removed > 0) {
      result.strippedParts += removed;
      result.strippedTurns += 1;
      result.changed = true;
    }
  }
  return result;
}

function writeLog(result: StripResult, total: number): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(
      LOG_FILE,
      `${JSON.stringify({ ts: new Date().toISOString(), event: "strip", ...result, totalMessages: total })}\n`,
      "utf8",
    );
  } catch {
    // logging is best-effort; never let it break a request
  }
}

// Exposed for unit tests: run the pure transform with resolved options.
export function stripStaleThinkingForTest(messages: ChatMessage[], pluginOptions?: GuardOptions): StripResult {
  return stripStaleThinking(messages, resolveOptions(pluginOptions));
}

const pluginRuntime = async (_input: unknown, pluginOptions?: unknown) => {
  const options = resolveOptions(pluginOptions);
  return {
    "experimental.chat.messages.transform": async (_hookInput: unknown, output: { messages: unknown }) => {
      try {
        if (options.mode === "off") return;
        const messages = output.messages as ChatMessage[];
        if (!Array.isArray(messages) || messages.length === 0) return;

        // Dry-run computes on a throwaway clone so nothing is mutated; the real
        // path mutates `messages` in place (see stripReasoningFromMessage).
        const target = options.dryRun ? (structuredClone(messages) as ChatMessage[]) : messages;
        const result = stripStaleThinking(target, options);
        if (!result.changed) return;

        if (options.log) writeLog(result, messages.length);
        if (options.verbose) {
          console.warn(
            `[${PLUGIN_ID}] ${options.dryRun ? "would strip" : "stripped"} ${result.strippedParts} reasoning part(s) ` +
              `across ${result.strippedTurns} poisoned turn(s) (mode=${result.mode})`,
          );
        }
      } catch (err) {
        // Fail open: a broken guard must never block a request.
        if (options.verbose) console.warn(`[${PLUGIN_ID}] error, passing through unmodified:`, (err as Error)?.message);
      }
    },
  };
};

// Type-only assertion that the runtime matches the OpenCode Plugin contract.
const pluginTypecheck: Plugin = pluginRuntime;
void pluginTypecheck;

export const server = pluginRuntime;
export default { id: PLUGIN_ID, server: pluginRuntime };
