# Tools

- `pull_recordings.py` — copy recordings off a node over USB (`pip install pyserial`).
  `--list` to see what's stored, `--out DIR` to save, `--delete` to remove each
  recording from the node once it's saved.
- `make_samples.py` — write synthetic recordings in the node's format, for
  testing analysis code without hardware. They are clearly fake: node `test-node`.
