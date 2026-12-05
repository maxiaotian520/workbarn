#!/usr/bin/env python3
"""Rebrand tool: rewrites upstream / former product names to the current brand.

KEEP: reused whenever upstream code is merged in again (run it on the incoming
tree first, then diff). See tools/rebrand/README.md.

Usage:
    python tools/rebrand/rebrand.py scan  [--root DIR]   # report only, no writes
    python tools/rebrand/rebrand.py apply [--root DIR]   # rewrite contents and rename paths
    python tools/rebrand/rebrand.py check [--root DIR]   # exit 1 when a legacy name is left

Rules
-----
* Every case form of the legacy tokens maps to the same case form of the brand:
  ALLCAPS -> BRAND, Capitalised -> Brand, lowercase -> brand.
* Lines that carry an upstream copyright notice are never touched (Apache-2.0
  section 4 requires them to be retained).
* Files listed in PROTECTED are never touched (licence texts, attribution, this tool).
"""
from __future__ import annotations

import argparse
import collections
import os
import re
import subprocess
import sys

BRAND = 'workbarn'

# Legacy tokens. Longer alternatives first so `aionui` wins over `aion`.
# `aionrs` was the upstream built-in agent engine. It is gone; what is left only reads old data,
# so its name becomes a neutral one instead of the brand.
LEGACY = re.compile(r'aionrs|aionui|aion|personalai', re.IGNORECASE)
RETIRED = {'upper': 'LEGACY_AGENT', 'title': 'LegacyAgent', 'lower': 'legacy_agent'}
# What `check` looks for after a rebrand.
LEFTOVER = re.compile(r'aion|personal[ _-]?ai|iofficeai|office-ai|officeai', re.IGNORECASE)

# Lines kept verbatim: upstream copyright notices, and factual references to the
# upstream repositories (the update centre tracks them; attribution names them).
KEEP_LINE = re.compile(r'Copyright\s+(?:\(c\)\s*|©\s*)?\d{4}.*AionUi|iOfficeAI/|rebrand:keep', re.IGNORECASE)
# Files allowed to name the upstream repositories. Anywhere else `check` reports them.
UPSTREAM_REFS_ALLOWED = (
    'README.md',
    'README.zh-CN.md',
    'tests/unit/workbarn/discovery.test.ts',
    'packages/desktop/src/process/services/workbarn/stateStore.ts',
    'packages/desktop/src/process/services/workbarn/IntegrationService.ts',
)

# Paths (relative, forward slashes) that are never rewritten or renamed.
PROTECTED = (
    'NOTICE',
    'LICENSES/',
    'tools/rebrand/',
    'bun.lock',
    'core/Cargo.lock',
)

BINARY_EXT = {
    '.png', '.jpg', '.jpeg', '.gif', '.ico', '.icns', '.webp', '.bmp', '.mp4', '.mov', '.zip', '.gz', '.tgz',
    '.woff', '.woff2', '.ttf', '.otf', '.exe', '.dll', '.node', '.pdb', '.pdf', '.wasm', '.bin', '.7z',
}


def case_map(match: 're.Match[str]') -> str:
    text = match.group(0)
    retired = text.lower() == 'aionrs'
    if text.isupper():
        return RETIRED['upper'] if retired else BRAND.upper()
    if text[0].isupper():
        return RETIRED['title'] if retired else BRAND.capitalize()
    return RETIRED['lower'] if retired else BRAND


def rewrite_line(line: str) -> str:
    if KEEP_LINE.search(line):
        return line
    return LEGACY.sub(case_map, line)


def rewrite_path(rel: str) -> str:
    return LEGACY.sub(case_map, rel)


def is_protected(rel: str) -> bool:
    return any(rel == p or (p.endswith('/') and rel.startswith(p)) for p in PROTECTED)


EXCLUDE: 'tuple[str, ...]' = ()
ONLY: 'tuple[str, ...]' = ()


def list_files(root: str) -> 'list[str]':
    return [f for f in _all_files(root) if not (EXCLUDE and f.startswith(EXCLUDE)) and (not ONLY or f.startswith(ONLY))]


