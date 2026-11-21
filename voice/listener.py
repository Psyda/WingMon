"""Always-on microphone listener for WingMon.

Records from the microphone, cuts the audio into utterances with a simple
loudness detector, and transcribes each utterance locally with Whisper
(faster-whisper on the CPU). Prints one JSON object per line on stdout:

  {"type": "loading"} / {"type": "ready", "device": "..."}
  {"type": "speech", "active": true|false}      someone started / stopped talking
  {"type": "transcript", "text": "...", "seconds": 3.2, "took": 1.1}
  {"type": "error", "message": "..."}

Audio is held in memory only and discarded after transcription. Deciding
whether an utterance is a command happens in the app, not here.

  python listener.py --list-devices      print input devices as JSON and exit
  python listener.py [--device N] [--model NAME] [--threads N]
"""
import argparse
import json
import os
import queue
import sys
import threading
import time

import numpy as np
import sounddevice as sd

RATE = 16000
BLOCK = 512  # 32 ms
START_BLOCKS = 4  # ~130 ms of sound before we call it speech
END_SILENCE = 1.3  # seconds of quiet that end an utterance (generous, for pauses and stutters)
MIN_SECONDS = 0.5
MAX_SECONDS = 30.0
PRE_ROLL = 10  # blocks kept from before speech started, so first syllables are not clipped


FIRST_PEEK = 0.8  # seconds into an utterance before the first quick transcript
PEEK_EARLY = 0.45  # gap between quick transcripts while the wake word is likely being said
PEEK_EVERY = 1.2  # later, refresh the quick transcript this often (live subtitles)
LEVEL_BLOCKS = 8  # report the input level about four times a second

_emit_lock = threading.Lock()


def emit(**obj):
    with _emit_lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


