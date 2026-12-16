# Real audio fixtures (compressed formats)

`mono_aac.m4a` and `stereo_aac.m4a` are short synthetic AAC fixtures. They
exercise MP4 channel layouts during stream probing and refills.

The fixtures use the same synthetic signals as this FFmpeg command pattern:

```powershell
ffmpeg.exe -f lavfi -i "sine=frequency=440:sample_rate=44100:duration=1" -ac 1 -c:a aac -profile:a aac_low -b:a 64k mono_aac.m4a
```

The WAV-based decode tests generate their own fixtures and need nothing here.
To also exercise the **real symphonia code paths for compressed formats**, drop a
few short (1–3 s is plenty) real audio files into this folder:

| Extension | Codec exercised            |
|-----------|----------------------------|
| `.flac`   | FLAC                       |
| `.mp3`    | MP3 (MPEG-1 Layer III)     |
| `.ogg`    | Vorbis in Ogg              |
| `.m4a`    | AAC in MP4/ISO-BMFF        |

The filename does not matter — the tests pick the first file with each
extension. Any of these missing → its test is **skipped** (printed to stderr),
never failed, so the suite stays green without them.

Other compressed files are intentionally **not committed** (see `.gitignore`)
and remain available for local testing.
