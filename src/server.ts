import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { LocalDebateBridge, type BridgeStatus } from "./bridge/localBridge.js";
import { config } from "./config.js";
import { MeetGuestBrowser } from "./meet/guestBrowser.js";
import { buildDebatePanelPrompt } from "./prompts/debatePanel.js";
import { GeminiLiveClient } from "./voice/geminiLive.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_INDEX_PATH = path.resolve(__dirname, "../public/index.html");

const startBodySchema = z.object({
  meetingUrl: z
    .string()
    .trim()
    .url("올바른 Google Meet URL을 입력해 주세요.")
    .refine(
      (url) => url.startsWith("https://meet.google.com/"),
      "https://meet.google.com/ 로 시작하는 URL이어야 합니다.",
    ),
  botName: z.string().trim().min(1).max(40).default(config.BOT_NAME),
  topic: z.string().trim().max(400).optional(),
  materials: z.string().trim().max(15_000).optional(),
  voiceName: z
    .enum(["Puck", "Charon", "Kore", "Fenrir", "Aoede"])
    .default(
      (["Puck", "Charon", "Kore", "Fenrir", "Aoede"].includes(config.GEMINI_VOICE_NAME)
        ? config.GEMINI_VOICE_NAME
        : "Puck") as "Puck" | "Charon" | "Kore" | "Fenrir" | "Aoede",
    ),
  model: z.string().trim().min(1).max(100).default(config.GEMINI_MODEL),
  halfDuplex: z.boolean().default(config.HALF_DUPLEX),
});

interface LogEntry {
  time: string;
  level: "info" | "warn" | "error";
  message: string;
}

type UiStatus = BridgeStatus | "joining_meet";

let currentStatus: UiStatus = "idle";
let activeBridge: LocalDebateBridge | null = null;
let activeBrowser: MeetGuestBrowser | null = null;
let activeSessionInfo: {
  meetingUrl: string;
  botName: string;
  topic: string | undefined;
  voiceName: string;
  model: string;
  halfDuplex: boolean;
  startedAt: string;
} | null = null;

const logHistory: LogEntry[] = [];
const sseClients = new Set<ServerResponse>();

function nowTime(): string {
  return new Date().toISOString().slice(11, 23);
}

function broadcastEvent(event: string, data: unknown): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    if (!res.writableEnded) {
      res.write(payload);
    }
  }
}

function setStatus(status: UiStatus): void {
  currentStatus = status;
  broadcastEvent("status", { status, session: activeSessionInfo });
}

function pushLog(level: "info" | "warn" | "error", message: string): void {
  const entry: LogEntry = { time: nowTime(), level, message };
  logHistory.push(entry);
  if (logHistory.length > 200) {
    logHistory.shift();
  }
  broadcastEvent("log", entry);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = 128 * 1024;

    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        reject(new Error("요청 본문이 너무 큽니다."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        reject(new Error("요청 본문이 비어 있습니다."));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("잘못된 JSON 형식입니다."));
      }
    });

    req.on("error", reject);
  });
}

