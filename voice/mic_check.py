"""Measures the signal level on every microphone for a moment, to find which
inputs actually carry sound. A device that reads exactly 0 is a silent
virtual input. Prints JSON; records nothing to disk.

  python mic_check.py [seconds]
"""
import json
import sys

import numpy as np
import sounddevice as sd

seconds = float(sys.argv[1]) if len(sys.argv) > 1 else 1.5
default_in = sd.default.device[0]
hostapis = sd.query_hostapis()
out = []
for i, d in enumerate(sd.query_devices()):
    if d["max_input_channels"] < 1 or hostapis[d["hostapi"]]["name"] != "Windows WASAPI":
        continue
    entry = {"index": i, "name": d["name"], "default": False}
    try:
        try:
            extra = sd.WasapiSettings(auto_convert=True)
        except Exception:
            extra = None
        rec = sd.rec(int(seconds * 16000), samplerate=16000, channels=1, dtype="float32", device=i, extra_settings=extra)
        sd.wait()
        x = rec[:, 0]
        entry["rms"] = round(float(np.sqrt(np.mean(x * x))), 5)
        entry["peak"] = round(float(np.max(np.abs(x))), 5)
    except Exception as exc:
        entry["error"] = str(exc)[:120]
    out.append(entry)

try:
    name = sd.query_devices(default_in)["name"]
    for e in out:
        e["default"] = e["name"].startswith(name[:28]) or name.startswith(e["name"][:28])
except Exception:
    pass
print(json.dumps(out, indent=1))