def list_devices():
    out = []
    default_in = sd.default.device[0]
    hostapis = sd.query_hostapis()
    for i, d in enumerate(sd.query_devices()):
        # One entry per microphone: Windows lists each device once per audio API.
        if d["max_input_channels"] > 0 and hostapis[d["hostapi"]]["name"] == "Windows WASAPI":
            out.append({"index": i, "name": d["name"], "default": i == default_in})
    if not out:
        for i, d in enumerate(sd.query_devices()):
            if d["max_input_channels"] > 0:
                out.append({"index": i, "name": d["name"], "default": i == default_in})
    print(json.dumps(out))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--list-devices", action="store_true")
    ap.add_argument("--device", default=None)
    # A folder with the model files (preferred: voice/models/large-v3-turbo) or a model name.
    local = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", "large-v3-turbo")
    ap.add_argument("--model", default=local if os.path.isdir(local) else "large-v3-turbo")
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--hint", default="")
    ap.add_argument("--wav", default=None, help="test mode: read this 16 kHz mono WAV instead of the microphone")
    args = ap.parse_args()

    if args.list_devices:
        list_devices()
        return

    # The app talks to us on stdin: "wake <id>" when the quick transcript showed
    # an utterance starts with the wake word, "arm <seconds>" when the next thing
    # said is a command regardless. Those utterances jump the transcription queue.
    # When stdin closes the app has gone away, so exit: a crashed app can never
    # leave a hidden process holding the microphone.
    wake_ids = set()
    armed = {"until": 0.0}

    def watch_parent():
        try:
            for line in sys.stdin:
                parts = line.split()
                try:
                    if parts[:1] == ["wake"]:
                        wake_ids.add(int(parts[1]))
                    elif parts[:1] == ["arm"]:
                        armed["until"] = time.time() + float(parts[1])
                except (IndexError, ValueError):
                    pass
        finally:
            os._exit(0)

    threading.Thread(target=watch_parent, daemon=True).start()

    # Quiet microphones produce audio far below the level Whisper was trained
    # on, which makes the small model in particular hear nonsense ("thank you").
    # Bring every clip up to a healthy peak before transcribing it.
    def normalize(audio):
        peak = float(np.max(np.abs(audio))) if len(audio) else 0.0
        if peak < 1e-4:
            return audio
        gain = min(40.0, 0.9 / peak)
        return audio * gain if gain > 1.2 else audio

    emit(type="loading")
    from faster_whisper import WhisperModel

    model = WhisperModel(args.model, device="cpu", compute_type="int8", cpu_threads=args.threads)

    # A small, fast second model peeks at the first second or two of each
    # utterance and reports it as a "partial", so the app can react to the
    # wake word while the person is still talking. The accurate transcript
    # still comes from the main model once they finish.
    wake_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", "base.en")
    wake_jobs = queue.Queue(maxsize=1)
    if os.path.isdir(wake_dir):
        wake_model = WhisperModel(wake_dir, device="cpu", compute_type="int8", cpu_threads=4)

        def wake_worker():
            while True:
                uid, audio, final, spoken = wake_jobs.get()
                try:
                    # No prompt here: on clips this short the small model tends to
                    # continue a prompt with invented words instead of transcribing.
                    segs, _ = wake_model.transcribe(normalize(audio), language="en", beam_size=1, vad_filter=False,
                                                    condition_on_previous_text=False, without_timestamps=True)
                    text = " ".join(s.text.strip() for s in segs).strip()
                    if text:
                        emit(type="partial", text=text, id=uid, final=final, seconds=spoken)
                except Exception:
                    pass

        threading.Thread(target=wake_worker, daemon=True).start()
    else:
        wake_model = None

    # --device takes a microphone name (stable across reboots) or a numeric index.
    device = None
    if args.device not in (None, "", "default"):
        if str(args.device).isdigit():
            device = int(args.device)
        else:
            hostapis = sd.query_hostapis()
            matches = [i for i, d in enumerate(sd.query_devices())
                       if d["max_input_channels"] > 0 and d["name"] == args.device]
            wasapi = [i for i in matches if hostapis[sd.query_devices(i)["hostapi"]]["name"] == "Windows WASAPI"]
            if wasapi or matches:
                device = (wasapi or matches)[0]
            else:
                emit(type="error", message=f"Microphone not found: {args.device}. Using the Windows default.")
    blocks = queue.Queue()

    def on_audio(indata, frames, when, status):
        blocks.put(indata[:, 0].copy())

    if args.wav:
        # Test mode: play a 16 kHz mono WAV into the pipeline at real-time speed
        # instead of opening the microphone.
        import wave

        w = wave.open(args.wav)
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768
        pcm = np.concatenate([np.zeros(RATE, np.float32), pcm, np.zeros(RATE * 4, np.float32)])

        def feed():
            for i in range(0, len(pcm) - BLOCK, BLOCK):
                blocks.put(pcm[i:i + BLOCK])
                time.sleep(BLOCK / RATE)

        threading.Thread(target=feed, daemon=True).start()
        emit(type="ready", device="test file")

    if not args.wav:
        # Ask the driver for 16 kHz mono; WASAPI shared mode resamples if needed.
        extra = None
        try:
            extra = sd.WasapiSettings(auto_convert=True)
        except Exception:
            pass
        try:
            stream = sd.InputStream(samplerate=RATE, channels=1, dtype="float32", blocksize=BLOCK,
                                    device=device, callback=on_audio, extra_settings=extra)
        except Exception:
            stream = sd.InputStream(samplerate=RATE, channels=1, dtype="float32", blocksize=BLOCK,
                                    device=device, callback=on_audio)
        stream.start()
        name = sd.query_devices(stream.device if isinstance(stream.device, int) else stream.device[0])["name"]
        emit(type="ready", device=name)

    noise = 0.004  # running estimate of background loudness
    pre = []
    utter = []
    loud_run = 0
    quiet = 0.0
    talking = False
    uid = 0
    next_check = FIRST_PEEK
    spoken_while_armed = False
    level_peak = 0.0
    level_count = 0
    # No prompt for the speech model, not even the wake word (--hint is accepted
    # but unused). Given the wake word as a prompt, the model repeats it back as
    # the "transcript" of short noises (a click, a cough), which lit the display
    # with nobody speaking, and it also left the wake word out of real commands.
    # The app matches the wake word loosely, so its exact spelling does not matter.

    # Accurate transcription runs on its own thread, one utterance at a time.
    # Commands (wake word seen, or armed) go first; ordinary speech waits, and
    # is dropped if it has waited so long that acting on it would be pointless.
    finished = queue.PriorityQueue()
    STALE = 12.0

    def transcriber():
        while True:
            priority, queued, job_id, audio, spoken = finished.get()
            if job_id in wake_ids:
                priority = 0
            if priority > 0 and time.time() - queued > STALE:
                emit(type="transcript", text="", id=job_id, seconds=spoken, took=0, skipped=True)
                continue
            wake_ids.discard(job_id)
            started = time.time()
            try:
                segments, _info = model.transcribe(
                    # vad_filter stays off: it needs onnxruntime, whose current build
                    # crashes on import here. Our own loudness gate already trims silence.
                    normalize(audio), language="en", beam_size=3 if priority == 0 else 1, vad_filter=False,
                    condition_on_previous_text=False, no_speech_threshold=0.5)
                text = " ".join(s.text.strip() for s in segments).strip()
            except Exception as exc:  # keep going even if one utterance fails
                emit(type="error", message=str(exc)[:200])
                text = ""
            # Always report, even when empty, so the app never waits on a result that is not coming.
            emit(type="transcript", text=text, id=job_id, seconds=spoken, took=round(time.time() - started, 1))

    threading.Thread(target=transcriber, daemon=True).start()

    while True:
        block = blocks.get()
        rms = float(np.sqrt(np.mean(block * block)))
        threshold = max(0.012, noise * 3.5)
        loud = rms > threshold

        level_peak = max(level_peak, rms)
        level_count += 1
        if level_count >= LEVEL_BLOCKS:
            emit(type="level", rms=round(level_peak, 4), threshold=round(threshold, 4))
            level_peak = 0.0
            level_count = 0

        if not talking:
            if not loud:
                noise = 0.97 * noise + 0.03 * rms
            pre.append(block)
            if len(pre) > PRE_ROLL:
                pre.pop(0)
            loud_run = loud_run + 1 if loud else 0
            if loud_run >= START_BLOCKS:
                talking = True
                utter = list(pre)
                pre = []
                quiet = 0.0
                uid += 1
                next_check = FIRST_PEEK
                spoken_while_armed = time.time() < armed["until"]
                emit(type="speech", active=True, id=uid)
            continue

        utter.append(block)
        quiet = 0.0 if loud else quiet + BLOCK / RATE
        seconds = len(utter) * BLOCK / RATE

        if wake_model and seconds >= next_check:
            # Peek often during the first few seconds, when the wake word is
            # being said, then ease off to the subtitle refresh rate.
            next_check = seconds + (PEEK_EARLY if seconds < 3.5 else PEEK_EVERY)
            try:
                wake_jobs.put_nowait((uid, np.concatenate(utter[-900:]), False, 0.0))  # at most the last ~29 s
            except queue.Full:
                pass

        if quiet < END_SILENCE and seconds < MAX_SECONDS:
            continue

        talking = False
        loud_run = 0
        spoken = round(seconds - quiet, 1)
        emit(type="speech", active=False, id=uid, seconds=spoken)
        audio = np.concatenate(utter)
        utter = []
        if wake_model and MIN_SECONDS <= spoken < 4.0:
            # A short utterance (often just the wake word): one more quick look at
            # the whole thing, so the app need not wait for the slow transcript.
            try:
                wake_jobs.put((uid, audio, True, spoken), timeout=0.5)
            except queue.Full:
                pass
        if spoken < MIN_SECONDS:
            emit(type="transcript", text="", id=uid, seconds=spoken, took=0)
            continue
        # Hand the audio to the transcription thread and go straight back to
        # listening, so nothing said in the next few seconds is missed.
        is_command = spoken_while_armed or uid in wake_ids
        finished.put((0 if is_command else 1, time.time(), uid, audio, spoken))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as exc:
        emit(type="error", message=str(exc)[:300], fatal=True)
        sys.exit(1)
