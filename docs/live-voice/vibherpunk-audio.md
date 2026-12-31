# Vibherpunk Audio: this computer's own live voice

**Vibherpunk Audio** is a live voice source with no provider: a Whisper ASR
sidecar and a Qwen3-TTS sidecar on the first mate's own computer,
behind the Vibherpunk Audio lane
(`src/core/call/vibherpunkVoice.ts`, `src/core/call/vibherpunkLane.ts`).
A call on it keeps every word on that computer:
the lane turns heard speech into words,
asks the first mate for work in the person's own words,
and reads the first mate's replies aloud there.
Calls on it cost nothing beyond the computer,
and take no sign-in and no key.

The first mate's computer wires the lane at startup
(`openHomeCalls`, `src/core/call/homeCalls.ts`):
the packaged app reads its two sidecar addresses from its loopback defaults
(Whisper `http://127.0.0.1:18082`, Qwen3-TTS `http://127.0.0.1:18083`),
and a journey points it at stand-ins through
`VIBHERPUNK_ASR_URL` and `VIBHERPUNK_TTS_URL`.
Only loopback addresses count: a lane anywhere else is not this computer's
lane, and the list locks the source while the sidecars do not answer
(`isLoopbackLane`).

## What the lane asks of its sidecars

- Whisper `POST {asr}/transcribe`, a `.wav` file of 16-bit mono PCM
  as `audio/wav`: answers the heard words as `text`.
- Qwen3-TTS `POST {tts}/synth`, `{"text", "speaker"}`:
  answers raw 16-bit mono PCM.
- `GET {asr}/health` and `GET {tts}/health` say whether the lane answers.

A call sends the person's speech to the lane in a tenth of a second's
pieces, as the window captures it; the lane holds them until a pause
and transcribes each run once.
A pause shorter than speech, or silence, asks for nothing.
Speech the sidecar cannot read asks for nothing either.

## What the lane's voice does

The lane's voice (`openVibherpunkVoice`) talks and marks when it needs
work, as GPT-Live does (`liveVoiceMoves`,
`src/shared/liveVoice.ts`): the first mate makes every move
(`docs/live-voice.md`, "On a call"), so buttons held for the click stay
the click (`namesTurns` is absent).
Its instructions carry the words a voice that calls no tool is told
(`MARKING_INSTRUCTIONS`), and the card note a question does not answer,
as any call's would.
Pace is offered in How it sounds but not honored here: the lane's
Whisper and Qwen3-TTS sidecars take no speed setting, so Slower or
Faster changes nothing the lane says (`liveVoiceStyleAbilities`,
`settingsLiveVoicePaceLane`).

A spoken request becomes one `work` request in the heard words and one
session of its own; its result is spoken back, whole, with the answering
request's words in front.
Speech out is one piece per result at the call's 24 kHz,
resampled from the sidecar's rate.
A result kept silent is said without speaking.
A sidecar that fails, or answers out of shape, ends no call:
the failing request is dropped and its mark unanswered.
The session tells no card and keeps no cards list of its own:
Cards ride the call the quiet session keeps (`Calls`), as on any voice.

Its check, its approval and its list row are the same ones
(`docs/live-voice.md`, "Settings"):
the pick's approval screen and one short test call keep it,
and the list locks it with `unreachable` naming the lane while the
sidecars are down, `no-account` where the build does not wire it.
A view from before the lane reads the list without it
(`live-voice-sources.md`, `live-voice-vibherpunk.md`).

## Hear it

**Hear it** speaks fixed words through the lane, as on any voice
(`docs/live-voice/hear-it.md`).
Style asks wait in the lane's instructions, since it takes no
speaker and no wait field; pace is shown but not honored, as its
row's line says (`liveVoiceStyleAbilities`,
`src/shared/liveVoiceStyle.ts`).

## What leaves the computer

Nothing leaves it on a call on this lane:
what the person says stays there,
Whisper turns it into words there,
Qwen3-TTS reads replies aloud there.
The card note a question does not answer goes to the first mate with
the request, as on any call.
A call's audio is never kept on this computer
(`settingsLiveVoiceSharedVibherpunk`).
The docs site says the same on What leaves your computer and
The first mate.
