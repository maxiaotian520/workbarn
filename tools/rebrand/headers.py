#!/usr/bin/env python3
"""Licence headers: keeps upstream notices, marks modified files, labels our own files.

KEEP: rerun after merging upstream code (new upstream files need the "modified" line
once we touch them).

    python tools/rebrand/headers.py --own-list FILE [--root DIR] [--dry-run]

--own-list is a text file with one path per line: files written for this project
(not present upstream). Three cases:

1. Upstream file with the upstream header: the header stays byte for byte and one
   line is added under the copyright line stating that the file was modified
   (Apache-2.0 section 4(b)).
2. Our own file that copied the upstream header by habit: the header is replaced
   with ours (MIT).
3. Anything else: left alone. The root LICENSE and NOTICE cover it.
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys

UPSTREAM = re.compile(r'^(?P<lead>\s*(?:\*|//|#)\s*)Copyright\s+\d{4}\s+AionUi \(aionui\.com\)\s*$')
SPDX = re.compile(r'SPDX-License-Identifier:\s*Apache-2\.0')
MODIFIED = 'Modified by The Workbarn Authors.'
OURS = 'Copyright 2026 The Workbarn Authors'


def tracked(root: str) -> 'list[str]':
    out = subprocess.run(
        ['git', '-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
        cwd=root, stdout=subprocess.PIPE, check=True,
    ).stdout.decode('utf-8')
    return sorted({f for f in out.split('\0') if f and os.path.isfile(os.path.join(root, f))})


def process(path: str, own: bool, dry: bool) -> str:
    with open(path, 'rb') as handle:
        raw = handle.read()
    if b'\0' in raw[:4000]:
        return 'skip'
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError:
        return 'skip'
    lines = text.splitlines(keepends=True)
    for index, line in enumerate(lines[:12]):
        match = UPSTREAM.match(line.rstrip('\r\n'))
        if not match:
            continue
        ending = line[len(line.rstrip('\r\n')):]
        lead = match.group('lead')
        if own:
            lines[index] = lead + OURS + ending
            for later in range(index + 1, min(index + 4, len(lines))):
                if SPDX.search(lines[later]):
                    lines[later] = SPDX.sub('SPDX-License-Identifier: MIT', lines[later])
            result = 'own'
        else:
            if index + 1 < len(lines) and MODIFIED in lines[index + 1]:
                return 'kept'
            lines.insert(index + 1, lead + MODIFIED + ending)
            result = 'modified'
        if not dry:
            with open(path, 'wb') as handle:
                handle.write(''.join(lines).encode('utf-8'))
        return result
    return 'none'


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--root', default=os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))
    parser.add_argument('--own-list', required=True)
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    with open(args.own_list, encoding='utf-8') as handle:
        own = {line.strip() for line in handle if line.strip()}
    counts = {}
    for rel in tracked(args.root):
        if rel.startswith(('LICENSES/', 'tools/rebrand/')) or rel in ('LICENSE', 'NOTICE'):
            continue
        result = process(os.path.join(args.root, rel), rel in own, args.dry_run)
        counts[result] = counts.get(result, 0) + 1
    for key in sorted(counts):
        print('%-9s %d' % (key, counts[key]))
    return 0


if __name__ == '__main__':
    sys.exit(main())
