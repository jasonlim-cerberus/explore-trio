import runpy
import unittest
from pathlib import Path


class PublicScorecardTest(unittest.TestCase):
    def test_public_fields_only_including_nested_results(self):
        script = Path(__file__).resolve().parents[1] / 'deploy' / 'trio-publish-scorecard.py'
        project = runpy.run_path(str(script))['project']
        public_item = {'item': 'Example', 'section': 'A.1', 'points': 1, 'max': 1}
        private_item = {**public_item, 'assetDirectory': '/private', 'agent': 'Yes', 'futureField': 'private'}
        report = {
            'domains': [{'domain': 'Knowledge', 'reference': 9, 'baselineItems': [private_item],
                         'internal': 'private'}],
            'manual': {'Knowledge': [private_item], 'private section': [private_item]},
            'models': {'codex': 'example model', 'internal': 'private'},
            'privateMetadata': 'private',
        }
        self.assertEqual(project(report), {
            'domains': [{'domain': 'Knowledge', 'reference': 9, 'baselineItems': [public_item]}],
            'manual': {'Knowledge': [public_item]},
            'models': {'codex': 'example model'},
        })
