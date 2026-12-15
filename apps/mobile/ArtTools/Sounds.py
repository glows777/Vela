"""Rebuild the three short, local printer samples using only the standard library."""

from array import array
from math import exp, log, pi, sin
from pathlib import Path
from random import Random
import wave

RATE = 44100
OUT = Path(__file__).resolve().parents[1] / "Vela" / "Art"
random = Random(184)


def pulse(samples, start, end, seconds, gain, delay=0, noise=False):
    phase = low = band = 0
    attack = min(0.012, seconds * 0.15)
    for i in range(int(seconds * RATE)):
        t = i / RATE
        hz = start * exp(log(end / start) * min(1, t / (seconds * 0.93)))
        level = gain * min(1, t / attack) * exp(-6.4 * max(0, t - attack) / (seconds - attack))
        phase += 2 * pi * hz / RATE
        if noise:
            # Swept bandpass for the friction of paper against the cutter.
            step = 2 * sin(pi * hz / RATE)
            low += step * band
            band += step * (random.uniform(-0.875, 0.875) - low - band)
        samples[i + int(delay * RATE)] += level * (band if noise else sin(phase))


def click(samples, level=0.8):
    pulse(samples, 761, 202, 0.084, 0.088 * level)
    pulse(samples, 3706, 1280, 0.035, 0.137 * level, noise=True)
    pulse(samples, 180, 88, 0.106, 0.115 * level, 0.006)


def feed(samples):
    click(samples, 0.67)
    pulse(samples, 1080, 478, 0.43, 0.089, 0.012, True)
    for j in range(13):
        when = 0.036 + j * 0.018 + j * j * 0.00089
        pulse(samples, 490 - j * 4, 227, 0.058, 0.03 - j * 0.001, when)
        pulse(samples, 2450, 861, 0.025, 0.034, when, True)
    pulse(samples, 830, 660, 0.128, 0.023, 0.338)


def tear(samples):
    pulse(samples, 1189, 3122, 0.25, 0.18, noise=True)
    pulse(samples, 2400, 900, 0.176, 0.125, 0.084, True)
    pulse(samples, 523, 523, 0.60, 0.046, 0.238)
    pulse(samples, 784, 784, 0.57, 0.029, 0.344)


for sound, duration in [(click, 0.125), (feed, 0.48), (tear, 0.94)]:
    buffer = [0.0] * int(RATE * duration)
    sound(buffer)
    with wave.open(str(OUT / (sound.__name__ + ".wav")), "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", "PCM"))
        wav.writeframes(array("h", (round(v * 52000) for v in buffer)).tobytes())
