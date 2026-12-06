"""Native framing, HTTP, recovery and local FFmpeg integration on Linux."""

import argparse
import json
import os
import resource
import shutil
import signal
import subprocess
import tempfile
import time
from contextlib import closing
from pathlib import Path

from hybrid_host import Host, ORIGIN, binary_path, config, connection, upload


def make_fixtures(directory):
    def generate(*args):
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", *args], cwd=directory, check=True)

    video = ["-f", "lavfi", "-i", "testsrc2=size=128x72:rate=12"]
    audio = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"]
    encoder = ["-c:v", "libx264", "-preset", "ultrafast", "-threads", "1"]
    generate(*video, *audio, "-t", "1", *encoder, "-c:a", "aac", "fixture.ts")
    generate(*video, "-t", "1", *encoder, "-movflags", "+frag_keyframe+empty_moov", "fixture-video.mp4")
    generate(*audio, "-t", "1", "-c:a", "aac", "-movflags", "+frag_keyframe+empty_moov", "fixture-audio.mp4")
    generate(*video, "-t", "1", *encoder, "video-only.ts")
    return directory / "fixture.ts", directory / "fixture-video.mp4", directory / "fixture-audio.mp4"


def assert_mp4(path, audio=True):
    probe = subprocess.check_output(["ffprobe", "-v", "error", "-show_entries",
                                     "stream=codec_type:format=duration", "-of", "json", str(path)])
    info = json.loads(probe)
    assert [track["codec_type"] for track in info["streams"]] == (["video", "audio"] if audio else ["video"]), info
    assert float(info["format"]["duration"]) > 0.5, info


def assert_closed(job):
    with closing(connection(job)) as conn:
        try:
            conn.connect()
        except ConnectionRefusedError:
            return
    raise AssertionError("Terminal native job still had a listener")


def put_track(job, track, path):
    data = path.read_bytes()
    reply, ack = upload(job, track, 0, data)
    assert reply == 200 and json.loads(ack)["next_offset"] == len(data), (reply, ack)
    return len(data)


