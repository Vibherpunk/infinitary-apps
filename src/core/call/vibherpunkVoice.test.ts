import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VIBHERPUNK_VOICE_MODEL } from "@shared/liveVoice";
import { CALL_SETUP } from "../prompts/liveVoiceCall";
import { LiveVoiceModels, type VoiceAccount } from "./liveVoiceModels";
import { openInMemoryDatabase, type AppDatabase } from "../storage/db";
import { SettingsStore } from "../storage/settingsStore";
import type { VoiceEvents } from "./voiceSession";
import { vibherpunkLane } from "./vibherpunkLane";

/**
 * INA-19: the local Vibherpunk Audio lane as a Live voice source. The lane's
 * Whisper ASR and Qwen3-TTS sidecars stand in here as plain HTTP servers, so
 * these prove what the app sends and does over the lane's contract, never a
 * real transcription or voice: speech in becomes a `work` request in the
 * heard words, and each result is spoken as audio out.
 */

const on = (id: string): VoiceAccount => ({ id, enabled: true, kind: "api_key" });

/** A stand-in lane: `/health` on both sidecars, `/transcribe` reads words, `/synth` speaks bytes. */
class LaneStandIn {
  heard: Buffer[] = [];
  spoken: string[] = [];
  healthStatus = 200;
  transcribeStatus = 200;
  synthStatus = 200;
  private asr: Server | undefined;
  private tts: Server | undefined;
  asrUrl = "";
  ttsUrl = "";

