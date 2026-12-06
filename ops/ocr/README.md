# OCR worker and benchmark

The worker reads `request.json` from a job directory and writes `status.json` and `result.json` there. It reads the original clip and saved box detections; it does not rerun segmentation. The worker verifies the source SHA-256 before and after processing. It chooses at most one crop from each of five temporal intervals per track, ranking crops by sharpness and size. It does not save crop images. Each result records its frame, timestamp, bounding box, sharpness, predicted text, and confidence. A track suggestion is the most frequent nonempty normalized prediction; confidence is the mean character confidence of the matching predictions. Suggestions require human review.

Install the dependencies in `requirements.txt` in a Python 3.10 or newer environment. The first model load downloads its weights and configuration. Model inference runs on CPU.

For a benchmark, prepare a JSON array of labelled crop images. Image paths are relative to the manifest:

```json
[{"image":"crops/example.jpg","text":"N 1234 AB"}]
```

Run `python ops/ocr/benchmark.py path/to/manifest.json --output path/to/results.json`. Install PaddleOCR and its CPU runtime separately to include its text recognition model. The report records normalized exact-match accuracy, character error rate, throughput, and per-image predictions. It reports performance only on the supplied crops; use a representative held-out set for comparisons.
