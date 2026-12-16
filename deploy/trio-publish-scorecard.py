"""Publish the public fields of the primary workspace scorecard."""
import json
import os
import tempfile
from pathlib import Path

SOURCE = Path('/var/lib/trio-reports/gpt-6-astra.json')
DESTINATION = Path('/var/lib/trio-public-scorecard/scorecard.json')
ITEM_FIELDS = ('section', 'item', 'points', 'max', 'gpt5Points', 'gpt5GroupPoints', 'outcome', 'note')


def select(record, keys):
    return {key: record[key] for key in keys if key in record}


def project(report):
    domains, manual = [], {}
    for entry in report['domains']:
        domain = select(entry, ('domain', 'reference', 'codex', 'claude', 'agy'))
        if 'baselineItems' in entry:
            domain['baselineItems'] = [select(item, ITEM_FIELDS) for item in entry['baselineItems']]
        domains.append(domain)
        name = domain['domain']
        manual[name] = [select(item, ITEM_FIELDS) for item in report.get('manual', {}).get(name, [])]
    return {'domains': domains, 'manual': manual, 'models': select(report.get('models', {}), ('codex', 'claude', 'agy'))}


def main():
    try:
        public = project(json.loads(SOURCE.read_bytes()))
    except (OSError, ValueError, KeyError, TypeError):
        DESTINATION.unlink(missing_ok=True)
        raise
    with tempfile.NamedTemporaryFile(dir=DESTINATION.parent, delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(json.dumps(public, ensure_ascii=False).encode())
            stream.flush()
            os.fchmod(stream.fileno(), 0o644)
            os.replace(tmp, DESTINATION)
        finally:
            tmp.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
