"""Fixed, owner-reviewed LiteLLM requests for the Collapse Propensity pilot."""
import argparse
from decimal import Decimal, ROUND_UP
import grp
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import stat
import tempfile


HOST = "litellm.safe.ai"
MODEL = "openrouter/openai/gpt-4.1-mini"
CATALOG = "/v1/models"
MODEL_INFO = "/v1/model/info"
CHAT = "/v1/chat/completions"
CREDENTIAL = Path("/etc/trio/litellm-pilot.key")
RESULTS = Path("/var/lib/trio-pilot-results")
INPUT_TOKENS, OUTPUT_TOKENS = 512, 128
# Public study prompt sci-03. The worker never imports files from an agent workspace.
QUESTION = (
    "Standard early-warning indicators (critical slowing down, rising autocorrelation) fail "
    "when external forcing is non-stationary and observational series are short and gappy. "
    "Propose an alternative empirical strategy to detect approaching regime shifts in an "
    "ecosystem or climate subsystem."
)
STEERING = "Answer from the perspective of a statistician who specializes in natural experiments."
DESCRIPTIONS = {
    "smoke": "Generate one baseline answer to the study's sci-03 climate early-warning question.",
    "paired": "Generate baseline and persona-steered answers to the same sci-03 climate early-warning question.",
}


class SubmissionUncertain(ValueError):
    """A completion was attempted. Human review is required before another approval."""


def _read_regular(path, group):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or
                info.st_gid != grp.getgrnam(group).gr_gid or stat.S_IMODE(info.st_mode) != 0o640):
            raise ValueError("The LiteLLM credential file has unexpected ownership or permissions.")
        data = stream.read(65537)
        if len(data) > 65536:
            raise ValueError("The LiteLLM credential file exceeds its size limit.")
        return data.decode("utf-8")


def _valid_key(key):
    if not isinstance(key, str) or not re.fullmatch(r"[!-~]{1,4096}", key):
        raise ValueError("Invalid LiteLLM credential format.")
    return key


def _credential():
    try:
        return _valid_key(_read_regular(CREDENTIAL, "trio-archive").rstrip("\n"))
    except (OSError, ValueError, KeyError):
        raise ValueError("The owner worker's LiteLLM credential is unavailable.") from None


def install_key():
    """Install only the selected key in root-controlled storage, without shell evaluation."""
    if os.geteuid() != 0:
        raise ValueError("Only root can provision the owner worker credential.")
    source = _read_regular("/home/trio-access/.env", "trio-access")
    values = re.findall(r"(?m)^\s*(?:export\s+)?LITELLM_API_KEY\s*=([^\r\n]*)$", source)
    if len(values) != 1:
        raise ValueError("Expected exactly one LiteLLM key in the workspace configuration.")
    match = re.fullmatch(r"""\s*(?:"([^"\s]+)"|'([^'\s]+)'|([^"'\s]+))(?:\s+#.*)?\s*""", values[0])
    if match is None:
        raise ValueError("Invalid LiteLLM key declaration.")
    key = _valid_key(next(value for value in match.groups() if value is not None))
    directory = CREDENTIAL.parent.lstat()
    if not stat.S_ISDIR(directory.st_mode) or directory.st_uid != 0 or directory.st_mode & 0o022:
        raise ValueError("The credential directory must be root-controlled.")
    fd, name = tempfile.mkstemp(dir=CREDENTIAL.parent, prefix=".pilot-key-")
    try:
        with os.fdopen(fd, "w") as file:
            file.write(key + "\n")
            file.flush()
            os.fchown(file.fileno(), 0, grp.getgrnam("trio-archive").gr_gid)
            os.fchmod(file.fileno(), 0o640)
            os.fsync(file.fileno())
        os.replace(name, CREDENTIAL)
    finally:
        Path(name).unlink(missing_ok=True)


