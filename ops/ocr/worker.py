#!/usr/bin/env python3
import hashlib
import json
import math
import os
from pathlib import Path
import sys
import threading
import time
import traceback

MODEL = 'cct-s-v2-global-model'


def atomic(path, value):
    temp = path.with_name(f'{path.name}.{os.getpid()}.tmp')
    with temp.open('w') as f:
        json.dump(value, f, separators=(',', ':'), allow_nan=False)
        f.flush()
        os.fsync(f.fileno())
    temp.replace(path)


def sha256(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def normalize(text):
    return ''.join(c for c in str(text).upper() if c.isascii() and c.isalnum())


def recognize(model, image):
    import cv2
    pred = model.run(cv2.cvtColor(image, cv2.COLOR_BGR2RGB), return_confidence=True)[0]
    probs = [float(p) for p in pred.char_probs[:len(pred.plate)]] if pred.char_probs is not None else []
    confidence = sum(probs) / len(probs) if probs else None
    return normalize(pred.plate), confidence


def vote(crops):
    votes = {}
    for crop in crops:
        text = crop['text']
        if text:
            votes.setdefault(text, []).append(crop['confidence'])
    if not votes:
        return '', None
    text = max(votes, key=lambda k: (len(votes[k]), sum(v or 0 for v in votes[k]), k))
    scores = [v for v in votes[text] if v is not None]
    return text, sum(scores) / len(scores) if scores else None


def main(root):
    start = time.monotonic()
    status = {'status': 'running', 'phase': 'starting', 'completed': 0, 'total': 0,
              'progress': 0., 'elapsed_seconds': 0., 'eta_seconds': None, 'error': None}
    lock = threading.Lock()
    stopped = threading.Event()
    phase_start = [time.monotonic()]
    def update(phase, completed=0, total=0, progress=0, error=None, state='running'):
        with lock:
            if status['phase'] != phase:
                phase_start[0] = time.monotonic()
            status.update(status=state, phase=phase, completed=completed, total=total,
                          progress=progress, elapsed_seconds=round(time.monotonic() - start, 1),
                          eta_seconds=round((time.monotonic() - phase_start[0]) * (total - completed) / completed, 1)
                          if 0 < completed < total else None, error=error)
            atomic(root / 'status.json', status)
    def heartbeat():
        while not stopped.wait(5):
            with lock:
                status['elapsed_seconds'] = round(time.monotonic() - start, 1)
                if 0 < status['completed'] < status['total']:
                    status['eta_seconds'] = round((time.monotonic() - phase_start[0]) * (status['total'] - status['completed']) / status['completed'], 1)
                atomic(root / 'status.json', status)
    threading.Thread(target=heartbeat, daemon=True).start()
    try:
        update('reading request')
        request = json.loads((root / 'request.json').read_text())
        source = Path(request['source_path'])
        update('verifying source')
        if sha256(source) != request['source_sha256']:
            raise ValueError('Source checksum does not match the queued clip')
        import cv2
        from fast_plate_ocr import LicensePlateRecognizer
        tracks = request['tracks']
        by_frame = {}
        bounds = {}
        for track in tracks:
            ds = sorted(track['detections'], key=lambda d: d['frame'])
            if not ds:
                continue
            bounds[track['id']] = (ds[0]['frame'], ds[-1]['frame'])
            for d in ds:
                by_frame.setdefault(d['frame'], []).append((track['id'], d))
        chosen = {}
        capture = cv2.VideoCapture(str(source))
        if not capture.isOpened():
            raise ValueError('Cannot open source video')
        total = int(request['meta']['frame_count'])
        frame = 0
        last_update = 0
        try:
            while True:
                ok, image = capture.read()
                if not ok:
                    break
                for track_id, d in by_frame.get(frame, []):
                    h, w = image.shape[:2]
                    x1, y1 = max(0, math.floor(d['x_min'])), max(0, math.floor(d['y_min']))
                    x2, y2 = min(w, math.ceil(d['x_max'])), min(h, math.ceil(d['y_max']))
                    if x2 <= x1 or y2 <= y1:
                        continue
                    crop = image[y1:y2, x1:x2]
                    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
                    sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var())
                    score = sharpness * math.sqrt((x2-x1) * (y2-y1))
                    first, last = bounds[track_id]
                    bin_id = min(4, (frame-first)*5 // max(1, last-first+1))
                    key = (track_id, bin_id)
                    if key not in chosen or score > chosen[key][0]:
                        chosen[key] = (score, crop.copy(), {'frame': frame, 'timestamp_ms': d.get('timestamp_ms'),
                            'box': [x1, y1, x2, y2], 'sharpness': sharpness})
                frame += 1
                if time.monotonic() - last_update >= 2:
                    update('selecting crops', min(frame, total), total, .05 + .55 * min(frame / max(total, 1), 1))
                    last_update = time.monotonic()
        finally:
            capture.release()
        if frame != total:
            raise ValueError(f'Source frame count mismatch: decoded {frame}, expected {total}')
        update('loading OCR model', progress=.6)
        model = LicensePlateRecognizer(MODEL, device='cpu')
        selected = sorted(chosen.items())
        output = {t['id']: [] for t in tracks}
        for i, ((track_id, _), (_, image, details)) in enumerate(selected, 1):
            text, confidence = recognize(model, image)
            details.update(text=text, confidence=confidence)
            output[track_id].append(details)
            update('recognizing crops', i, len(selected), .6 + .35 * i / len(selected))
        update('verifying source', progress=.96)
        if sha256(source) != request['source_sha256']:
            raise ValueError('Source changed during OCR')
        results = []
        for track in tracks:
            crops = sorted(output[track['id']], key=lambda c: c['frame'])
            text, confidence = vote(crops)
            results.append({'id': track['id'], 'text': text, 'confidence': confidence, 'crops': crops})
        atomic(root / 'result.json', {'schema': 'plate-ocr-result/v1', 'source_sha256': request['source_sha256'],
               'track_fingerprint': request['track_fingerprint'], 'model': MODEL, 'tracks': results})
        update('complete', len(selected), len(selected), 1., state='complete')
    except BaseException as exc:
        update('failed', error=str(exc), state='failed')
        traceback.print_exc()
        raise
    finally:
        stopped.set()


if __name__ == '__main__':
    main(Path(sys.argv[1]))
