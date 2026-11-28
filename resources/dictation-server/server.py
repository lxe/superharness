#!/usr/bin/env python3
"""Superharness built-in dictation server (distilled from Yap Yap).

Exposes an OpenAI-compatible speech-to-text API bound to loopback:
  - GET  /health
  - GET  /v1/models
  - POST /v1/audio/transcriptions

Supports whisper.cpp (via pywhispercpp: NVIDIA CUDA, Apple Metal, and CPU)
and OpenVINO GenAI (Intel Arc / Iris Xe / Core Ultra GPUs & NPUs).
"""
from __future__ import annotations

import argparse
import hmac
import io
import json
import logging
import os
import socket
import subprocess
import sys
import threading
import time
import wave
from pathlib import Path
from typing import Protocol

import numpy as np
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse
from starlette.routing import Route

SAMPLE_RATE = 16000
log = logging.getLogger("superharness.dictation")


def emit_event(payload: dict) -> None:
    """Write a single-line JSON lifecycle event to stdout for Electron main."""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class BadAudio(ValueError):
    pass


def trailing_pad_seconds(duration: float, pad: float = 2.0, window: float = 30.0) -> float:
    """Append trailing silence so Whisper does not clip the last word, without crossing a 30s window."""
    position = duration % window
    if duration > 0 and position + pad > window:
        return window - position
    return pad


def decode_audio(data: bytes) -> np.ndarray:
    """Decode audio upload to 16 kHz mono float32 (fast WAV path, ffmpeg fallback for m4a/webm/ogg/mp3)."""
    try:
        with wave.open(io.BytesIO(data)) as wav:
            if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (SAMPLE_RATE, 1, 2):
                pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16)
                return pcm.astype(np.float32) / 32768.0
    except (wave.Error, EOFError):
        pass

    try:
        result = subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-loglevel",
                "error",
                "-i",
                "pipe:0",
                "-f",
                "f32le",
                "-ac",
                "1",
                "-ar",
                str(SAMPLE_RATE),
                "pipe:1",
            ],
            input=data,
            capture_output=True,
            timeout=120,
            check=True,
        )
    except FileNotFoundError:
        raise BadAudio("Send 16 kHz mono WAV, or install ffmpeg for m4a/webm/ogg decoding")
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        raise BadAudio("Could not decode audio payload")
    return np.frombuffer(result.stdout, dtype=np.float32)


def with_trailing_silence(audio: np.ndarray) -> np.ndarray:
    pad = trailing_pad_seconds(len(audio) / SAMPLE_RATE)
    return np.concatenate([audio, np.zeros(int(pad * SAMPLE_RATE), dtype=np.float32)])


class Engine(Protocol):
    model: str
    engine_name: str
    device_name: str

    def transcribe(
        self,
        audio: np.ndarray,
        *,
        language: str | None = None,
        prompt: str | None = None,
    ) -> str: ...


class WhisperCppEngine:
    """Whisper through whisper.cpp (pywhispercpp) for CUDA, Metal, and CPU."""

    def __init__(self, model_ref: str, display_name: str, device: str, threads: int | None = None):
        from pywhispercpp.model import Model

        self.model = display_name
        self.engine_name = "whispercpp"
        self.device_name = device
        n_threads = threads or max(1, min(os.cpu_count() or 4, 16))
        log.info("loading whisper.cpp model %s (device=%s, threads=%d)", model_ref, device, n_threads)
        self._model = Model(
            model_ref,
            n_threads=n_threads,
            print_progress=False,
            print_realtime=False,
        )
        self._lock = threading.Lock()

    def transcribe(self, audio: np.ndarray, *, language: str | None = None, prompt: str | None = None) -> str:
        params: dict = {"language": language or "auto"}
        if prompt:
            params["initial_prompt"] = prompt
        with self._lock:
            segments = self._model.transcribe(audio, **params)
        return " ".join(segment.text.strip() for segment in segments).strip()


class OpenVINOEngine:
    """Whisper through OpenVINO GenAI for Intel GPUs, NPUs, and CPUs."""

    def __init__(self, model_ref: str, display_name: str, device: str = "GPU", cache_dir: str | None = None):
        import openvino_genai

        self.model = display_name
        self.engine_name = "openvino"
        self.device_name = device
        path = Path(model_ref).expanduser()
        if not path.is_dir():
            from huggingface_hub import snapshot_download

            emit_event({"event": "status", "message": f"Downloading OpenVINO model {model_ref}..."})
            path = Path(snapshot_download(model_ref, cache_dir=cache_dir))
        log.info("loading OpenVINO model %s on %s", path, device)
        self._pipe = openvino_genai.WhisperPipeline(str(path), device)
        self._lock = threading.Lock()

    def transcribe(self, audio: np.ndarray, *, language: str | None = None, prompt: str | None = None) -> str:
        config = self._pipe.get_generation_config()
        config.task = "transcribe"
        if language:
            config.language = f"<|{language}|>"
        if prompt:
            config.initial_prompt = prompt
        with self._lock:
            result = self._pipe.generate(audio.tolist(), config)
        return result.texts[0].strip()


