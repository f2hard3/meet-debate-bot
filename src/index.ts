import { LocalDebateBridge } from "./bridge/localBridge.js";
import { config } from "./config.js";
import { buildDebatePanelPrompt } from "./prompts/debatePanel.js";
import { GeminiLiveClient } from "./voice/geminiLive.js";

function parseTopicFromArgs(argv: string[]): string | undefined {
  const topicFlagIndex = argv.indexOf("--topic");
  if (topicFlagIndex !== -1) {
    const value = argv[topicFlagIndex + 1]?.trim();
    if (value) {
      return value;
    }
  }

  const inlineFlag = argv.find((arg) => arg.startsWith("--topic="));
  if (inlineFlag) {
    const value = inlineFlag.slice("--topic=".length).trim();
    if (value) {
      return value;
    }
  }

  return config.DEBATE_TOPIC;
}

async function main(): Promise<void> {
  const topic = parseTopicFromArgs(process.argv.slice(2));
  const systemInstruction = buildDebatePanelPrompt(
    topic ? { botName: config.BOT_NAME, topic } : { botName: config.BOT_NAME },
  );

  console.log("=== meet-debate-bot (Local Free Mode) ===");
  console.log(`Bot Name      : ${config.BOT_NAME}`);
  console.log(`Gemini Model  : ${config.GEMINI_MODEL}`);
  console.log(`Voice         : ${config.GEMINI_VOICE_NAME}`);
  console.log(`Input Device  : ${config.INPUT_DEVICE} (set Bot Chrome Speaker -> this)`);
  console.log(`Output Device : ${config.OUTPUT_DEVICE} (set Bot Chrome Mic -> this)`);
  console.log(`Half-Duplex   : ${config.HALF_DUPLEX ? "ON (echo protection)" : "OFF (full-duplex)"}`);
  console.log(`Topic         : ${topic ?? "(auto-follow conversation)"}`);
  console.log("=========================================\n");

  const bridge = new LocalDebateBridge({
    inputDevice: config.INPUT_DEVICE,
    outputDevice: config.OUTPUT_DEVICE,
    halfDuplex: config.HALF_DUPLEX,
    createVoiceClient: (callbacks) =>
      new GeminiLiveClient({
        apiKey: config.GEMINI_API_KEY,
        model: config.GEMINI_MODEL,
        voiceName: config.GEMINI_VOICE_NAME,
        systemInstruction,
        callbacks,
      }),
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`\n[main] Received ${signal}, stopping...`);
    bridge.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await bridge.start();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error("[main] Fatal error:", message);
  process.exit(1);
});
