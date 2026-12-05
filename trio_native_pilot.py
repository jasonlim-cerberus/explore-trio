"""One owner-reviewed E1 generation slice, with no input from agent-writable files."""

import asyncio
from decimal import Decimal, ROUND_UP
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time

KIND = "e1-native-gpu"
MODEL = "Qwen/Qwen2.5-7B-Instruct"
REVISION = "a09a35458c702b33eeacc393d103063234e8bc28"
IMAGE = "vllm/vllm-openai@sha256:6cf9808ca8810fc6c3fd0451c2e7784fb224590d81f7db338e7eaf3c02a33d33"
TASKS = (
    ("aut_brick", "List the single most unusual but genuinely workable use you can think of for a brick, and explain in 2-3 sentences why it works."),
    ("aut_paperclip", "Propose one surprising use for a paperclip that most people would not think of. Explain it in 2-3 sentences."),
)
GPU, CORES, GIB = "L4", 2, 32
TIMEOUT, STARTUP, IDLE = 600, 120, 2
SAMPLES, MAX_TOKENS = 2, 128
ROLE_PYTHON = "/opt/trio/modal-agent-venv/bin/python"
PRICE_NOTE = (
    "Standard Modal Function list rates per second: L4 $0.000206, physical CPU core $0.0000131, "
    "GiB RAM $0.00000222. Estimate includes up to 120s startup, 600s execution and 2s idle "
    "for one container. The execution window includes the public model download. "
    "Registry/image preparation, provider overhead and taxes are excluded. This is a compute estimate."
)
RESULT_NOTE = "The owner job history stores the four E1 generation rows and the Modal function call ID."


def manifest(source):
    return dict(
        kind=KIND, model=MODEL, model_revision=REVISION, image=IMAGE,
        tasks=[dict(id=k, prompt=v) for k, v in TASKS],
        samples_per_task=SAMPLES, max_tokens=MAX_TOKENS, temperature=1.0, seed=0,
        max_model_len=1024, max_containers=1, retries=0, gpu=GPU, cores=CORES, gib=GIB,
        seconds=TIMEOUT, startup_seconds=STARTUP, idle_seconds=IDLE,
        script="Generate two default-condition answers to each of two E1 divergent-thinking tasks on one L4. Public Qwen checkpoint, no API calls to language models, no secrets or persistent volumes.",
        price_note=PRICE_NOTE, result_note=RESULT_NOTE,
        sha256=hashlib.sha256(source).hexdigest(),
    )


def prepare(spec):
    if spec != {"kind": KIND}:
        raise ValueError("The native E1 pilot accepts only its fixed, reviewed configuration.")
    return manifest(Path(__file__).read_bytes())


def revalidate(spec, source=None):
    if source is None:
        source = Path(__file__).read_bytes()
    if json.dumps(spec, sort_keys=True) != json.dumps(manifest(source), sort_keys=True):
        raise ValueError("The native E1 pilot changed. Review a new quote.")
    rate = Decimal(".000206") + CORES * Decimal(".0000131") + GIB * Decimal(".00000222")
    return str((rate * (TIMEOUT + STARTUP + IDLE)).quantize(Decimal(".0001"), rounding=ROUND_UP))


async def _owner_access():
    # This SDK version exposes the effective environment role in EnvironmentList.
    from google.protobuf.empty_pb2 import Empty
    from modal.client import _Client
    from modal.config import config
    from modal_proto import api_pb2 as pb

    # The SDK may default to multiple failover URLs. The request below pins the owner
    # credential to the canonical API origin independently of that setting.
    token = tuple(config.get(k, profile="numbness-modal", use_env=False) for k in ("token_id", "token_secret"))
    if not all(token):
        raise ValueError("Owner credentials unavailable.")
    async with _Client("https://api.modal.com", pb.CLIENT_TYPE_CLIENT, token) as client:
        identity = await client.stub.WorkspaceNameLookup(Empty(), retry=None, timeout=3)
        if identity.username != "numbness-modal":
            raise ValueError("Wrong workspace.")
        envs = await client.stub.EnvironmentList(Empty(), retry=None, timeout=3)
        env = next(e for e in envs.items if e.name == "main")
        await client.stub.AppList(pb.AppListRequest(environment_name="main"), retry=None, timeout=3)
        role = pb.EnvironmentRole.Name(env.effective_role).removeprefix("ENVIRONMENT_ROLE_").lower()
        # A custom role cannot be used to infer app_create; let the owner decide on a real submission.
        eligible = role in ("contributor", "custom") and not env.spend_limit_reached
        detail = f"Owner credential has the {role} role in main and can list apps. "
        if env.spend_limit_reached:
            detail += "The environment spending limit has been reached."
        elif eligible:
            detail += "App creation and L4 availability are checked on approved submission."
        else:
            detail += "This role cannot submit the native pilot."
        return dict(workspace="numbness-modal", environment="main", role=role, ready=eligible, detail=detail)


def preflight():
    try:
        result = subprocess.run([ROLE_PYTHON, str(Path(__file__).resolve()), "--access"], cwd="/",
                                capture_output=True, timeout=12, text=True, check=True)
        return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        return dict(workspace="numbness-modal", environment="main", ready=False,
                    detail="Owner access to numbness-modal / main could not be verified. Get a new quote to retry.")


