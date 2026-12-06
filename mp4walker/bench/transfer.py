"""Measure the native disk sink and a test-only loopback discard baseline on Linux."""

import argparse
import hashlib
import itertools
import json
import os
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))
from hybrid_host import Host, binary_path, connection, upload

MIB = 1024 * 1024
TRACK_FILES = {"input": "input.ts", "video": "video.mp4", "audio": "audio.mp4"}


def discard_server():
    tracks = {name: [0, hashlib.sha256()] for name in TRACK_FILES}

    class Discard(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def setup(self):
            super().setup()
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

        def log_message(self, *_):
            pass

        def do_PUT(self):
            path = urlsplit(self.path)
            track = path.path.rsplit("/", 1)[-1]
            length = int(self.headers["Content-Length"])
            offset = int(parse_qs(path.query)["offset"][0])
            state = tracks[track]
            if not 0 < length <= 4 * MIB or offset != state[0]:
                self.send_error(400)
                return
            data = self.rfile.read(length)
            state[0] += len(data)
            state[1].update(data)
            body = json.dumps({"next_offset": state[0], "sha256": state[1].hexdigest()}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Discard) as server:
        print(server.server_port, flush=True)
        server.serve_forever()


def process_metrics(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    cpu_ms = 1000 * (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")
    status = Path(f"/proc/{pid}/status").read_text()
    peak = next(int(line.split()[1]) for line in status.splitlines() if line.startswith("VmHWM:"))
    return cpu_ms, peak


def transfer(job, track, size, chunk_size):
    chunk = bytearray(hashlib.shake_256(track.encode()).digest(chunk_size))
    digest = hashlib.sha256()
    timings = []
    with closing(connection(job)) as client:
        client.connect()
        client.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        for offset in range(0, size, chunk_size):
            length = min(chunk_size, size - offset)
            chunk[:8] = offset.to_bytes(8, "little")
            data = memoryview(chunk)[:length]
            digest.update(data)
            start = time.perf_counter()
            status, body = upload(job, track, offset, data, conn=client)
            timings.append(1000 * (time.perf_counter() - start))
            ack = json.loads(body)
            assert status == 200 and ack["next_offset"] == offset + length, (status, ack)
    return timings, digest.hexdigest(), ack.get("sha256")


def measure(job, pid, total, chunk, track_count):
    before, _ = process_metrics(pid)
    start = time.perf_counter()
    with ThreadPoolExecutor(track_count) as pool:
        results = list(pool.map(lambda track: transfer(job, track, total // track_count, chunk), job["tracks"]))
    elapsed = time.perf_counter() - start
    after, max_kib = process_metrics(pid)
    times = sorted(itertools.chain.from_iterable(result[0] for result in results))
    return {
        "wall_s": elapsed, "mbps": total / elapsed / 1e6, "cpu_ms": after - before, "peak_kib": max_kib,
        "ack_p50_ms": statistics.median(times), "ack_p95_ms": times[int(0.95 * (len(times) - 1))],
    }, results


@contextmanager
def discard_process(track_count):
    with subprocess.Popen([sys.executable, "-B", __file__, "--discard-server"], stdout=subprocess.PIPE, text=True) as server:
        try:
            port = int(server.stdout.readline())
            yield {
                "job_id": "benchmark", "endpoint": f"http://127.0.0.1:{port}", "session_secret": "local-benchmark",
                "tracks": ["input"] if track_count == 1 else ["video", "audio"],
            }, server.pid
        finally:
            server.terminate()


def run_case(sink, binary, root, size, chunk, count):
    if sink == "discard":
        with discard_process(count) as (job, pid):
            metrics, results = measure(job, pid, size, chunk, count)
            assert all(expected == actual for _, expected, actual in results)
            return metrics
    with tempfile.TemporaryDirectory(dir=root, prefix="transfer-") as directory:
        work = Path(directory)
        with Host(binary, work) as host:
            host.hello()
            job = host.create(work, "ts" if count == 1 else "cmaf")
            metrics, results = measure(job, host.process.pid, size, chunk, count)
            start = time.perf_counter()
            job_dir = host.data / "jobs" / job["job_id"]
            for track in job["tracks"]:
                with (job_dir / TRACK_FILES[track]).open("r+b") as source:
                    os.fsync(source.fileno())
            metrics["sync_ms"] = 1000 * (time.perf_counter() - start)
            for track, (_, expected, _) in zip(job["tracks"], results):
                with (job_dir / TRACK_FILES[track]).open("rb") as source:
                    assert hashlib.file_digest(source, "sha256").hexdigest() == expected
            host.request("cancel_job", job_id=job["job_id"])
            host.wait(job["job_id"], "cancelled")
            return metrics


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="mp4walker/target/release/mp4walker-native")
    parser.add_argument("--work-dir", type=Path, default=Path("mp4walker/target"))
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--sink", choices=["disk", "discard"], help="run a single sink")
    parser.add_argument("--quick", action="store_true")
    parser.add_argument("--json", type=Path, help="write raw results to this path")
    parser.add_argument("--discard-server", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.discard_server:
        discard_server()
        return
    if not sys.platform.startswith("linux") or args.repeats < 1:
        parser.error("Linux and a positive repeat count are required")
    binary = binary_path(args.host)
    args.work_dir.mkdir(exist_ok=True, parents=True)
    sizes = [64] if args.quick else [64, 256, 1024]
    chunks = [1024] if args.quick else [64, 256, 1024, 4096]
    records = []
    sinks = [args.sink] if args.sink else ["disk", "discard"]
    for sink, mib, kib, count in itertools.product(sinks, sizes, chunks, [1, 2]):
        samples = [run_case(sink, binary, args.work_dir.resolve(), mib * MIB, kib * 1024, count) for _ in range(args.repeats)]
        rates = [sample["mbps"] for sample in samples]
        median = {key: statistics.median(sample[key] for sample in samples) for key in samples[0]}
        records.append({"sink":sink, "mib":mib, "chunk_kib":kib, "tracks":count, "samples":samples, "median":median})
        print(f"{sink:7} {mib:4} MiB {kib:4} KiB {count} track(s) "
              f"{median['mbps']:7.1f} MB/s ({min(rates):.1f}–{max(rates):.1f}) "
              f"p50/p95 {median['ack_p50_ms']:.2f}/{median['ack_p95_ms']:.2f} ms "
              f"CPU {median['cpu_ms']:.0f} ms peak {median['peak_kib'] / 1024:.1f} MiB "
              f"sync {median.get('sync_ms', 0):.0f} ms", flush=True)
        if args.json:
            args.json.write_text(json.dumps(records, indent=2) + "\n")


if __name__ == "__main__":
    main()
