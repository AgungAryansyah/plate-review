#!/usr/bin/env python3
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import threading
import time
import traceback

from worker import atomic, normalize, sha256, vote

MODELS = {'pp-ocrv6-medium': 'PP-OCRv6_medium_rec', 'pp-ocrv6-small': 'PP-OCRv6_small_rec'}


class Recognizer:
    def __init__(self, name, models):
        import onnxruntime as ort
        import yaml
        ort.preload_dlls()
        folder = models / MODELS[name]
        model = folder / 'inference.onnx'
        config = folder / 'inference.yml'
        manifest = json.loads((folder / 'manifest.json').read_text())
        for path in (model, config):
            if sha256(path) != manifest['sha256'][path.name]:
                raise ValueError(f'Model checksum mismatch: {path.name}')
        self.provenance = {'name': MODELS[name], 'revision': manifest['revision'],
                           'sha256': manifest['sha256']}
        if 'CUDAExecutionProvider' not in ort.get_available_providers():
            raise RuntimeError('ONNX Runtime CUDA provider is unavailable')
        self.session = ort.InferenceSession(str(model), providers=['CUDAExecutionProvider'])
        if 'CUDAExecutionProvider' not in self.session.get_providers():
            raise RuntimeError('ONNX Runtime did not initialize CUDA')
        self.session.disable_fallback()
        self.input = self.session.get_inputs()[0].name
        cfg = yaml.safe_load(config.read_text())
        self.characters = [''] + cfg['PostProcess']['character_dict'] + [' ']

    def recognize(self, image):
        import cv2
        import numpy as np
        height, width = image.shape[:2]
        resized_width = min(320, max(1, math.ceil(48 * width / height)))
        image = cv2.resize(image, (resized_width, 48)).astype('float32')
        image = (image.transpose(2, 0, 1) / 255.0 - 0.5) / 0.5
        padded = np.zeros((1, 3, 48, 320), dtype=np.float32)
        padded[0, :, :, :resized_width] = image
        output = self.session.run(None, {self.input: padded})[0][0]
        indices = output.argmax(axis=1)
        scores = output.max(axis=1)
        chars, confidence = [], []
        previous = 0
        for index, score in zip(indices, scores):
            index = int(index)
            if index and index != previous:
                if index >= len(self.characters):
                    raise ValueError('Model output does not match its character dictionary')
                chars.append(self.characters[index])
                confidence.append(float(score))
            previous = index
        return normalize(''.join(chars)), sum(confidence) / len(confidence) if confidence else None


def process(root, models):
    start = time.monotonic()
    status = {'status': 'running', 'phase': 'starting', 'completed': 0, 'total': 0,
              'progress': 0., 'elapsed_seconds': 0., 'eta_seconds': None, 'error': None}
    lock = threading.Lock()
    stopped = threading.Event()
    phase_start = [start]
    def update(phase, completed=0, total=0, progress=0., state='running', error=None):
        with lock:
            if status['phase'] != phase:
                phase_start[0] = time.monotonic()
            status.update(status=state, phase=phase, completed=completed, total=total,
                          progress=progress, error=error)
            write()
    def write():
        elapsed = time.monotonic()
        status['elapsed_seconds'] = round(elapsed - start, 1)
        n, total = status['completed'], status['total']
        status['eta_seconds'] = round((elapsed-phase_start[0])*(total-n)/n, 1) if 0 < n < total else None
        atomic(root / 'status.json', status)
    def heartbeat():
        while not stopped.wait(5):
            with lock:
                write()
    threading.Thread(target=heartbeat, daemon=True).start()
    try:
        update('loading request')
        req = json.loads((root / 'request.json').read_text())
        name = req['model']
        if name not in MODELS:
            raise ValueError('Unsupported OCR model')
        update('loading OCR model', progress=.05)
        model = Recognizer(name, models)
        import cv2
        total = sum(len(track['crops']) for track in req['tracks'])
        completed = 0
        results = []
        for track in req['tracks']:
            crops = []
            if len(track['crops']) > 5:
                raise ValueError('At most five crops per track are supported')
            for item in track['crops']:
                path = (root / item['path']).resolve()
                if not path.is_relative_to(root.resolve()) or not path.is_file():
                    raise ValueError('Crop is missing or outside the job directory')
                if sha256(path) != item['sha256']:
                    raise ValueError('Crop checksum mismatch')
                image = cv2.imread(str(path))
                if image is None:
                    raise ValueError('Cannot decode crop')
                text, confidence = model.recognize(image)
                details = {k: item[k] for k in ('frame', 'timestamp_ms', 'box', 'sharpness')}
                details.update(text=text, confidence=confidence)
                crops.append(details)
                completed += 1
                update('recognizing crops', completed, total, .05 + .9 * completed / max(total, 1))
            text, confidence = vote(crops)
            results.append({'id': track['id'], 'text': text, 'confidence': confidence, 'crops': crops})
        atomic(root / 'result.json', {'schema': 'plate-ocr-result/v1', 'source_sha256': req['source_sha256'],
               'track_fingerprint': req['track_fingerprint'], 'model': name,
               'model_provenance': model.provenance, 'tracks': results})
        update('complete', completed, total, 1., state='complete')
    except BaseException as exc:
        update('failed', error=str(exc), state='failed')
        traceback.print_exc()
    finally:
        stopped.set()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--queue', type=Path, required=True)
    parser.add_argument('--models', type=Path, required=True)
    args = parser.parse_args()
    args.queue.mkdir(parents=True, exist_ok=True)
    import fcntl
    with (args.queue / '.worker.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for running in args.queue.glob('*/RUNNING'):
            root = running.parent
            status_path = root / 'status.json'
            status = json.loads(status_path.read_text()) if status_path.exists() else {}
            if status.get('status') not in ('complete', 'failed'):
                atomic(status_path, {'status': 'failed', 'phase': 'failed', 'completed': 0, 'total': 0,
                       'progress': 0., 'elapsed_seconds': 0., 'eta_seconds': None,
                       'error': 'GPU worker stopped before completing the job'})
        def heartbeat():
            while True:
                atomic(args.queue / 'heartbeat.json', {'time': time.time(), 'paused': (args.queue / 'PAUSED').exists()})
                time.sleep(5)
        threading.Thread(target=heartbeat, daemon=True).start()
        while True:
            if not (args.queue / 'PAUSED').exists():
                for ready in sorted(args.queue.glob('*/READY')):
                    root = ready.parent
                    ready.rename(root / 'RUNNING')
                    process(root, args.models)
            time.sleep(3)


if __name__ == '__main__':
    main()
