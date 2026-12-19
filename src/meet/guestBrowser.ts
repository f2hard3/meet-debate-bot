import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_PROFILE_DIR = path.resolve(__dirname, "../../.bot-chrome-profile");
const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export interface MeetGuestBrowserOptions {
  meetingUrl: string;
  botName: string;
  inputDevice: string;
  outputDevice: string;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

export class MeetGuestBrowser {
  private readonly options: MeetGuestBrowserOptions;
  private chromeProcess: ChildProcess | null = null;

  constructor(options: MeetGuestBrowserOptions) {
    this.options = options;
  }

  public async join(): Promise<void> {
    const { meetingUrl, botName, inputDevice, outputDevice } = this.options;
    this.log("info", `[meet] Opening normal Chrome window (dedicated profile for "${botName}")...`);

    const proc = spawn(
      CHROME_BIN,
      [
        `--user-data-dir=${BOT_PROFILE_DIR}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--new-window",
        meetingUrl,
      ],
      { stdio: "ignore" },
    );

    this.chromeProcess = proc;

    proc.on("error", (error: Error) => {
      this.log("error", `[meet] Failed to launch Chrome: ${error.message}`);
    });

    proc.on("close", () => {
      if (this.chromeProcess === proc) {
        this.chromeProcess = null;
        this.log("info", "[meet] Bot Chrome window closed.");
      }
    });

    this.log(
      "info",
      `[meet] Chrome opened! First time only: set Mic=${outputDevice}, Speaker=${inputDevice}, Studio sound=OFF, then click Join. Settings are saved in this profile for next time.`,
    );
  }

  public async close(): Promise<void> {
    if (this.chromeProcess) {
      const proc = this.chromeProcess;
      this.chromeProcess = null;
      proc.kill("SIGTERM");
      this.log("info", "[meet] Closed bot Chrome window.");
    }
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    if (level === "error") {
      console.error(message);
    } else if (level === "warn") {
      console.warn(message);
    } else {
      console.log(message);
    }
    this.options.onLog?.(level, message);
  }
}
