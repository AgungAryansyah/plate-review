import hashlib
import json
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

import gpu_worker


class GpuWorkerTest(unittest.TestCase):
    def test_writes_provenance_and_crop_results(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            crop = root / 'crop.png'
            crop.write_bytes(b'crop')
            req = {'model':'pp-ocrv6-small', 'source_sha256':'source', 'track_fingerprint':'tracks',
                   'tracks':[{'id':'a', 'crops':[{'path':'crop.png','sha256':hashlib.sha256(b'crop').hexdigest(),
                    'frame':3,'timestamp_ms':120,'box':[1,2,3,4],'sharpness':5.0}]}]}
            (root / 'request.json').write_text(json.dumps(req))
            class Model:
                def __init__(self, name, models): self.provenance = {'revision':'pinned'}
                def recognize(self, image): return 'AB123', .9
            with patch.object(gpu_worker, 'Recognizer', Model), patch.dict('sys.modules', {'cv2':types.SimpleNamespace(imread=lambda p: object())}):
                gpu_worker.process(root, root)
            result = json.loads((root / 'result.json').read_text())
            self.assertEqual(result['model'], req['model'])
            self.assertEqual(result['model_provenance']['revision'], 'pinned')
            self.assertEqual(result['tracks'][0]['text'], 'AB123')
            self.assertEqual(json.loads((root / 'status.json').read_text())['status'], 'complete')

    def test_rejects_crop_checksum_mismatch(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / 'crop.png').write_bytes(b'crop')
            (root / 'request.json').write_text(json.dumps({'model':'pp-ocrv6-small', 'tracks':[{'id':'a',
                'crops':[{'path':'crop.png','sha256':'wrong'}]}]}))
            with patch.object(gpu_worker, 'Recognizer'), patch.dict('sys.modules', {'cv2':types.SimpleNamespace()}):
                gpu_worker.process(root, root)
            self.assertIn('checksum', json.loads((root / 'status.json').read_text())['error'])
            self.assertFalse((root / 'result.json').exists())


if __name__ == '__main__':
    unittest.main()
