import { readFileSync } from "node:fs";
import { type ChatMessage, stripStaleThinkingForTest } from "./plugin";

const dumpDir = process.argv[2] ?? "fixtures/redacted-turn";
const messages = JSON.parse(readFileSync(`${dumpDir}/messages.json`, "utf8")) as ChatMessage[];

const reasoningCount = (message: ChatMessage | undefined) => (message?.parts ?? []).filter((part) => part.type === "reasoning").length;
const findById = (id: string) => messages.find((message) => message.info.id === id);

const healthyBefore = reasoningCount(findById("msg_asst_healthy"));
const poisonedBefore = reasoningCount(findById("msg_asst_poisoned"));

const result = stripStaleThinkingForTest(messages, { mode: "redacted", shortSignatureThreshold: 256 });

const healthyAfter = reasoningCount(findById("msg_asst_healthy"));
const poisonedAfter = reasoningCount(findById("msg_asst_poisoned"));
const poisonedContentParts = (findById("msg_asst_poisoned")?.parts ?? []).filter((part) => part.type !== "reasoning").length;

if (!result.changed) throw new Error("expected the transform to strip the poisoned turn");
if (healthyBefore < 1) throw new Error("fixture invalid: healthy turn should start with a signed reasoning part");
if (poisonedBefore < 2) throw new Error("fixture invalid: poisoned turn should start with redacted + short-sig reasoning parts");
if (healthyAfter !== healthyBefore) throw new Error("healthy turn reasoning must be preserved (prompt cache)");
if (poisonedAfter !== 0) throw new Error("poisoned turn reasoning must be fully stripped");
if (poisonedContentParts < 1) throw new Error("poisoned turn must keep its text/tool content");
if (result.strippedTurns !== 1) throw new Error(`expected exactly one poisoned turn, got ${result.strippedTurns}`);

console.log(
  JSON.stringify(
    {
      changed: result.changed,
      mode: result.mode,
      strippedParts: result.strippedParts,
      strippedTurns: result.strippedTurns,
      healthyBefore,
      healthyAfter,
      poisonedBefore,
      poisonedAfter,
      poisonedContentParts,
    },
    null,
    2,
  ),
);
