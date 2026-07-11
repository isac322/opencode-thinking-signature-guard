import { readFileSync } from "node:fs";
import pluginModule, { type ChatMessage } from "./plugin";

const dumpDir = process.argv[2] ?? "fixtures/redacted-turn";
const messages = JSON.parse(readFileSync(`${dumpDir}/messages.json`, "utf8")) as ChatMessage[];

// OpenCode triggers this hook with an inline { messages } object and then keeps
// using its OWN reference to the same array. A correct plugin must mutate that
// array in place; a plugin that reassigns output.messages is silently ignored.
// So every assertion below runs against `messages`, never output.messages.
const originalArray = messages;
const poisonedBefore = messages.find((message) => message.info.id === "msg_asst_poisoned");
if (!poisonedBefore) throw new Error("fixture missing poisoned turn");

const hooks = await pluginModule.server({} as never, { mode: "redacted", shortSignatureThreshold: 256 });
const hook = hooks["experimental.chat.messages.transform"];
if (!hook) throw new Error("messages transform hook missing");

await hook({}, { messages } as never);

if (messages !== originalArray) throw new Error("array reference must be preserved");
if (messages.find((message) => message.info.id === "msg_asst_poisoned") !== poisonedBefore)
  throw new Error("poisoned message object was replaced instead of mutated in place");

const reasoningCount = (id: string) =>
  (messages.find((message) => message.info.id === id)?.parts ?? []).filter((part) => part.type === "reasoning").length;

const healthyAfter = reasoningCount("msg_asst_healthy");
const poisonedAfter = reasoningCount("msg_asst_poisoned");

if (messages.length !== originalArray.length) throw new Error("hook must not add or remove messages");
if (healthyAfter !== 1) throw new Error("healthy turn reasoning must survive the hook");
if (poisonedAfter !== 0) throw new Error("poisoned turn reasoning must be removed in place");

console.log(JSON.stringify({ messageCount: messages.length, healthyAfter, poisonedAfter, inPlace: true }, null, 2));