def _all_files(root: str) -> 'list[str]':
    out = subprocess.run(
        ['git', '-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
        cwd=root, stdout=subprocess.PIPE, check=True,
    ).stdout.decode('utf-8')
    files = sorted({f for f in out.split('\0') if f})
    return [f for f in files if os.path.isfile(os.path.join(root, f))]


def read_text(path: str) -> 'str | None':
    if os.path.splitext(path)[1].lower() in BINARY_EXT:
        return None
    with open(path, 'rb') as handle:
        raw = handle.read()
    if b'\0' in raw[:8000]:
        return None
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError:
        return None


TOKEN = re.compile(r'[A-Za-z0-9_$@.:/-]+')


def scan(root: str, verbose: bool) -> int:
    files = list_files(root)
    sources = collections.defaultdict(set)  # new token -> {old tokens}
    existing = set()
    mixed = []
    hits = 0
    touched = 0
    for rel in files:
        if is_protected(rel):
            continue
        text = read_text(os.path.join(root, rel))
        if text is None:
            continue
        file_hit = False
        for number, line in enumerate(text.splitlines(), 1):
            if KEEP_LINE.search(line):
                continue
            for token in TOKEN.findall(line):
                token = token.strip('.:/-')
                if LEGACY.search(token):
                    sources[LEGACY.sub(case_map, token)].add(token)
                else:
                    existing.add(token)
            found = LEGACY.findall(line)
            if found:
                hits += len(found)
                file_hit = True
                low = line.lower()
                if 'aion' in low and 'personalai' in low:
                    mixed.append('%s:%d: %s' % (rel, number, line.strip()[:160]))
        touched += file_hit
    print('files scanned: %d, files with legacy names: %d, occurrences: %d' % (len(files), touched, hits))

    clashes = {new: olds for new, olds in sources.items() if len(olds) > 1}
    shadow = {new: olds for new, olds in sources.items() if new in existing}
    print('\nidentifier clashes (several old names -> one new name): %d' % len(clashes))
    for new, olds in sorted(clashes.items())[: None if verbose else 80]:
        print('  %s <- %s' % (new, ', '.join(sorted(olds))))
    print('\nnew names that already exist: %d' % len(shadow))
    for new, olds in sorted(shadow.items())[: None if verbose else 40]:
        print('  %s <- %s' % (new, ', '.join(sorted(olds))))

    path_targets = collections.defaultdict(list)
    for rel in files:
        path_targets[rewrite_path(rel) if not is_protected(rel) else rel].append(rel)
    path_clashes = {new: olds for new, olds in path_targets.items() if len(olds) > 1}
    renames = sum(1 for new, olds in path_targets.items() if olds[0] != new)
    print('\npath renames: %d, path clashes: %d' % (renames, len(path_clashes)))
    for new, olds in sorted(path_clashes.items()):
        print('  %s <- %s' % (new, ', '.join(olds)))

    print('\nlines naming both the upstream and the former product (review by hand): %d' % len(mixed))
    for item in mixed[: None if verbose else 60]:
        print('  ' + item)
    return 0


def apply(root: str) -> int:
    files = list_files(root)
    changed = 0
    for rel in files:
        if is_protected(rel):
            continue
        path = os.path.join(root, rel)
        text = read_text(path)
        if text is None:
            continue
        lines = text.splitlines(keepends=True)
        new_lines = [rewrite_line(line) for line in lines]
        if new_lines != lines:
            with open(path, 'wb') as handle:
                handle.write(''.join(new_lines).encode('utf-8'))
            changed += 1
    print('files rewritten: %d' % changed)

    moved = 0
    # Deepest paths first so parent directory renames never invalidate a pending child.
    for rel in sorted(files, key=lambda item: (-item.count('/'), item)):
        if is_protected(rel):
            continue
        target = rewrite_path(rel)
        if target == rel:
            continue
        src = os.path.join(root, rel)
        dst = os.path.join(root, target)
        if os.path.exists(dst) and os.path.normcase(src) != os.path.normcase(dst):
            print('SKIP (target exists): %s -> %s' % (rel, target))
            continue
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        os.replace(src, dst)
        moved += 1
    # Remove directories the moves left empty.
    for base, dirs, names in os.walk(root, topdown=False):
        if '.git' in base.split(os.sep) or 'node_modules' in base.split(os.sep):
            continue
        if not os.listdir(base) and LEGACY.search(os.path.relpath(base, root)):
            try:
                os.rmdir(base)
            except OSError:
                pass
    print('paths renamed: %d' % moved)
    return 0


def check(root: str) -> int:
    bad = 0
    for rel in list_files(root):
        if is_protected(rel):
            continue
        if LEFTOVER.search(rel):
            print('PATH %s' % rel)
            bad += 1
        text = read_text(os.path.join(root, rel))
        if text is None:
            continue
        for number, line in enumerate(text.splitlines(), 1):
            if KEEP_LINE.search(line) and ('iofficeai/' not in line.lower() or 'iofficeai/officecli' in line.lower() or rel in UPSTREAM_REFS_ALLOWED):
                continue
            if LEFTOVER.search(line):
                print('%s:%d: %s' % (rel, number, line.strip()[:160]))
                bad += 1
    print('legacy names left: %d' % bad)
    return 1 if bad else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('mode', choices=['scan', 'apply', 'check'])
    parser.add_argument('--root', default=os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))
    parser.add_argument('--verbose', action='store_true')
    parser.add_argument('--exclude', action='append', default=[], help='path prefix to leave out (repeatable)')
    parser.add_argument('--only', action='append', default=[], help='path prefix to limit the run to (repeatable)')
    args = parser.parse_args()
    global EXCLUDE, ONLY
    EXCLUDE = tuple(args.exclude)
    ONLY = tuple(args.only)
    root = os.path.abspath(args.root)
    if args.mode == 'scan':
        return scan(root, args.verbose)
    if args.mode == 'apply':
        return apply(root)
    return check(root)


if __name__ == '__main__':
    sys.exit(main())
