import { request as httpRequest } from "node:http";
import { VIBHERPUNK_VOICE_MODEL } from "@shared/liveVoice";
import type { LiveVoicePick } from "@shared/liveVoice";
import type { Carry, SessionFields, VoiceEvents, VoiceSession, VoiceSetup } from "./voiceSession";
import { openVibherpunkVoice, type VibherpunkLane } from "./vibherpunkVoice";

/**
 * The local Vibherpunk Audio lane's wiring (docs/live-voice/vibherpunk-audio.md):
 * where its Whisper ASR and Qwen3-TTS sidecars answer, and the `vibherpunk`
 * option the call service reads. Only loopback addresses, the same rule the
 * custom API transport holds its connections to: a lane anywhere else is not
 * this computer's lane. A packaged build reads the checkout's defaults; a
 * test or journey points it at stand-ins through the environment.
 */

export const VIBHERPUNK_ASR_DEFAULT = "http://127.0.0.1:18082";
export const VIBHERPUNK_TTS_DEFAULT = "http://127.0.0.1:18083";

export type VibherpunkLaneOptions = {
  asr?: string;
  tts?: string;
  speaker?: string;
  sampleRate?: number;
  timeoutMs?: number;
};

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]);

/** Whether the address names this computer's own loopback. */
export function isLoopbackLane(address: string): boolean {
  try {
    return LOOPBACK.has(new URL(address).hostname.toLowerCase());
  } catch {
    return false;
  }
}

type Json = Record<string, unknown>;

/** Reads the reply body, parsed as JSON where it parses, else as text. */
function readBody(res: { statusCode?: number; headers: Json }, chunks: Buffer[]): Json | string {
  void res.headers;
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text) as Json;
  } catch {
    return text;
  }
}

function requestOnce(
  url: string,
  options: { method: string; headers: Record<string, string>; timeoutMs: number },
  body?: Buffer,
): Promise<{ status: number; json: Json | string; bytes: Buffer }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port) || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method,
        headers: { ...options.headers, ...(body ? { "Content-Length": body.length } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            json: readBody({ statusCode: res.statusCode, headers: {} }, chunks),
            bytes: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    request.on("error", reject);
    request.setTimeout(options.timeoutMs, () => request.destroy(new Error("timeout")));
    if (body) request.write(body);
    request.end();
  });
}

/** A `.wav` file of 16-bit mono PCM at `rate`, as the sidecars' `/transcribe` takes. */
function wavOf(pcm: Buffer, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** The lane's `VibherpunkLane` over its two sidecar addresses. */
export function laneOf(options: VibherpunkLaneOptions = {}): VibherpunkLane {
  const asr = options.asr ?? VIBHERPUNK_ASR_DEFAULT;
  const tts = options.tts ?? VIBHERPUNK_TTS_DEFAULT;
  const speaker = options.speaker ?? "Ryan";
  const timeoutMs = options.timeoutMs ?? 20_000;
  const sampleRate = options.sampleRate ?? 24_000;
  return {
    sampleRate,
    async transcribe(pcm: Buffer) {
      const answer = await requestOnce(
        `${asr.replace(/\/$/, "")}/transcribe`,
        { method: "POST", headers: { "Content-Type": "audio/wav" }, timeoutMs },
        wavOf(pcm, 16_000),
      );
      if (answer.status < 200 || answer.status >= 300) return undefined;
      const json = answer.json;
      if (typeof json === "object" && json) {
        for (const key of ["text", "transcript", "transcription"]) {
          const text = (json as Json)[key];
          if (typeof text === "string" && text.trim()) return text;
        }
      }
      return typeof answer.json === "string" && answer.json.trim() ? answer.json : undefined;
    },
    async speak(text: string) {
      const answer = await requestOnce(
        `${tts.replace(/\/$/, "")}/synth`,
        { method: "POST", headers: { "Content-Type": "application/json" }, timeoutMs },
        Buffer.from(JSON.stringify({ text, speaker })),
      );
      if (answer.status < 200 || answer.status >= 300 || answer.bytes.length === 0)
        throw new Error(`tts ${answer.status}`);
      return answer.bytes;
    },
  };
}

/** The lane's option for the call service: reachability and one local session. */
export function vibherpunkLane(
  options: VibherpunkLaneOptions & { lane?: VibherpunkLane } = {},
): NonNullable<
  import("./liveVoiceModels").LiveVoiceModelsOptions["vibherpunk"]
> {
  const lane = options.lane ?? laneOf(options);
  const asr = options.asr ?? VIBHERPUNK_ASR_DEFAULT;
  const tts = options.tts ?? VIBHERPUNK_TTS_DEFAULT;
  return {
    async reachable() {
      if (!isLoopbackLane(asr) || !isLoopbackLane(tts)) return false;
      try {
        const [asrHealth, ttsHealth] = await Promise.all([
          requestOnce(`${asr.replace(/\/$/, "")}/health`, { method: "GET", headers: {}, timeoutMs: 3_000 }),
          requestOnce(`${tts.replace(/\/$/, "")}/health`, { method: "GET", headers: {}, timeoutMs: 3_000 }),
        ]);
        return asrHealth.status >= 200 && asrHealth.status < 300 && ttsHealth.status >= 200 && ttsHealth.status < 300;
      } catch {
        return false;
      }
    },
    async session(
      pick: LiveVoicePick,
      setup: VoiceSetup,
      events: VoiceEvents,
      carry?: Carry,
      fields?: SessionFields,
    ): Promise<VoiceSession> {
      if (pick.model !== VIBHERPUNK_VOICE_MODEL) throw new Error("unknown vibherpunk voice");
      return openVibherpunkVoice({ lane, setup, events, carry, fields });
    },
  };
}