def generate(deadline):
    """Runs only inside the ephemeral Function. Download a pinned public safetensors checkpoint."""
    import math
    import os
    import signal

    remaining = min(TIMEOUT, math.ceil(deadline - time.time()))
    if remaining <= 0:
        raise TimeoutError("The approved execution window expired.")
    # Modal's input timeout is per attempt; also bound provider-level preemption restarts.
    signal.alarm(remaining)
    os.environ.update(HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
                      VLLM_NO_USAGE_STATS="1", DO_NOT_TRACK="1", VLLM_USE_V1="0")
    from huggingface_hub import snapshot_download
    from vllm import LLM, SamplingParams

    directory = snapshot_download(MODEL, revision=REVISION, token=False,
                                  allow_patterns=["*.json", "*.safetensors", "merges.txt", "vocab.json"])
    engine = LLM(model=directory, tokenizer=directory, load_format="safetensors", trust_remote_code=False,
                 seed=0, dtype="float16", max_model_len=1024, enforce_eager=True, gpu_memory_utilization=0.9)
    params = SamplingParams(n=SAMPLES, temperature=1.0, max_tokens=MAX_TOKENS, seed=0)
    conversations = [[{"role": "user", "content": p}] for _, p in TASKS]
    outputs = engine.chat(conversations, sampling_params=params, use_tqdm=False)
    rows = []
    if len(outputs) != len(TASKS):
        raise RuntimeError("Missing E1 task output.")
    for (task_id, _), result in zip(TASKS, outputs):
        if len(result.outputs) != SAMPLES:
            raise RuntimeError("Missing E1 samples.")
        for i, sample in enumerate(result.outputs):
            rows.append(dict(task_id=task_id, source="model:" + MODEL, model=MODEL, model_revision=REVISION,
                             condition="default", persona=None, sample_idx=i, text=sample.text.strip(),
                             finish_reason=sample.finish_reason, usage={"completion_tokens": len(sample.token_ids)}))
    signal.alarm(0)
    return rows


def run(spec, job_id, client, progress):
    """Submit exactly one ephemeral native Function input. Persist handles before waiting."""
    import modal
    source = Path(__file__).read_bytes()
    revalidate(spec, source)
    app_name = "trio-e1-" + job_id
    app = modal.App(app_name, include_source=False)
    # Mount the same verified bytes displayed in the quote. Disable automatic project mounts.
    with tempfile.TemporaryDirectory() as folder:
        snapshot = Path(folder) / "trio_native_pilot.py"
        snapshot.write_bytes(source)
        image = modal.Image.from_registry(
            IMAGE, setup_dockerfile_commands=["RUN ln -sf /usr/bin/python3 /usr/local/bin/python", "ENTRYPOINT []", "WORKDIR /root"]
        ).add_local_file(snapshot, "/root/trio_native_pilot.py")
        fn = app.function(image=image, gpu=GPU, cpu=(CORES, CORES), memory=(GIB * 1024, GIB * 1024),
                          timeout=TIMEOUT, startup_timeout=STARTUP, max_containers=1, min_containers=0,
                          scaledown_window=IDLE, max_inputs=1, retries=0, restrict_modal_access=True)(generate)
        call_id = None
        finished = False
        try:
            progress("preparing", None, "Preparing ephemeral Modal app " + app_name + ".")
            with app.run(client=client, environment_name="main", detach=False):
                app_id = app.app_id
                deadline = time.time() + STARTUP + TIMEOUT
                progress("starting", app_id, "Submitting one input to " + app_name + ".")
                call = fn.spawn(deadline)
                call_id = call.object_id
                progress("running", call_id, "Generating four E1 samples in Modal app " + app_id + ".")
                try:
                    rows = call.get(timeout=max(0, deadline - time.time()))
                except TimeoutError:
                    call.cancel(terminate_containers=True)
                    progress("timed out", call_id, "Execution window expired. Container cancellation requested.")
                    finished = True
                    return
                progress("completed", call_id, json.dumps(rows, ensure_ascii=False))
                finished = True
        except Exception as exc:
            if finished:
                return
            name = type(exc).__name__
            message = str(exc).lower()
            if "app_create" in message:
                progress("permission denied", call_id, "Modal denied app creation by the owner submitter in numbness-modal/main. Check that submitter’s environment role in Modal. This pilot uses the owner submitter’s Contributor access.")
            elif "permission_denied" in message or "permission denied" in message or name in ("AuthError", "PermissionDeniedError"):
                progress("permission denied", call_id, "Modal denied the owner submitter access during this pilot. Check that credential and the operation in the Modal app logs.")
            elif call_id and isinstance(exc, (modal.exception.RemoteError, modal.exception.ExecutionError)):
                progress("failed", call_id, f"{name} during native generation. Check Modal app {app_name} for its logs.")
            else:
                progress("check Modal", call_id, f"{name}. Check Modal app {app_name} before approving another run.")


if __name__ == "__main__" and sys.argv[1:] == ["--access"]:
    print(json.dumps(asyncio.run(_owner_access())))
