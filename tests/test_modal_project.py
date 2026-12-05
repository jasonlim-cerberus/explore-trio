from contextlib import closing
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import trio_modal_project as project
import trio_modal_jobs as jobs


class FixedProjectApp(unittest.TestCase):
    def test_broker_only_accepts_one_exact_operation(self):
        client = Mock()
        with patch.object(project, "project_app") as lookup:
            for request in (b"", b"delete collapse-propensity\n", b"create other\n",
                            project.REQUEST + b"extra", b"create " + b"x" * 70):
                self.assertIn("error", project.serve(BytesIO(request), client))
            client.assert_not_called()
            lookup.assert_not_called()
            lookup.return_value.app_id = "ap-example"
            self.assertEqual(project.serve(BytesIO(project.REQUEST), client), {
                "id": "ap-example", "app": "trio-collapse-propensity", "workspace": "numbness-modal", "environment": "main"
            })
            lookup.assert_called_once_with(client.return_value, create=True)

    def test_app_lookup_has_fixed_target_and_requires_empty_layout(self):
        sdk, client = Mock(), Mock()
        sdk.App.lookup.return_value.app_id = "ap-example"
        with patch.dict(sys.modules, modal=sdk), patch.object(project, "_check_layout") as check:
            app = project.project_app(client, create=True)
            sdk.App.lookup.assert_called_once_with("trio-collapse-propensity", client=client, environment_name="main", create_if_missing=True)
            check.assert_called_once_with(client, app.app_id)
            check.side_effect = project.ProjectConflict("not empty")
            self.assertIn("not empty", project.serve(BytesIO(project.REQUEST), lambda:client)["error"])
            sdk.Sandbox.create.assert_not_called()
        result = project.serve(BytesIO(project.REQUEST), Mock(side_effect=ValueError("sensitive detail")))
        self.assertNotIn("sensitive detail", result["error"])

    def test_only_approved_estimate_routes_to_project(self):
        spec = {"script": "#!/usr/bin/env bash\nset -euo pipefail\ntrue", "cores": 1, "gib": 1,
                "seconds": 60, "gpu": "none", "project": project.PROJECT}
        for other in ("other", [], None, "trio-jobs"):
            with self.assertRaises(jobs.JobError):
                jobs.estimate({**spec, "project": other})
        start, sdk = Mock(), Mock()
        sdk.Sandbox.create.return_value.object_id = "sb-result"
        with tempfile.TemporaryDirectory() as tmp, patch.dict(sys.modules, modal=sdk), patch.object(project,"project_app") as lookup:
            path = Path(tmp)/"job.db"
            job = jobs.handle({"type":"modal-quote", "spec":spec}, path=path, start=start)["job"]
            self.assertEqual(job["usd"], "0.0028")
            jobs.submit(job["id"],path=path,get_client=lambda:"test-client")
            lookup.assert_not_called()
            jobs.handle({"type":"modal-approve","id":job["id"],"approveUsd":job["usd"]},path=path,start=start)
            jobs.submit(job["id"],path=path,get_client=lambda:"test-client")
            self.assertEqual(sdk.Sandbox.create.call_args.args[:2], ("/bin/bash","-c"))
            self.assertEqual(sdk.Sandbox.create.call_args.kwargs["app"], lookup.return_value)
            self.assertTrue(sdk.Sandbox.create.call_args.kwargs["block_network"])
            lookup.assert_called_once_with("test-client",create=True)
            with closing(jobs.connect(path)) as db:
                row = db.execute("SELECT state,spec FROM jobs WHERE id=?",(job["id"],)).fetchone()
            self.assertEqual(row["state"], "submitted")
            self.assertEqual(json.loads(row["spec"]), spec)

    def test_bash_shebang_and_default_shell(self):
        for shebang in ("#!/bin/bash", "#!/usr/bin/env bash"):
            script = shebang + "\nset -euo pipefail\n[[ 4 == 4 ]]"
            self.assertEqual(jobs.sandbox_shell(script),"/bin/bash")
            subprocess.run([jobs.sandbox_shell(script),"-c",script], check=True)
        for other in ("", "#!/tmp/custom", "#!/bin/bash --extra", "#!/usr/bin/env python"):
            self.assertEqual(jobs.sandbox_shell(other+"\ntrue"),"/bin/sh")
