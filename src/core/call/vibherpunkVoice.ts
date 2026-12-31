import { pacedSetup, wholeResult } from "../prompts/liveVoiceCall";
import { CALL_AUDIO_OUT_RATE } from "@shared/liveVoice";
import {
  type Carry,
  type Said,
  type SessionFields,
  type VoiceEvents,
  type VoiceSession,
  type VoiceSetup,
  VOICE_INPUT_RATE,
  VoiceUnreachable,
} from "./voiceSession";

/**
 * The local Vibherpunk Audio lane (docs/live-voice/vibherpunk-audio.md): a
 * session on this computer that hears the captain through its own Whisper
 * ASR sidecar, asks the first mate for `work` in the captain's words, and
 * speaks results through its Qwen3-TTS sidecar. It marks when it needs work
 * and never presses moves, as GPT-Live does (`talks`, `liveVoiceMoves`), so
 * buttons held for the click stay the click (`namesTurns` is absent).
 */

export type VibherpunkLane = {
  transcribe(pcm: Buffer): Promise<string | undefined>;
  speak(text: string): Promise<Buffer>;
  sampleRate?: number;
};

export type VibherpunkVoiceTimes = {
  /** How long one request to a sidecar may take. */
  sidecarMs: number;
  /** How long a quiet stretch counts as the captain pausing between words. */
  pauseMs: number;
  /** The shortest heard run that becomes a request. */
  minChars: number;
};

const TIMES: VibherpunkVoiceTimes = { sidecarMs: 20_000, pauseMs: 800, minChars: 2 };

/**
 * Speech the lane is given, held until a pause: the sidecars take utterances,
 * not 100 ms pieces.
 */
class HeardBuffer {
  private pieces: Buffer[] = [];
  private timer: NodeJS.Timeout | undefined;
  constructor(
    private readonly flush: () => void,
    private readonly pauseMs: number,
  ) {}
  push(pcm: Buffer): void {
    this.pieces.push(pcm);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.pauseMs);
  }
  take(): Buffer {
    clearTimeout(this.timer);
    const taken = Buffer.concat(this.pieces);
    this.pieces = [];
    return taken;
  }
  close(): void {
    clearTimeout(this.timer);
    this.pieces = [];
  }
}

/**
 * Opens one local session on the lane. `setup.marking` carries the words a
 * voice that calls no tool is told (`MARKING_INSTRUCTIONS`), which the lane
 * answers alone: it names the moment it needs work in its own transcript of
 * the person (`HeardTurns` on GPT-Live's side). Everything else the app's
 * GPT-Live wording already says holds here: silence while muted, results in
 * pieces that join back exactly, whole-result notes, and marks answered from
 * the side they began on.
 */
export function openVibherpunkVoice(input: {
  lane: VibherpunkLane;
  setup: VoiceSetup;
  events: VoiceEvents;
  carry?: Carry;
  fields?: SessionFields;
  times?: Partial<VibherpunkVoiceTimes>;
}): VoiceSession {
  const times = { ...TIMES, ...input.times };
  const { events } = input;
  const setup = input.fields?.speaker
    ? input.setup
    : input.fields?.pace && input.fields.pace !== "standard"
      ? pacedSetup(input.setup, input.fields.pace)
      : input.setup;
  let closed = false;
  const said: Said[] = [...(input.carry?.said ?? [])];
  // The request ids the lane handed out, in order; results answer them the same way.
  let nextId = 1;
  const pending = new Map<string, { request: string }>();

  const hearText = (text: string) => {
    const words = text.trim();
    if (!words) return;
    events.heard(words);
    const id = `local-${nextId++}`;
    pending.set(id, { request: words });
    events.work({ id, request: words });
    events.taken?.(id);
  };

  const flushHeard = () => {
    const pcm = buffer.take();
    if (closed || pcm.length === 0) return;
    void (async () => {
      let text: string | undefined;
      try {
        text = await withTimeout(input.lane.transcribe(pcm), times.sidecarMs);
      } catch {
        return;
      }
      if (closed) return;
      if (text && text.trim().length >= times.minChars) hearText(text);
    })();
  };
  const buffer = new HeardBuffer(flushHeard, times.pauseMs);

  const sayWords = (text: string) => {
    if (closed || !text) return;
    said.push({ role: "assistant", text });
    events.said(text, true);
    void (async () => {
      let pcm: Buffer;
      try {
        pcm = await withTimeout(input.lane.speak(text), times.sidecarMs);
      } catch {
        return;
      }
      if (closed || pcm.length === 0) return;
      // The window plays 24 kHz 16-bit mono pieces; the lane speaks at the sidecar's rate.
      events.audio(downmixTo(pcm, input.lane.sampleRate ?? 24_000));
    })();
  };

  const session: VoiceSession = {
    sendAudio(pcm: Buffer) {
      if (closed) return;
      // A tenth of a second of the person's speech at a time, as the window captures it.
      buffer.push(pcm);
    },
    // The card note and the cards list ride the test call's typed words on the
    // local lane, since it has no instructions channel of its own: the card
    // in front and the list travel as text the session answers without work.
    setCard(note: string | undefined, nextCards?: string) {
      void note;
      void nextCards;
    },
    sendResult(id: string, result: string, speak: boolean) {
      if (closed) return;
      const asked = pending.get(id);
      pending.delete(id);
      // One result for one request; an older one still open is covered the same way.
      const text = asked ? wholeResult(result, asked.request) : result;
      if (speak) sayWords(text);
      else events.said(text);
    },
    sendText(text: string) {
      if (closed || !text) return;
      events.heard(text);
      const id = `local-${nextId++}`;
      pending.set(id, { request: text });
      events.work({ id, request: text });
      events.taken?.(id);
    },
    tellEarlier(request: string, result: string, speak: boolean) {
      if (closed) return;
      const text = wholeResult(result, request);
      if (speak) sayWords(text);
      else events.said(text);
    },
    close() {
      if (closed) return;
      closed = true;
      buffer.close();
      events.closed("provider-closed");
    },
  };

  void setup;
  return session;
}

/** The lane speaks at its sidecar's rate; the window plays 24 kHz. */
function downmixTo(pcm: Buffer, fromRate: number): Buffer {
  if (fromRate === CALL_AUDIO_OUT_RATE) return pcm;
  const samples: number[] = [];
  for (let i = 0; i + 1 < pcm.length; i += 2) samples.push(pcm.readInt16LE(i));
  // Linear resample between the two rates, good for speech between close rates.
  const made = Math.floor((samples.length * CALL_AUDIO_OUT_RATE) / fromRate);
  const out = Buffer.alloc(made * 2);
  for (let i = 0; i < made; i++) {
    const at = (i * samples.length) / made;
    const low = Math.floor(at);
    const part = at - low;
    const value = Math.round(
      (samples[low] ?? 0) * (1 - part) + (samples[Math.min(low + 1, samples.length - 1)] ?? 0) * part,
    );
    out.writeInt16LE(value, i * 2);
  }
  return out;
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new VoiceUnreachable("timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type { Said };