async function stopActiveSession(): Promise<void> {
  if (activeBridge) {
    const bridge = activeBridge;
    activeBridge = null;
    bridge.stop();
  }
  if (activeBrowser) {
    const browser = activeBrowser;
    activeBrowser = null;
    await browser.close();
  }
  activeSessionInfo = null;
  setStatus("idle");
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", `http://localhost:${config.PORT}`);

  if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    try {
      const html = await readFile(PUBLIC_INDEX_PATH, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } catch {
      sendJson(res, 500, { error: "Failed to load public/index.html" });
    }
    return;
  }

  if (method === "GET" && url.pathname === "/api/status") {
    sendJson(res, 200, {
      status: currentStatus,
      session: activeSessionInfo,
      defaults: {
        botName: config.BOT_NAME,
        topic: config.DEBATE_TOPIC ?? "",
        voiceName: config.GEMINI_VOICE_NAME,
        halfDuplex: config.HALF_DUPLEX,
        inputDevice: config.INPUT_DEVICE,
        outputDevice: config.OUTPUT_DEVICE,
        model: config.GEMINI_MODEL,
      },
      logs: logHistory.slice(-80),
    });
    return;
  }

  if (method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`event: status\ndata: ${JSON.stringify({ status: currentStatus, session: activeSessionInfo })}\n\n`);
    sseClients.add(res);
    req.on("close", () => {
      sseClients.delete(res);
    });
    return;
  }

  if (method === "POST" && url.pathname === "/api/start") {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : "Invalid body" });
      return;
    }

    const parsed = startBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      sendJson(res, 400, {
        error: parsed.error.issues.map((i) => i.message).join(", "),
      });
      return;
    }

    await stopActiveSession();

    const { meetingUrl, botName, topic, materials, voiceName, model, halfDuplex } = parsed.data;
    activeSessionInfo = {
      meetingUrl,
      botName,
      topic: topic && topic.length > 0 ? topic : undefined,
      voiceName,
      model,
      halfDuplex,
      startedAt: new Date().toISOString(),
    };

    const promptOptions: { botName: string; topic?: string; materials?: string } = { botName };
    if (activeSessionInfo.topic) {
      promptOptions.topic = activeSessionInfo.topic;
    }
    if (materials && materials.length > 0) {
      promptOptions.materials = materials;
    }
    const systemInstruction = buildDebatePanelPrompt(promptOptions);

    setStatus("connecting");
    pushLog("info", `[ui] Starting "${botName}" (${model}) for ${meetingUrl}`);

    const bridge = new LocalDebateBridge({
      inputDevice: config.INPUT_DEVICE,
      outputDevice: config.OUTPUT_DEVICE,
      halfDuplex,
      createVoiceClient: (callbacks) =>
        new GeminiLiveClient({
          apiKey: config.GEMINI_API_KEY,
          model,
          voiceName,
          systemInstruction,
          callbacks,
        }),
      onStatus: (status) => {
        if (activeBridge === bridge) {
          setStatus(status);
        }
      },
      onLog: (level, message) => pushLog(level, message),
    });
    activeBridge = bridge;

    const browser = new MeetGuestBrowser({
      meetingUrl,
      botName,
      inputDevice: config.INPUT_DEVICE,
      outputDevice: config.OUTPUT_DEVICE,
      onLog: (level, message) => pushLog(level, message),
    });
    activeBrowser = browser;

    try {
      await bridge.start();
      setStatus("joining_meet");
      void browser
        .join()
        .then(() => {
          if (activeBridge === bridge && currentStatus === "joining_meet") {
            setStatus("listening");
          }
        })
        .catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error);
          pushLog("error", `[meet] Failed to launch/join Meet: ${msg}`);
          if (activeBridge === bridge) {
            setStatus("listening");
          }
        });

      sendJson(res, 200, { ok: true, status: currentStatus, session: activeSessionInfo });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      pushLog("error", `[ui] Start failed: ${msg}`);
      await stopActiveSession();
      setStatus("error");
      sendJson(res, 500, { error: msg });
    }
    return;
  }

  if (method === "POST" && url.pathname === "/api/interrupt") {
    const interrupted = activeBridge?.interruptPlayback("manual button") ?? false;
    sendJson(res, 200, { ok: true, interrupted, status: currentStatus });
    return;
  }

  if (method === "POST" && url.pathname === "/api/stop") {
    pushLog("info", "[ui] Stopping bot and closing Meet browser...");
    await stopActiveSession();
    sendJson(res, 200, { ok: true, status: currentStatus });
    return;
  }

  sendJson(res, 404, { error: "Not Found" });
}

const server = createServer((req, res) => {
  void handleRequest(req, res);
});

server.listen(config.PORT, () => {
  console.log(`\n=== meet-debate-bot Dashboard ===`);
  console.log(`Open in browser : http://localhost:${config.PORT}`);
  console.log(`Gemini Model    : ${config.GEMINI_MODEL}`);
  console.log(`Audio Devices   : IN=${config.INPUT_DEVICE} / OUT=${config.OUTPUT_DEVICE}`);
  console.log(`=================================\n`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`\n[server] Received ${signal}, shutting down...`);
  await stopActiveSession();
  for (const res of sseClients) {
    res.end();
  }
  sseClients.clear();
  server.close(() => process.exit(0));
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
