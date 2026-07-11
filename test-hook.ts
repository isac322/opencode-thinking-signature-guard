import { readFileSync } from "node:fs";
import pluginModule, { type ChatMessage } from "./plugin";

const dumpDir = process.argv[2] ?? "fixtures/redacted-turn";
const messages = JSON.parse(readFileSync(`${dumpDir}/messages.json`, "utf8")) as ChatMessage[];
const output = { messages: structuredClone(messages) };

const hooks = await pluginModule.server({} as never, { mode: "redacted", shortSignatureThreshold: 256 });
const hook = hooks["experimental.chat.messages.transform"];
if (!hook) throw new Error("messages transform hook missing");

await hook({}, output as never);

const reasoningCount = (id: string) =>
  (output.messages.find((message) => message.info.id === id)?.parts ?? []).filter((part) => part.type === "reasoning").length;

const healthyAfter = reasoningCount("msg_asst_healthy");
const poisonedAfter = reasoningCount("msg_asst_poisoned");

if (output.messages.length !== messages.length) throw new Error("hook must not add or remove messages");
if (healthyAfter !== 1) throw new Error("healthy turn reasoning must survive the hook");
if (poisonedAfter !== 0) throw new Error("poisoned turn reasoning must be removed by the hook");

console.log(
  JSON.stringify(
    {
      messageCount: output.messages.length,
      healthyAfter,
      poisonedAfter,
    },
    null,
    2,
  ),
);
