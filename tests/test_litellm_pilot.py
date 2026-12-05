import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import trio_litellm_pilot as pilot


def deployment():
    return {"model_name": pilot.MODEL, "litellm_params": {"model": pilot.MODEL},
            "model_info": {"input_cost_per_token": 0.0000004, "output_cost_per_token": 0.0000016,
                           "pricing_overrides": ["input_cost_per_token", "output_cost_per_token"],
                           "cache_read_input_token_cost": 0.0000001}}


class LiteLLMPilot(unittest.TestCase):
    def setUp(self):
        self.info = [deployment()]
        self.catalog = [{"id": pilot.MODEL}]
        self.answer = {"choices": [{"message": {"content": "A test answer."}}],
                       "usage": {"prompt_tokens": 71, "completion_tokens": 6}}
        self.calls = []
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        for patcher in (patch.object(pilot, "RESULTS", Path(self.temp.name)),
                        patch.object(pilot, "_request", side_effect=self.request),
                        patch.object(pilot, "_credential", return_value="fixture")):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.job = "c" * 32
        self.path = Path(self.temp.name) / (self.job + ".jsonl")

    def request(self, key, path, payload=None):
        self.assertEqual(key, "fixture")
        self.calls.append((path, payload))
        if path == pilot.CATALOG:
            return {"data": self.catalog}
        if path == pilot.MODEL_INFO:
            return {"data": self.info}
        self.assertEqual(path, pilot.CHAT)
        return self.answer

    def quote(self, size="smoke"):
        return pilot.prepare({"kind": "litellm-pilot", "size": size})

    def test_quote_uses_exact_proxy_deployments_and_only_catalog_gets(self):
        smoke, one = self.quote()
        pair, two = self.quote("paired")
        self.assertEqual((one, two), ("0.000410", "0.000820"))
        self.assertEqual(smoke, pilot.prepare({"kind": "litellm-pilot"})[0])
        self.assertEqual((smoke["calls"], pair["calls"]), (1, 2))
        self.assertNotEqual(smoke["promptDigest"], pair["promptDigest"])
        self.assertEqual(smoke["prompts"][0], pair["prompts"][0])
        self.assertIn(smoke["prompts"][0], pair["prompts"][1])
        self.assertTrue(all(payload is None for _, payload in self.calls))

    def test_new_or_missing_model_pricing_blocks_submission(self):
        spec, _ = self.quote()
        for changes in ({"output_cost_per_token": None}, {"input_cost_per_token": 0},
                        {"output_cost_per_token": "NaN"}, {"input_cost_per_query": "0.01"},
                        {"cache_read_input_token_cost": 0.002}, {"output_cost_per_token": 0.002}):
            with self.subTest(changes=changes):
                self.info = [deployment()]
                self.info[0]["model_info"].update(changes)
                with self.assertRaises(ValueError):
                    pilot.submit(self.job, spec)
        self.info = [deployment()]
        self.info[0]["litellm_params"]["model"] = "other"
        with self.assertRaises(ValueError):
            self.quote()
        self.catalog.clear()
        with self.assertRaises(ValueError):
            self.quote()
        self.assertFalse(self.path.exists())
        self.assertTrue(all(payload is None for _, payload in self.calls))

    def test_no_user_supplied_arguments_or_mutated_approved_spec(self):
        with self.assertRaises(ValueError):
            pilot.prepare({"kind": "litellm-pilot", "model": "other", "size": "smoke"})
        with self.assertRaises(ValueError):
            self.quote(["paired"])
        spec, _ = self.quote()
        spec["prompts"][0] = "override"
        with self.assertRaises(ValueError):
            pilot.submit(self.job, spec)
        with self.assertRaises(ValueError):
            pilot.submit("../file", self.quote()[0])
        self.assertTrue(all(payload is None for _, payload in self.calls))

    def test_reports_expensive_deployment_and_revalidates_all_rates(self):
        self.info.append(deployment())
        self.info[1]["model_info"]["input_cost_per_token"] = 0.0000008
        spec, usd = self.quote()
        self.assertEqual((spec["inputUsdPerToken"], usd), ("0.0000008", "0.000615"))
        self.info.pop()
        with self.assertRaisesRegex(ValueError, "changed"):
            pilot.revalidate(spec)

    def test_mock_execution_preserves_readable_answers_and_prevents_replay(self):
        spec, _ = self.quote("paired")
        result = json.loads(pilot.submit(self.job, spec))
        self.assertEqual(result["resultFile"], str(self.path))
        self.assertEqual([row["answer"] for row in result["answers"]], ["A test answer."] * 2)
        with self.assertRaises(ValueError):
            pilot.submit(self.job, spec)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o640)
        lines = [json.loads(line) for line in self.path.read_text().splitlines()]
        self.assertEqual([row["event"] for row in lines], ["pilot","attempt","answer","attempt","answer","completed"])
        self.assertEqual(lines[2]["outputTokens"], 6)
        self.assertNotIn("fixture", self.path.read_text())
        posts = [payload for _, payload in self.calls if payload is not None]
        self.assertEqual(len(posts), 2)
        self.assertEqual([p["messages"][0]["content"] for p in posts], spec["prompts"])
        self.assertTrue(all(p["n"] == 1 and p["max_tokens"] == spec["outputTokensPerCall"] for p in posts))

    def test_partial_failure_stops_without_retry(self):
        spec, _ = self.quote("paired")
        previous = self.request

        def ambiguous(key, path, payload=None):
            if path == pilot.CHAT and any(p is not None for _, p in self.calls):
                self.calls.append((path, payload))
                raise ValueError("Could not confirm the LiteLLM response.")
            return previous(key, path, payload)

        with patch.object(pilot, "_request", side_effect=ambiguous):
            with self.assertRaisesRegex(pilot.SubmissionUncertain, "1/2 answers saved"):
                pilot.submit(self.job, spec)
        self.assertEqual(len([p for _, p in self.calls if p is not None]), 2)
        events = [json.loads(line)["event"] for line in self.path.read_text().splitlines()]
        self.assertEqual(events, ["pilot","attempt","answer","attempt"])

    def test_invalid_usage_stops_after_first_attempt(self):
        spec, _ = self.quote("paired")
        self.answer["usage"]["completion_tokens"] = 99999
        with self.assertRaisesRegex(pilot.SubmissionUncertain, "0/2 answers saved"):
            pilot.submit(self.job, spec)
        self.assertEqual(len([p for _, p in self.calls if p is not None]), 1)


if __name__ == "__main__":
    unittest.main()