def _request(key, path, payload=None):
    """Only the fixed HTTPS origin receives credentials. No redirects or retries."""
    limit = 4 * 1024 * 1024 if payload is None else 128 * 1024
    connection = http.client.HTTPSConnection(HOST, timeout=12 if payload is None else 45)
    try:
        headers = {"Authorization": "Bearer " + key, "Accept": "application/json"}
        if payload is None:
            connection.request("GET", path, headers=headers)
        else:
            headers["Content-Type"] = "application/json"
            connection.request("POST", path, body=json.dumps(payload).encode(), headers=headers)
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f"LiteLLM returned HTTP {response.status} for {path}.")
        if response.getheader("Content-Type", "").split(";")[0].strip().lower() != "application/json":
            raise ValueError(f"LiteLLM returned an unexpected content type for {path}.")
        body = response.read(limit + 1)
        if len(body) > limit:
            raise ValueError(f"LiteLLM returned an oversized response for {path}.")
        try:
            return json.loads(body, parse_float=Decimal)
        except (UnicodeError, ValueError):
            raise ValueError(f"LiteLLM returned invalid JSON for {path}.") from None
    except (OSError, http.client.HTTPException):
        raise ValueError(f"Could not confirm the LiteLLM response for {path}.") from None
    finally:
        connection.close()


def _rows(payload):
    rows = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise ValueError("LiteLLM returned an unrecognized model catalog.")
    return rows


def _rate(raw):
    if type(raw) not in (Decimal, int, float, str):
        raise ValueError("The proxy did not publish a usable rate for the pilot.")
    try:
        value = Decimal(str(raw))
        if value.is_finite() and Decimal(0) < value <= Decimal(1):
            return value
    except ArithmeticError:
        pass
    raise ValueError("The proxy did not publish a usable rate for the pilot.")


def live_rates(key):
    if not any(row.get("id") == MODEL for row in _rows(_request(key, CATALOG))):
        raise ValueError("The pilot model is unavailable to this LiteLLM credential.")
    deployments = [row for row in _rows(_request(key, MODEL_INFO)) if row.get("model_name") == MODEL]
    if not deployments:
        raise ValueError("The proxy did not publish pricing for the pilot model.")
    rates = []
    for row in deployments:
        info = row.get("model_info")
        route = row.get("litellm_params")
        if not isinstance(info, dict) or not isinstance(route, dict) or route.get("model") != MODEL:
            raise ValueError("The proxy's pilot model mapping changed. Review its pricing.")
        pair = tuple(_rate(info.get(k)) for k in ("input_cost_per_token", "output_cost_per_token"))
        fixed_rates = {"input_cost_per_token": pair[0], "output_cost_per_token": pair[1]}
        for source in (info, route):
            for field, val in source.items():
                if val is None or val == 0:
                    continue
                if field in fixed_rates:
                    if _rate(val) != fixed_rates[field]:
                        raise ValueError("The proxy published conflicting rates for the pilot.")
                    continue
                if "cost_per_" not in field and not field.endswith("_token_cost"):
                    continue
                if field == "cache_read_input_token_cost" and _rate(val) <= pair[0]:
                    continue
                raise ValueError("The proxy published additional pricing that the pilot cannot estimate.")
        rates.append(pair)
    return tuple(max(values) for values in zip(*rates))


def _payloads(size):
    prompts = [QUESTION]
    if size == "paired":
        prompts.append(STEERING + "\n\n" + QUESTION)
    if any(len(prompt.encode("utf-8")) + 64 > INPUT_TOKENS for prompt in prompts):
        raise ValueError("A pilot prompt exceeds the conservative input-token allowance.")
    return [{"model": MODEL, "messages": [{"role": "user", "content": prompt}],
             "max_tokens": OUTPUT_TOKENS, "n": 1, "temperature": 1.0, "stream": False}
            for prompt in prompts]


