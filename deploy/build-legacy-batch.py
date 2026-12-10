#!/usr/bin/env python3
"""Build a reviewed, hashed archive import batch from a read-only legacy JSON export.
Never connects to the source or target database. Keep the input and output protected.
"""
import argparse
import hashlib
import json
from pathlib import Path

TABLES = (
    'cr_shift_logs', 'cr_shift_log_revisions', 'cr_handovers',
    'cr_handover_work_orders', 'cr_handover_unit_conditions',
    'cr_acknowledgements', 'cr_board_items', 'cr_shifts', 'vendor_master',
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--table', required=True, choices=TABLES)
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--output-dir', type=Path, required=True)
    args = parser.parse_args()
    rows = json.loads(args.input.read_text(encoding='utf-8'))
    if not isinstance(rows, list) or any(not isinstance(r, dict) or not r.get('id') for r in rows):
        raise SystemExit('Expected an array of source objects with stable id values')
    args.output_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    batch = []
    size = 0
    part = 1

    def write_batch():
        nonlocal part, batch, size
        if not batch:
            return
        path = args.output_dir / f'{args.table}-{part:04d}.json'
        # Exclusive creation: do not overwrite a reviewed export.
        with path.open('x', encoding='utf-8') as stream:
            json.dump(batch, stream, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        path.chmod(0o600)
        batch, size = [], 0
        part += 1

    for row in rows:
        raw = json.dumps(row, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)
        if len(raw) > 200_000:
            raise SystemExit('Source row exceeds import limit; preserve separately and review')
        item = {'table': args.table, 'source_id': str(row['id']), 'snapshot': row,
                'sha256': hashlib.sha256(raw.encode()).hexdigest()}
        count = len(json.dumps(item, ensure_ascii=False).encode())
        if len(batch) >= 100 or size + count > 4_500_000:
            write_batch()
        batch.append(item)
        size += count
    write_batch()
    print(f'{len(rows)} source rows prepared in {part - 1} protected review batch(es); no import performed.')


if __name__ == '__main__':
    main()
