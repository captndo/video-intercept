"""Helpers for exercising the real native host with generated media and bytes."""

import http.client
import json
import os
import select
import struct
import subprocess
import time
import uuid
from pathlib import Path
from urllib.parse import urlsplit

ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
PART = 1024 * 1024


class Host:
    def __init__(self, binary, root, *, preexec_fn=None):
        self.data = root / "video-intercept"
        self.process = subprocess.Popen(
            [binary, ORIGIN + "/"], bufsize=0, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, env={**os.environ, "XDG_DATA_HOME": str(root)}, preexec_fn=preexec_fn,
        )
        self.request_id = 0

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        self.process.stdin.close()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=5)
        self.process.stdout.close()
        stderr = self.process.stderr.read().decode(errors="replace")
        self.process.stderr.close()
        if exc_type is None and self.process.returncode:
            raise RuntimeError(f"Native host exited with {self.process.returncode}: {stderr}")

    def read_exact(self, length):
        data = bytearray()
        deadline = time.monotonic() + 15
        while len(data) < length:
            if not select.select([self.process.stdout], [], [], max(0, deadline - time.monotonic()))[0]:
                raise TimeoutError("Timed out reading native host")
            piece = self.process.stdout.read(length - len(data))
            if not piece:
                raise RuntimeError("Unexpected EOF from native host")
            data.extend(piece)
        return data

    def request(self, kind, **fields):
        self.request_id += 1
        data = json.dumps({"v": 1, "type": kind, "request_id": str(self.request_id), **fields}).encode()
        self.process.stdin.write(struct.pack("=I", len(data)) + data)
        while True:
            size, = struct.unpack("=I", self.read_exact(4))
            assert 0 < size <= 64 * 1024
            response = json.loads(self.read_exact(size))
            if response.get("request_id") == str(self.request_id):
                return response

    def hello(self):
        return self.request("hello", supported_versions=[1])

    def create(self, output, format_="ts", keep=False, output_name=None):
        job_id = str(uuid.uuid4())
        response = self.request(
            "create_job", job_id=job_id, format=format_, title="Generated / test",
            destination={"mode": "configured_directory", "directory": str(output)}, keep_sources=keep,
            output_name=output_name,
        )
        assert response["type"] == "job_created", response
        return response

    def wait(self, job_id, *phases, timeout=15, interval=0.03):
        deadline = time.monotonic() + timeout
        while True:
            status = self.request("get_status", job_id=job_id)
            if status.get("phase") in phases:
                return status
            if time.monotonic() >= deadline:
                raise AssertionError(f"Expected {phases}, got {status}")
            time.sleep(interval)


def connection(job):
    address = urlsplit(job["endpoint"])
    assert address.hostname == "127.0.0.1"
    return http.client.HTTPConnection(address.hostname, address.port, timeout=15)


def upload(job, track, offset, data, conn=None, headers=None, method="PUT"):
    own_connection = conn is None
    if own_connection:
        conn = connection(job)
    try:
        conn.request(method, f"/v1/jobs/{job['job_id']}/tracks/{track}?offset={offset}", body=data, headers={
            "Content-Type": "application/octet-stream", "Authorization": "Bearer " + job["session_secret"],
            **(headers or {}),
        })
        reply = conn.getresponse()
        return reply.status, reply.read()
    finally:
        if own_connection:
            conn.close()


def config(root, ffmpeg, ffprobe=None):
    data = root / "video-intercept"
    data.mkdir(mode=0o700, exist_ok=True)
    (data / "config.json").write_text(json.dumps({"ffmpeg": str(ffmpeg), "ffprobe": ffprobe}))


def binary_path(value):
    return str(Path(value).resolve(strict=True))