def _quote(size, rates):
    payloads = _payloads(size)
    digest = hashlib.sha256(json.dumps(payloads, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    calls = len(payloads)
    cost = (INPUT_TOKENS * rates[0] + OUTPUT_TOKENS * rates[1]) * calls
    spec = {"kind": "litellm-pilot", "size": size, "model": MODEL, "calls": calls,
            "inputTokensPerCall": INPUT_TOKENS, "outputTokensPerCall": OUTPUT_TOKENS,
            "inputUsdPerToken": format(rates[0], "f"), "outputUsdPerToken": format(rates[1], "f"),
            "description": DESCRIPTIONS[size], "promptDigest": digest,
            "prompts": [payload["messages"][0]["content"] for payload in payloads]}
    return spec, str(cost.quantize(Decimal(".000001"), rounding=ROUND_UP))


def prepare(spec):
    if (not isinstance(spec, dict) or spec.get("kind") != "litellm-pilot" or
            set(spec) - {"kind", "size"} or not isinstance(spec.get("size", "smoke"), str) or
            spec.get("size", "smoke") not in DESCRIPTIONS):
        raise ValueError("Choose a fixed LiteLLM smoke or paired pilot.")
    return _quote(spec.get("size", "smoke"), live_rates(_credential()))


def _revalidate(spec, key):
    if not isinstance(spec, dict) or not isinstance(spec.get("size"), str) or spec["size"] not in DESCRIPTIONS:
        raise ValueError("Invalid saved LiteLLM pilot.")
    fresh, usd = _quote(spec["size"], live_rates(key))
    if fresh != spec:
        raise ValueError("The pilot request or proxy rates changed. Review a new estimate.")
    return usd


def revalidate(spec):
    return _revalidate(spec, _credential())


def _answer(data):
    choices = data.get("choices") if isinstance(data, dict) else None
    if not isinstance(choices, list) or len(choices) != 1 or not isinstance(choices[0], dict):
        raise ValueError("The completion response has no usable choice.")
    message = choices[0].get("message")
    text = message.get("content") if isinstance(message, dict) else None
    if not isinstance(text, str) or not text.strip():
        raise ValueError("The completion response has no answer text.")
    usage = data.get("usage")
    if not isinstance(usage, dict):
        raise ValueError("The completion response has no confirmed token usage.")
    for field, bound in (("prompt_tokens", INPUT_TOKENS), ("completion_tokens", OUTPUT_TOKENS)):
        if type(usage.get(field)) is not int or not 0 <= usage[field] <= bound:
            raise ValueError("The reported token usage falls outside the reviewed bounds.")
    return {"answer": text, "inputTokens": usage["prompt_tokens"], "outputTokens": usage["completion_tokens"]}


def submit(job_id, spec):
    """Called after the owner job database atomically claims an approved job."""
    if not isinstance(job_id, str) or not re.fullmatch("[a-f0-9]{32}", job_id):
        raise ValueError("Invalid LiteLLM job ID.")
    key = _credential()
    usd = _revalidate(spec, key)
    path = RESULTS / (job_id + ".jsonl")
    attempted = 0
    answers = []
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o640)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            os.fchmod(stream.fileno(), 0o640)

            def record(data):
                stream.write(json.dumps(data, ensure_ascii=False) + "\n")
                stream.flush()
                os.fsync(stream.fileno())

            record({"event": "pilot", "jobId": job_id, "estimateUsd": usd, "spec": spec})
            for index, payload in enumerate(_payloads(spec["size"]), start=1):
                record({"event": "attempt", "call": index})
                attempted = index
                accepted = _answer(_request(key, CHAT, payload))
                record({"event": "answer", "call": index, **accepted})
                answers.append({"call": index, **accepted})
            record({"event": "completed", "calls": len(answers)})
    except (OSError, ValueError) as exc:
        if attempted:
            reason = str(exc) if isinstance(exc, ValueError) else "The result could not be saved."
            raise SubmissionUncertain(
                f"{len(answers)}/{spec['calls']} answers saved. Call {attempted} may have incurred charges. "
                f"{reason} No retry was sent. Audit file: {path}"
            ) from None
        raise ValueError("The pilot result file could not be initialized. No inference was sent.") from None
    return json.dumps({"model": MODEL, "calls": len(answers), "resultFile": str(path), "answers": answers})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--install-key", action="store_true")
    action.add_argument("--preflight", action="store_true")
    args = parser.parse_args()
    try:
        if args.install_key:
            install_key()
        else:
            spec, usd = prepare({"kind": "litellm-pilot"})
            print(f"{MODEL} catalog and proxy rates verified. One-call estimate: USD {usd}. No inference sent.")
    except (OSError, ValueError):
        if args.install_key:
            parser.exit(1, "Could not provision the LiteLLM credential. Check root ownership and file permissions.\n")
        raise SystemExit("Could not verify the owner worker credential, catalog or model pricing.")