  async start(): Promise<void> {
    const lane = this;
    this.asr = createServer((req, res) => {
      if (req.url === "/health") {
        res
          .writeHead(lane.healthStatus, { "Content-Type": "application/json" })
          .end('{"ok":true}');
        return;
      }
      if (req.url === "/transcribe" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          this.heard.push(Buffer.concat(chunks));
          if (this.transcribeStatus !== 200) {
            res.writeHead(this.transcribeStatus).end("no lane");
            return;
          }
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ text: "show me the board" }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    this.tts = createServer((req, res) => {
      if (req.url === "/health") {
        res
          .writeHead(lane.healthStatus, { "Content-Type": "application/json" })
          .end('{"ok":true}');
        return;
      }
      if (req.url === "/synth" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          this.spoken.push(Buffer.concat(chunks).toString("utf8"));
          if (this.synthStatus !== 200) {
            res.writeHead(this.synthStatus).end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(
            Buffer.alloc(4_800, 1),
          );
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => this.asr?.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => this.tts?.listen(0, "127.0.0.1", resolve));
    this.asrUrl = `http://127.0.0.1:${(this.asr?.address() as AddressInfo).port}`;
    this.ttsUrl = `http://127.0.0.1:${(this.tts?.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.asr?.close(() => resolve()));
    await new Promise<void>((resolve) => this.tts?.close(() => resolve()));
  }
}

let lane: LaneStandIn;
let db: AppDatabase;
let settings: SettingsStore;

beforeEach(async () => {
  lane = new LaneStandIn();
  await lane.start();
  db = openInMemoryDatabase();
  settings = new SettingsStore(db);
});

afterEach(async () => {
  await lane.stop();
  db.close();
});

function models(): LiveVoiceModels {
  return new LiveVoiceModels({
    settings,
    keys: {
      has: () => false,
      available: () => true,
      set: async () => {},
      remove: async () => {},
      models: async () => ({ ok: false, why: "no-key" as const }),
      token: async () => ({ ok: false, why: "no-key" as const }),
    },
    grokAccounts: () => [],
    bindGrok: () => Promise.reject(new Error("no Grok account here")),
    bedrock: {
      accounts: () => [],
      place: async () => undefined,
      connect: () => () => Promise.reject(new Error("no Bedrock here")),
    },
    openAi: { accounts: () => [], socket: () => Promise.reject(new Error("no OpenAI here")) },
    openRouter: { accounts: () => [], key: async () => undefined },
    vibherpunk: vibherpunkLane({ asr: lane.asrUrl, tts: lane.ttsUrl }),
    geminiUrl: "http://127.0.0.1:9",
    recordUsage: () => {},
    testCallMs: 4_000,
  });
}

const pick = { source: "vibherpunk", model: VIBHERPUNK_VOICE_MODEL } as const;

describe("the local lane in the list", () => {
  it("lists its voice ready while its sidecars answer, and locks it while one is down", async () => {
    const listed = models();
    await listed.refresh();
    expect(listed.models()).toEqual([
      { source: "vibherpunk", model: VIBHERPUNK_VOICE_MODEL, name: "Vibherpunk Audio" },
    ]);
    const ready = listed.catalog().find((entry) => entry.source === "vibherpunk");
    expect(ready?.state).toBe("ready");
    expect(ready?.state === "ready" ? ready.voices : []).toEqual([
      { model: VIBHERPUNK_VOICE_MODEL, name: "Vibherpunk Audio", moves: "talks" },
    ]);
    lane.healthStatus = 500;
    await listed.refresh();
    const locked = listed.catalog().find((entry) => entry.source === "vibherpunk");
    expect(locked).toMatchObject({ source: "vibherpunk", state: "locked", reason: "unreachable" });
  });

  it("lists it locked with no-account where the build does not wire the lane", async () => {
    const unwired = new LiveVoiceModels({
      settings,
      keys: {
        has: () => false,
        available: () => true,
        set: async () => {},
        remove: async () => {},
        models: async () => ({ ok: false, why: "no-key" }),
        token: async () => ({ ok: false, why: "no-key" }),
      },
      grokAccounts: () => [],
      bindGrok: () => Promise.reject(new Error("no Grok account here")),
      bedrock: {
        accounts: () => [],
        place: async () => undefined,
        connect: () => () => Promise.reject(new Error("no Bedrock here")),
      },
      openAi: { accounts: () => [], socket: () => Promise.reject(new Error("no OpenAI here")) },
      openRouter: { accounts: () => [], key: async () => undefined },
      geminiUrl: "http://127.0.0.1:9",
      recordUsage: () => {},
      testCallMs: 4_000,
    });
    await unwired.refresh();
    expect(unwired.models()).toEqual([]);
    expect(unwired.catalog().find((entry) => entry.source === "vibherpunk")).toMatchObject({
      source: "vibherpunk",
      state: "locked",
      reason: "no-account",
      voices: [{ model: VIBHERPUNK_VOICE_MODEL, name: "Vibherpunk Audio", moves: "talks" }],
    });
  });
});

describe("a call on the local lane", () => {
  it("turns heard speech into one work request and speaks its result", async () => {
    const listed = models();
    await listed.refresh();
    settings.setLiveVoice({ version: 1, pick, approvals: { vibherpunk: 1 } });
    const work: { id: string; request: string }[] = [];
    const audio: Buffer[] = [];
    const heard: string[] = [];
    let said = "";
    const events: VoiceEvents = {
      audio: (pcm) => audio.push(pcm),
      cut: () => {},
      heard: (text) => heard.push(text),
      said: (text) => {
        said += text;
      },
      work: (call) => work.push(call),
      usage: () => {},
      closed: () => {},
    };
    const { session } = await listed.open(CALL_SETUP, events);
    // A tenth of a second of speech, as the window captures it; silence after means the pause.
    session.sendAudio(Buffer.alloc(3_200, 1));
    await viWaitFor(() => work[0]);
    expect(work[0]?.request).toBe("show me the board");
    expect(heard).toContain("show me the board");
    session.sendResult(work[0].id, "The board is on screen.", true);
    await viWaitFor(() => audio[0]);
    expect(said).toContain("The board is on screen.");
    expect(lane.spoken.join("")).toContain("The board is on screen.");
    session.close();
  });
});

async function viWaitFor<T>(read: () => T | undefined | false): Promise<T> {
  const { vi } = await import("vitest");
  return vi.waitFor(
    () => {
      const value = read();
      if (value === undefined || value === false) throw new Error("never saw it");
      return value;
    },
    { timeout: 4_000, interval: 5 },
  );
}
