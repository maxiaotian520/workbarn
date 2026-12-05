"""Checks what is about to be published, and refuses it when it holds a secret, a private file or a private word.

    python tools/publish/check.py               check the committed tree (HEAD)
    python tools/publish/check.py --pre-push    used by tools/hooks/pre-push: checks every commit being pushed

Three checks:

1. Paths that must never be published (local data, build output, private notes, key files).
2. Secrets: API keys, tokens, private keys. Known fake values used by the tests are listed, as SHA-256, in
   tools/publish/known-test-values.txt.
3. Private words: one regular expression per line (case-insensitive, `#` starts a comment) in a file that is not
   part of the repository: the path in WORKBARN_PRIVATE_PATTERNS, or `.private/patterns.txt`. Put your own name,
   company, device names and local paths there. Without the file this check is skipped; set
   `git config workbarn.requirePrivatePatterns true` to make a missing file an error.

Exit code 0 when clean, 1 when something was found. Findings show the place and a masked excerpt only.
"""

import hashlib
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ZERO = '0' * 40

FORBIDDEN_PATHS = [
    r'^(data|runtime|releases|\.updates|\.tmp|\.private|\.build-cache|node_modules)/',
    r'(^|/)(Explanation|PROJECT_MAP)\.md$',
    r'^PLAN-[^/]*\.md$',
    r'\.(sqlite|sqlite3|pem|pfx|p12|keystore)$',
    r'(^|/)\.env(\.(?!example$)[^/]*)?$',
    r'(^|/)(credentials|token|tokens|secrets?)\.json$',
]
SECRETS = {
    'api key': r'\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}',
    'github token': r'\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}',
    'google key': r'\bAIza[0-9A-Za-z_-]{35}\b',
    'google oauth secret': r'GOCSPX-[A-Za-z0-9_-]{20,}',
    'google client id': r'\b\d{10,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com',
    'slack token': r'\bxox[abprs]-[A-Za-z0-9-]{10,}',
    'aws key': r'\bAKIA[0-9A-Z]{16}\b',
    'private key': r'-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----',
    'tailscale key': r'\btskey-[a-z]+-[A-Za-z0-9]{12,}',
    'jwt': r'\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}',
    'bearer token': r'[Bb]earer [A-Za-z0-9._-]{32,}',
}
BINARY = ('.png', '.jpg', '.jpeg', '.gif', '.ico', '.icns', '.webp', '.woff', '.woff2', '.ttf', '.otf', '.wasm', '.pdf', '.mp4', '.zip')
LOCK_FILES = ('bun.lock', 'Cargo.lock', 'package-lock.json')
SELF = 'tools/publish/'


def git(*args, data=None):
    return subprocess.run(['git', '-c', 'core.quotepath=false', *args], cwd=ROOT, input=data, stdout=subprocess.PIPE, check=True).stdout


def known_test_values():
    path = os.path.join(ROOT, 'tools', 'publish', 'known-test-values.txt')
    if not os.path.exists(path):
        return set()
    with open(path, encoding='utf-8') as handle:
        return {line.strip() for line in handle if line.strip() and not line.startswith('#')}


def private_patterns():
    path = os.environ.get('WORKBARN_PRIVATE_PATTERNS') or os.path.join(ROOT, '.private', 'patterns.txt')
    if not os.path.exists(path):
        required = subprocess.run(['git', 'config', '--bool', 'workbarn.requirePrivatePatterns'], cwd=ROOT, stdout=subprocess.PIPE).stdout.strip() == b'true'
        if required:
            sys.exit('publish check: the private word list is missing: ' + path)
        print('publish check: no private word list (' + path + '), that check is skipped')
        return []
    with open(path, encoding='utf-8') as handle:
        return [re.compile(line.strip(), re.I) for line in handle if line.strip() and not line.lstrip().startswith('#')]


def mask(value):
    return value[:4] + '…(' + str(len(value)) + ' characters)'


class Checker:
    def __init__(self):
        self.secrets = {kind: re.compile(pattern) for kind, pattern in SECRETS.items()}
        self.forbidden = [re.compile(pattern, re.I) for pattern in FORBIDDEN_PATHS]
        self.private = private_patterns()
        self.known = known_test_values()
        self.findings = []
        self.seen = set()

    def report(self, kind, place, excerpt):
        key = (kind, place, excerpt)
        if key not in self.seen:
            self.seen.add(key)
            self.findings.append('  [%s] %s  %s' % (kind, place, excerpt))

    def path(self, path, where):
        if any(pattern.search(path) for pattern in self.forbidden):
            self.report('private path', where + path, '')

    def text(self, path, text, where):
        if path.lower().endswith(BINARY) or os.path.basename(path) in LOCK_FILES:
            return
        own = path.startswith(SELF)
        for number, line in enumerate(text.split('\n'), 1):
            line = line[:4000]
            place = '%s%s:%d' % (where, path, number)
            if not own:
                for kind, pattern in self.secrets.items():
                    for match in pattern.finditer(line):
                        value = match.group(0)
                        if hashlib.sha256(value.encode('utf-8')).hexdigest() not in self.known:
                            self.report(kind, place, mask(value))
            for pattern in self.private:
                for match in pattern.finditer(line):
                    self.report('private word', place, mask(match.group(0)))

    def tree(self, commit):
        names = [name for name in git('ls-tree', '-r', '--name-only', '-z', commit).decode('utf-8').split('\0') if name]
        for name in names:
            self.path(name, '')
        wanted = [name for name in names if not name.lower().endswith(BINARY) and os.path.basename(name) not in LOCK_FILES]
        output = git('cat-file', '--batch', data=''.join('%s:%s\n' % (commit, name) for name in wanted).encode('utf-8'))
        offset = 0
        for name in wanted:
            end = output.index(b'\n', offset)
            header = output[offset:end].split()
            size = int(header[2])
            body = output[end + 1:end + 1 + size]
            offset = end + 1 + size + 1
            try:
                self.text(name, body.decode('utf-8'), '')
            except UnicodeDecodeError:
                continue

    def commit_changes(self, commit):
        """Lines a commit adds, so a secret that was added and later removed is still caught."""
        short = commit[:9] + ' '
        patch = git('show', '--format=', '--unified=0', '--no-color', '--no-ext-diff', commit).decode('utf-8', 'replace')
        path = ''
        added = []
        for line in patch.split('\n'):
            if line.startswith('+++ '):
                if path and added:
                    self.text(path, '\n'.join(added), short)
                path = line[6:] if line.startswith('+++ b/') else ''
                added = []
                if path:
                    self.path(path, short)
            elif line.startswith('+') and path:
                added.append(line[1:])
        if path and added:
            self.text(path, '\n'.join(added), short)


def main():
    checker = Checker()
    if '--pre-push' in sys.argv:
        for line in sys.stdin.read().splitlines():
            parts = line.split()
            if len(parts) != 4 or parts[1] == ZERO:
                continue
            local, remote = parts[1], parts[3]
            checker.tree(local)
            span = [local, '--not', '--remotes'] if remote == ZERO else [remote + '..' + local]
            commits = git('rev-list', *span).decode().split()
            for commit in commits:
                # The tip is already covered by the full check of its tree.
                if commit != local:
                    checker.commit_changes(commit)
    else:
        checker.tree('HEAD')
    if checker.findings:
        print('publish check: %d finding(s). Nothing may be published until these are gone:' % len(checker.findings))
        print('\n'.join(checker.findings[:200]))
        return 1
    print('publish check: clean')
    return 0


if __name__ == '__main__':
    sys.exit(main())