def test_native(binary, base, output, fixtures):
    ts, video, audio = fixtures
    with Host(binary, base) as host:
        assert host.request("hello", v=2, supported_versions=[2])["error"]["code"] == "VERSION_MISMATCH"
        capabilities = host.hello()["capabilities"]
        assert capabilities["ffmpeg"] is True and capabilities["output_names"] is True
        assert host.request("ping")["type"] == "pong"
        for invalid_name in ("../escape.mp4", "/absolute.mp4", "folder\\escape", ".mp4", "x" * 201):
            rejected = host.request(
                "create_job", job_id="00000000-0000-0000-0000-000000000001",
                title="Invalid filename", format="ts", output_name=invalid_name,
                destination={"mode": "configured_directory", "directory": str(output)},
            )
            assert rejected["error"]["code"] == "INVALID_OUTPUT_NAME", rejected
        blocked = base / "unwritable"
        blocked.mkdir(mode=0o500)
        if os.geteuid() != 0:
            response = host.request(
                "create_job", job_id="00000000-0000-0000-0000-000000000001",
                title="Unwritable destination", format="ts",
                destination={"mode": "configured_directory", "directory": str(blocked)},
            )
            assert response["error"]["code"] == "INVALID_DESTINATION", response
        blocked.chmod(0o700)
        sample = host.create(output, "cmaf")
        sample_id = sample["job_id"]
        wrong_job = {**sample, "job_id": "00000000-0000-0000-0000-000000000001"}
        assert upload(sample, "video", 0, b"a", headers={"Authorization": ""})[0] == 401
        assert upload(sample, "video", 0, b"a", headers={"Authorization": "Bearer " + "0" * 64})[0] == 403
        assert upload(sample, "video", 0, b"", headers={
            "Origin": ORIGIN, "Access-Control-Request-Method": "PUT",
        }, method="OPTIONS")[0] == 204
        assert upload(sample, "video", 0, b"a", headers={"Host": "invalid.local"})[0] == 403
        assert upload(sample, "video", 0, b"a", headers={"Origin": "https://example.test"})[0] == 403
        assert upload(wrong_job, "video", 0, b"a")[0] == 404
        assert upload(sample, "input", 0, b"a")[0] == 404
        assert upload(sample, "video", 0, b"", headers={"Content-Length": str(sample["max_chunk_bytes"] + 1)})[0] == 413
        assert upload(sample, "video", 1, b"a")[0] == 409
        code, ack = upload(sample, "video", 0, b"abc", headers={"Origin": ORIGIN})
        assert code == 200 and json.loads(ack)["next_offset"] == 3
        assert host.request("get_status", job_id=sample_id)["committed"]["video"] == 3
        assert upload(sample, "video", 0, b"abc")[0] == 200
        assert upload(sample, "video", 0, b"d")[0] == 409
        assert upload(sample, "audio", 0, b"def")[0] == 200
        source = host.data / "jobs" / sample_id
        assert sample["session_secret"] not in (source / "job.json").read_text()
        assert (source / "video.mp4").read_bytes() == b"abc"
        assert (source / "audio.mp4").read_bytes() == b"def"
        assert host.request("finalize_job", job_id=sample_id, track_bytes={"video": 4, "audio": 3})["type"] == "finalize_accepted"
        failed = host.wait(sample_id, "failed")
        assert failed["error"]["code"] == "TRACK_INCOMPLETE" and not failed["can_retry"]
        assert (source / "video.mp4").read_bytes() == b"abc"
        assert_closed(sample)
        assert host.request("cleanup_job", job_id=sample_id)["type"] == "cleanup_confirmed"
        assert not source.exists()

        job = host.create(output)
        assert upload(job, "input", 0, b"partial")[0] == 200
        host.request("cancel_job", job_id=job["job_id"])
        assert host.wait(job["job_id"], "cancelled")["output_path"] is None
        assert_closed(job)

        first_output = None
        for fmt, tracks, has_audio, output_name, expected_name in [
            ("cmaf", {"video": video, "audio": audio}, True, "Lesson", "Lesson.mp4"),
            ("ts", {"input": ts}, True, "Lesson.MP4", "Lesson (2).mp4"),
            ("ts", {"input": ts.with_name("video-only.ts")}, False, None, "Generated _ test.mp4"),
        ]:
            job = host.create(output, fmt, keep=fmt == "cmaf", output_name=output_name)
            sizes = {track: put_track(job, track, path) for track, path in tracks.items()}
            assert host.request("finalize_job", job_id=job["job_id"], track_bytes=sizes)["type"] == "finalize_accepted"
            status = host.wait(job["job_id"], "completed", "failed")
            assert status["phase"] == "completed", status
            assert_closed(job)
            assert_mp4(status["output_path"], has_audio)
            assert Path(status["output_path"]) == output / expected_name, status
            if first_output is None:
                first_output = (output / "Lesson.mp4").read_bytes()
            else:
                assert (output / "Lesson.mp4").read_bytes() == first_output

        job = host.create(output)
        assert upload(job, "input", 0, b"corrupt media payload")[0] == 200
        host.request("finalize_job", job_id=job["job_id"], track_bytes={"input": 21})
        invalid = host.wait(job["job_id"], "failed")
        assert invalid["error"]["code"] == "CONVERSION_FAILED" and invalid["can_retry"]
        assert (host.data / "jobs" / job["job_id"] / "input.ts").exists()
        assert_closed(job)

        retry_dir = output / "retry"
        retry_dir.mkdir()
        job = host.create(retry_dir, output_name="Retry fixture")
        size = put_track(job, "input", ts)
        manifest_path = host.data / "jobs" / job["job_id"] / "job.json"
        destination = Path(json.loads(manifest_path.read_text())["output_path"])
        # The destination becomes unavailable after the browser has uploaded the source.
        retry_dir.rmdir()
        host.request("finalize_job", job_id=job["job_id"], track_bytes={"input": size})
        failed = host.wait(job["job_id"], "failed")
        assert failed["can_retry"], failed
        retry_dir.mkdir()

    with Host(binary, base) as host:
        host.hello()
        assert host.request("retry_processing", job_id=job["job_id"])["type"] == "retry_accepted"
        retried = host.wait(job["job_id"], "completed", "failed")
        assert retried["phase"] == "completed", retried
        assert Path(retried["output_path"]) == destination
        assert_mp4(retried["output_path"])

    # Recover a publication checkpoint written by a host predating optional filenames.
    checkpoint = json.loads(manifest_path.read_text())
    checkpoint["phase"] = "processing"
    checkpoint.pop("output_stem")
    manifest_path.write_text(json.dumps(checkpoint))
    with Host(binary, base) as host:
        host.hello()
        assert host.wait(job["job_id"], "completed")["output_path"] == str(destination)
        job = host.create(output)
        upload(job, "input", 0, b"interrupted")
        interrupted_id = job["job_id"]
    assert_closed(job)
    with Host(binary, base) as host:
        host.hello()
        interrupted = host.wait(interrupted_id, "failed")
        assert interrupted["error"]["code"] == "INTERRUPTED" and not interrupted["can_retry"]
        assert interrupted["committed"]["input"] == len(b"interrupted")

    assert not list(output.glob("*.part"))
    assert len(list(output.rglob("*.mp4"))) == 4


