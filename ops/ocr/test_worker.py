import hashlib
import json
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

import numpy as np
import worker


class WorkerTest(unittest.TestCase):
    def test_processes_existing_boxes_and_records_provenance(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source.mp4'
            source.write_bytes(b'video')
            sha = hashlib.sha256(b'video').hexdigest()
            detections = [{'frame': i, 'timestamp_ms': i * 40, 'x_min': 1, 'y_min': 1,
                           'x_max': 9, 'y_max': 5} for i in range(10)]
            (root / 'request.json').write_text(json.dumps({'job_id': 'job', 'source_path': str(source),
                'source_sha256': sha, 'track_fingerprint': 'abc', 'meta': {'frame_count': 10},
                'tracks': [{'id': 'a', 'detections': detections}]}))
            class Capture:
                def __init__(self, _): self.remaining = 10
                def isOpened(self): return True
                def read(self):
                    if not self.remaining: return False, None
                    self.remaining -= 1
                    return True, np.zeros((8, 12, 3), dtype=np.uint8)
                def release(self): pass
            cv2 = types.SimpleNamespace(VideoCapture=Capture, COLOR_BGR2GRAY=1, COLOR_BGR2RGB=2,
                CV_64F=3, cvtColor=lambda image, _: image, Laplacian=lambda image, _: image)
            class Model:
                def __init__(self, name, device):
                    assert name == worker.MODEL and device == 'cpu'
                def run(self, image, return_confidence):
                    return [types.SimpleNamespace(plate='AB123', char_probs=[.9] * 5)]
            with patch.dict('sys.modules', {'cv2': cv2, 'fast_plate_ocr': types.SimpleNamespace(LicensePlateRecognizer=Model)}):
                worker.main(root)
            result = json.loads((root / 'result.json').read_text())
            self.assertEqual(result['source_sha256'], sha)
            self.assertEqual(result['track_fingerprint'], 'abc')
            self.assertEqual(result['tracks'][0]['text'], 'AB123')
            self.assertEqual([c['frame'] for c in result['tracks'][0]['crops']], [0, 2, 4, 6, 8])
            self.assertEqual(json.loads((root / 'status.json').read_text())['status'], 'complete')

    def test_checksum_failure_is_persisted(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source.mp4'
            source.write_bytes(b'video')
            (root / 'request.json').write_text(json.dumps({'source_path': str(source), 'source_sha256': 'wrong'}))
            with self.assertRaises(ValueError):
                worker.main(root)
            status = json.loads((root / 'status.json').read_text())
            self.assertEqual(status['status'], 'failed')
            self.assertIn('checksum', status['error'])


if __name__ == '__main__':
    unittest.main()