def create_app(engine: Engine, token: str | None = None) -> Starlette:
    def authorized(request: Request) -> bool:
        if not token:
            return True
        header = request.headers.get("authorization", "")
        return hmac.compare_digest(header.encode(), f"Bearer {token}".encode())

    async def health(request: Request):
        return JSONResponse(
            {
                "status": "ok",
                "model": engine.model,
                "engine": engine.engine_name,
                "device": engine.device_name,
            }
        )

    async def models(request: Request):
        if not authorized(request):
            return JSONResponse({"error": "missing or wrong API token"}, status_code=401)
        return JSONResponse({"object": "list", "data": [{"id": engine.model, "object": "model"}]})

    async def transcriptions(request: Request):
        if not authorized(request):
            return JSONResponse({"error": "missing or wrong API token"}, status_code=401)
        form = await request.form()
        upload = form.get("file")
        if upload is None or isinstance(upload, str):
            return JSONResponse({"error": "multipart field 'file' is required"}, status_code=400)
        try:
            audio = decode_audio(await upload.read())
        except BadAudio as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)

        audio_seconds = len(audio) / SAMPLE_RATE
        language = (str(form.get("language") or "")).strip() or None
        prompt = (str(form.get("prompt") or "")).strip() or None
        response_format = str(form.get("response_format") or "json")
        audio = with_trailing_silence(audio)

        start = time.perf_counter()
        text = await run_in_threadpool(engine.transcribe, audio, language=language, prompt=prompt)
        log.info("transcribed %.1fs in %.0fms", audio_seconds, 1000 * (time.perf_counter() - start))
        if response_format == "text":
            return PlainTextResponse(text)
        return JSONResponse({"text": text})

    return Starlette(
        routes=[
            Route("/health", health),
            Route("/v1/models", models),
            Route("/v1/audio/transcriptions", transcriptions, methods=["POST"]),
        ]
    )


def pick_port(host: str, requested_port: int) -> int:
    if requested_port > 0:
        return requested_port
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind((host, 0))
        return int(s.getsockname()[1])


def _enable_parent_death_signal() -> None:
    """On Linux, ask the kernel to send SIGTERM if the Electron parent dies unexpectedly."""
    if sys.platform != "linux":
        return
    try:
        import ctypes
        import signal

        PR_SET_PDEATHSIG = 1
        libc = ctypes.CDLL("libc.so.6")
        libc.prctl(PR_SET_PDEATHSIG, signal.SIGTERM)
    except Exception:
        pass


def main(argv: list[str] | None = None) -> None:
    _enable_parent_death_signal()
    parser = argparse.ArgumentParser(description="Superharness built-in dictation server")
    parser.add_argument("--engine", default="whispercpp", choices=["whispercpp", "openvino"])
    parser.add_argument("--model-path", required=True, help="Local ggml .bin file or OpenVINO model dir / HF repo")
    parser.add_argument("--model-name", default="", help="Display/API model ID")
    parser.add_argument("--device", default="CPU", help="Accelerator label (CUDA, Metal, GPU, CPU)")
    parser.add_argument("--threads", type=int, default=0)
    parser.add_argument("--cache-dir", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", stream=sys.stderr)
    token = os.environ.get("SH_DICTATION_TOKEN") or None
    display_name = args.model_name or Path(args.model_path).stem

    try:
        emit_event({"event": "status", "message": f"Loading {display_name} ({args.device})..."})
        if args.engine == "openvino":
            engine: Engine = OpenVINOEngine(
                args.model_path,
                display_name=display_name,
                device=args.device or "GPU",
                cache_dir=args.cache_dir,
            )
        else:
            engine = WhisperCppEngine(
                args.model_path,
                display_name=display_name,
                device=args.device or "CPU",
                threads=args.threads or None,
            )

        emit_event({"event": "status", "message": "Warming up Whisper engine..."})
        t0 = time.perf_counter()
        engine.transcribe(np.zeros(SAMPLE_RATE, dtype=np.float32))
        log.info("warm-up done in %.0fms", 1000 * (time.perf_counter() - t0))

        port = pick_port(args.host, args.port)
        app = create_app(engine, token)

        import uvicorn

        config = uvicorn.Config(app, host=args.host, port=port, log_level="warning")
        server = uvicorn.Server(config)

        # Emit ready only after the socket is actually bound and accepting requests.
        orig_startup = server.startup

        async def _startup(sockets=None):
            await orig_startup(sockets=sockets)
            emit_event(
                {
                    "event": "ready",
                    "host": args.host,
                    "port": port,
                    "model": engine.model,
                    "engine": engine.engine_name,
                    "device": engine.device_name,
                }
            )

        server.startup = _startup  # type: ignore[method-assign]
        server.run()
    except Exception as exc:
        emit_event({"event": "error", "message": str(exc)})
        raise


if __name__ == "__main__":
    main()