def test_failures(binary, base, output, ts):
    config(base, "/missing/ffmpeg")
    with Host(binary, base) as host:
        assert host.hello()["capabilities"]["ffmpeg"] is False
        assert host.request("create_job", job_id="00000000-0000-0000-0000-000000000001")["error"]["code"] == "FFMPEG_NOT_FOUND"
    slow = base / "slow-ffmpeg"
    marker = base / "ffmpeg-running"
    slow.write_text(f'#!/bin/sh\nif [ "$1" = "-version" ]; then exit 0; fi\ntouch "{marker}"\nexec sleep 60\n')
    slow.chmod(0o700)
    config(base, slow)
    with Host(binary, base) as host:
        host.hello()
        job = host.create(output)
        size = put_track(job, "input", ts)
        host.request("finalize_job", job_id=job["job_id"], track_bytes={"input": size})
        host.wait(job["job_id"], "processing")
        for _ in range(100):
            if marker.exists():
                break
            time.sleep(0.02)
        assert marker.exists()
        assert (host.data / "jobs" / job["job_id"] / "input.ts").stat().st_size == size
        host.request("cancel_job", job_id=job["job_id"])
        assert host.wait(job["job_id"], "cancelled")["output_path"] is None
        assert_closed(job)
    config(base, shutil.which("ffmpeg"))

    def limit_file_size():
        signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
        resource.setrlimit(resource.RLIMIT_FSIZE, (8192, 8192))

    with Host(binary, base, preexec_fn=limit_file_size) as host:
        host.hello()
        job = host.create(output)
        assert upload(job, "input", 0, b"x" * 16_384)[0] == 500
        status = host.wait(job["job_id"], "failed")
        assert status["committed"]["input"] == 0
        assert (host.data / "jobs" / job["job_id"] / "input.ts").stat().st_size == 0
        assert_closed(job)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path, help="directory containing both built binaries")
    parser.add_argument("--idle", action="store_true", help="also verify the real two-minute loopback idle timeout")
    args = parser.parse_args()
    native = binary_path(args.bin / "mp4walker-native")
    cli = binary_path(args.bin / "mp4walker")
    with tempfile.TemporaryDirectory(prefix="video-intercept-test-") as work:
        root = Path(work)
        output = root / "output"
        output.mkdir()
        fixtures = root / "fixtures"
        fixtures.mkdir()
        paths = make_fixtures(fixtures)
        test_native(native, root, output, paths)
        test_failures(native, root, output, paths[0])
        env = {**os.environ, "XDG_DATA_HOME": str(root)}
        for _ in range(2):
            subprocess.run([cli, str(fixtures)], env=env, check=True)
            assert_mp4(fixtures / "fixture.merged.mp4")
            assert_mp4(fixtures / "fixture.remuxed.mp4")
        assert all(path.exists() for path in paths)
        if args.idle:
            with Host(native, root) as host:
                host.hello()
                job = host.create(output)
                status = host.wait(job["job_id"], "failed", timeout=130, interval=1)
                assert status["error"]["code"] == "UPLOAD_IDLE", status
                assert_closed(job)
            print("Native loopback idle timeout closed the listener.")
    print("Native integration, recovery, cancellation, rollback and CLI reruns passed.")


if __name__ == "__main__":
    main()
