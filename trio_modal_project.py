"""The shared agents can provision one empty Modal app in numbness-modal/main."""

import json
from pathlib import Path
import re
import socket
import sys

PROJECT = "collapse-propensity"
APP = "trio-collapse-propensity"
WORKSPACE = "numbness-modal"
ENVIRONMENT = "main"
SOCKET = "/run/trio-modal-project.sock"
REQUEST = b"create collapse-propensity\n"


class ProjectConflict(ValueError):
    pass


def _check_layout(client, app_id):
    from modal._utils.async_utils import synchronize_api
    from modal_proto import api_pb2

    @synchronize_api
    async def inspect_layout(client, app_id):
        result = await client.stub.AppGetLayout(api_pb2.AppGetLayoutRequest(app_id=app_id), retry=None, timeout=5)
        return bool(result.app_layout.function_ids or result.app_layout.class_ids)

    if inspect_layout(client, app_id):
        raise ProjectConflict("The project app has deployed functions or classes. Choose another sandbox target.")


def project_app(client, *, create):
    import modal
    app = modal.App.lookup(APP, client=client, environment_name=ENVIRONMENT, create_if_missing=create)
    _check_layout(client, app.app_id)
    return app


def serve(input_stream, get_client):
    # One exact request is the entire privileged interface. No parameters cross into the SDK.
    if input_stream.read(64) != REQUEST:
        return {"error": "This broker accepts only app create collapse-propensity."}
    try:
        app = project_app(get_client(), create=True)
        return {"workspace": WORKSPACE, "environment": ENVIRONMENT, "app": APP, "id": app.app_id}
    except ProjectConflict as error:
        return {"error": str(error)}
    except Exception as error:
        return {"error": f"Modal could not verify or provision {APP} ({type(error).__name__})."}


def request_app():
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(25)
        client.connect(SOCKET)
        client.sendall(REQUEST)
        client.shutdown(socket.SHUT_WR)
        with client.makefile("rb") as stream:
            data = json.loads(stream.readline(1024))
    if "error" in data:
        raise ValueError(data["error"])
    if (data.get("app") != APP or data.get("environment") != ENVIRONMENT or
            data.get("workspace") != WORKSPACE or not re.fullmatch(r"ap-[A-Za-z0-9]+", data.get("id", ""))):
        raise ValueError("Unexpected project app confirmation.")
    return data


if __name__ == "__main__":
    if sys.argv[1:] == ["--serve"]:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from trio_private_archive import owner_only
        from trio_modal_jobs import verified_client
        owner_only()
        print(json.dumps(serve(sys.stdin.buffer, verified_client)), flush=True)
    elif sys.argv[1:] == ["app", "create", PROJECT]:
        try:
            print(json.dumps(request_app()))
        except (ValueError, OSError) as error:
            sys.exit(f"Could not confirm the project app: {error}")
    else:
        sys.exit("Usage: trio-modal app create collapse-propensity")
