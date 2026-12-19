#!/usr/bin/env python3
"""Exercise the built Engineering container through MCP discovery to its broker."""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", required=True)
    args = parser.parse_args()

    repository = Path(__file__).resolve().parents[2]
    harness_source = repository / "third_party" / "archipelago" / "harness_eng"
    if not (harness_source / "main.py").is_file():
        raise SystemExit("Engineering harness smoke fixture is missing")

    with tempfile.TemporaryDirectory(prefix="threadforge-engineering-smoke-") as temporary:
        task = Path(temporary) / "task"
        output = task / "output"
        output.mkdir(parents=True)
        (task / "LLM_prompt.txt").write_text(
            "Offline startup smoke fixture. Do not modify the candidate.", encoding="utf-8"
        )
        (task / "output_structure.py").write_text("PAYLOAD: dict = {}\n", encoding="utf-8")
        harness_target = task / ".threadforge-agent" / "harness_eng"
        shutil.copytree(harness_source, harness_target)

        bootstrap = (
            "from pathlib import Path; import sys; "
            "Path('/task/output/payload.py').write_text('PAYLOAD = {}' + chr(10)); "
            "sys.argv = ['threadforge-runtime', '--trajectory-id', 'offline-startup-smoke', "
            "'--timeout-seconds', '30', '--max-steps', '1', '--llm-timeout-seconds', '10']; "
            "from threadforge_domains.engineering.container_runtime import main; "
            "raise SystemExit(main())"
        )
        command = [
            "docker", "run", "--rm", "-i", "--network", "none", "--read-only",
            "--user", "65532:65532", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges:true",
            "--mount", f"type=bind,source={task},target=/task,readonly",
            "--tmpfs", "/task/output:rw,noexec,nosuid,size=16m,mode=1777",
            "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m,mode=1777",
            args.image, "python", "-c", bootstrap,
        ]
        process = subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        captured: dict[str, object] = {}

        def answer_first_broker_request() -> None:
            assert process.stdout is not None and process.stdin is not None
            raw = process.stdout.readline()
            captured["raw"] = raw
            try:
                request = json.loads(raw)
                if (request.get("schema_version") != "threadforge.engineering-broker.v1" or
                        request.get("type") != "request" or
                        request.get("operation") != "model.chat.completions"):
                    raise ValueError("invalid model broker request")
                response = {
                    "schema_version": "threadforge.engineering-broker.v1",
                    "type": "response",
                    "id": request["id"],
                    "ok": True,
                    "payload": {
                        "id": "chatcmpl-threadforge-smoke",
                        "object": "chat.completion",
                        "created": 0,
                        "model": "openai/threadforge-local",
                        "choices": [{
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "tool_calls": [{
                                    "id": "call-threadforge-smoke",
                                    "type": "function",
                                    "function": {
                                        "name": "final_answer",
                                        "arguments": json.dumps({
                                            "answer": "offline startup completed",
                                            "status": "completed",
                                        }),
                                    },
                                }],
                            },
                            "finish_reason": "tool_calls",
                        }],
                        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
                    },
                    "error": None,
                }
                process.stdin.write(json.dumps(response, separators=(",", ":")).encode() + b"\n")
                process.stdin.flush()
            except Exception as error:  # surfaced to the parent as a smoke failure
                captured["error"] = str(error)
            finally:
                process.stdin.close()

        broker_thread = threading.Thread(target=answer_first_broker_request, daemon=True)
        broker_thread.start()
        try:
            returncode = process.wait(timeout=50)
        except subprocess.TimeoutExpired:
            process.kill()
            returncode = process.wait()
            captured["timeout"] = True
        broker_thread.join(timeout=5)
        assert process.stdout is not None and process.stderr is not None
        stdout = captured.get("raw", b"") + process.stdout.read()
        stderr = process.stderr.read().decode("utf-8", errors="replace")

    if captured.get("timeout") or captured.get("error"):
        raise SystemExit(
            "Engineering runtime broker interaction failed; "
            f"exit={returncode}, error={captured.get('error')!r}, stderr={stderr[-1500:]!r}"
        )
    try:
        frame = json.loads(stdout)
    except json.JSONDecodeError:
        raise SystemExit(
            "Engineering runtime did not reach the broker boundary; "
            f"exit={returncode}, stdout={stdout[:500]!r}, stderr={stderr[-1500:]!r}"
        ) from None

    if (returncode != 0 or frame.get("schema_version") != "threadforge.engineering-broker.v1" or
            frame.get("type") != "request" or frame.get("operation") != "model.chat.completions"):
        raise SystemExit(
            "Engineering runtime emitted an unexpected broker frame; "
            f"exit={returncode}, frame={frame!r}, stderr={stderr[-1500:]!r}"
        )
    forbidden = (
        "Failed to fetch remote model cost map",
        "Falling back to local backup",
        "ListToolsResult' object has no attribute 'next_cursor'",
        "Tool' object has no attribute 'input_schema'",
    )
    if any(marker in stderr for marker in forbidden):
        raise SystemExit(f"Engineering runtime startup compatibility failure: {stderr[-1500:]!r}")

    if "Loaded 7 MCP tools" not in stderr or "offline startup completed" not in stderr:
        raise SystemExit(f"Engineering runtime did not complete its synthetic task: {stderr[-1500:]!r}")

    print("Engineering runtime startup smoke passed: MCP tools loaded and synthetic task completed offline.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
