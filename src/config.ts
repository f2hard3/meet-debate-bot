import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  GEMINI_API_KEY: z.string().trim().min(1, "GEMINI_API_KEY is required"),
  GEMINI_MODEL: z
    .string()
    .trim()
    .min(1)
    .default("gemini-2.5-flash-native-audio-preview-12-2025"),
  GEMINI_VOICE_NAME: z.string().trim().min(1).default("Puck"),
  BOT_NAME: z.string().trim().min(1).default("Alex"),
  DEBATE_TOPIC: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value && value.length > 0 ? value : undefined)),
  INPUT_DEVICE: z.string().trim().min(1).default("BlackHole 2ch"),
  OUTPUT_DEVICE: z.string().trim().min(1).default("BlackHole 16ch"),
  // true: 봇이 말하는 동안 입력을 잠시 차단해 스피커 에코로 인한 말 끊김 방지 (이어폰 사용 시 false 권장)
  HALF_DUPLEX: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
});

export type Config = z.infer<typeof envSchema>;

function loadConfig(): Config {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return parsed.data;
}

export const config: Config = loadConfig();
