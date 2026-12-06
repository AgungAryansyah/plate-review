import json
from pathlib import Path
import tempfile
import unittest
import uuid
from unittest.mock import patch

import hub_bridge


class FakeHub:
    def __init__(self): self.files = {}
    def mkdir(self, path): pass
    def put_file(self, path, data): self.files[path] = data
    def get_file(self, path): return self.files.get(path)
    def get_json(self, path):
        data = self.get_file(path)
        return json.loads(data) if data is not None else None


class HubBridgeTest(unittest.TestCase):
    def test_stage_transfers_crops_only_and_recovers_after_publication(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / str(uuid.uuid4())
            root.mkdir()
            (root / 'crops').mkdir()
            (root / 'crops/0.png').write_bytes(b'crop')
            (Path(d) / 'source.mp4').write_bytes(b'video')
            req = {'job_id':root.name,'source_relative':'source.mp4','source_sha256':'source',
                   'track_fingerprint':'fingerprint','model':'pp-ocrv6-small'}
            prepared = {k:req[k] for k in ('source_sha256','track_fingerprint','model')}
            prepared['tracks'] = [{'id':'a','crops':[{'path':'crops/0.png', 'sha256':hub_bridge.sha256(root/'crops/0.png')}]}]
            (root/'gpu-request.json').write_text(json.dumps(prepared))
            hub = FakeHub()
            remote = hub_bridge.stage(hub,Path(d).resolve(),root,req,lambda *a: None)
            self.assertEqual(hub.files[f'{remote}/crops/0.png'],b'crop')
            self.assertFalse(any('source.mp4' in name for name in hub.files))
            before = dict(hub.files)
            hub_bridge.stage(hub,Path(d).resolve(),root,req,lambda *a: None)
            self.assertEqual(hub.files,before)
            with self.assertRaises(ValueError):
                hub_bridge.stage(hub,Path(d).resolve(),root,dict(req,model='pp-ocrv6-medium'),lambda *a: None)

    def test_result_is_written_before_complete_status(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / str(uuid.uuid4())
            root.mkdir()
            req = {'job_id':root.name,'source_sha256':'s','track_fingerprint':'t','model':'pp-ocrv6-small'}
            (root/'request.json').write_text(json.dumps(req))
            hub = FakeHub()
            hub.files['jobs/x/status.json'] = json.dumps({'status':'complete'}).encode()
            hub.files['jobs/x/result.json'] = json.dumps(req).encode()
            with patch.object(hub_bridge,'stage',return_value='jobs/x'):
                self.assertFalse(hub_bridge.sync(hub,Path(d),root))
            self.assertEqual(json.loads((root/'result.json').read_text())['model'],req['model'])
            self.assertEqual(json.loads((root/'status.json').read_text())['status'],'complete')


if __name__ == '__main__': unittest.main()
