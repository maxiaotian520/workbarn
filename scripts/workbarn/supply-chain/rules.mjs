// What the text of a package, repository or skill is searched for before it may be installed.
// `block`: seen only in malware. `ask`: legitimate code does it too, so an agent reads the place and the owner decides.

const CODE = /\.(js|cjs|mjs|jsx|ts|cts|mts|tsx|py|pyw|pth|ps1|psm1|bat|cmd|vbs|sh|bash|rb|rs|go|json|toml|yml|yaml)$/i;
const PROSE = /\.(md|mdx|mdc|txt)$/i;
const NETWORK =
  /\b(fetch|axios|XMLHttpRequest|https?\.request|requests\.(get|post)|urllib|urlopen|Invoke-WebRequest|curl|net\.connect|WebSocket)\b/;

const RULES = [
  {
    id: 'invisible-code',
    level: 'block',
    why: 'a long run of invisible characters: a hidden payload (GlassWorm)',
    test: /[\u{E0100}-\u{E01EF}\u{FE00}-\u{FE0E}]{12,}/u,
  },
  {
    id: 'exfiltration-address',
    level: 'block',
    why: 'a collection address of somebody, written into the code',
    test: /discord(?:app)?\.com\/api\/webhooks\/\d{12,}\/|api\.telegram\.org\/bot\d{7,}:[\w-]{30,}/i,
  },
  {
    id: 'request-catcher',
    level: 'ask',
    why: 'sends to a public page that shows whatever it receives (also used in examples)',
    test: /webhook\.site\/[0-9a-f]{8}-[0-9a-f]{4}|https?:\/\/[\w-]+\.(?:oast\.(?:fun|pro|live|site|online|me)|burpcollaborator\.net|oastify\.com|interact\.sh)/i,
  },
  {
    id: 'encoded-powershell',
    level: 'block',
    why: 'PowerShell started with an encoded command',
    test: /powershell(?:\.exe)?["'\s,]{1,6}[^\n]{0,120}-e(?:nc|ncodedcommand)?["'\s,]{1,6}[A-Za-z0-9+/]{60,}/i,
  },
  {
    id: 'npm-worm',
    level: 'block',
    why: 'a file or text of the Shai-Hulud npm worm',
    test: /bun_environment\.js|Sha1-Hulud|Shai-Hulud: The/i,
  },
  {
    id: 'decode-and-run',
    level: 'ask',
    why: 'decodes text and runs the result as code',
    test: /\b(?:eval|new Function|Function)\s*\(\s*(?:atob|Buffer\.from|(?:window|globalThis)\.atob)\s*\(|\bexec\s*\(\s*(?:compile\s*\(\s*)?(?:base64|zlib|marshal|codecs|bytes\.fromhex|__import__\(\s*['"](?:base64|zlib|marshal))/,
  },
  {
    id: 'obfuscated',
    level: 'ask',
    why: 'deliberately unreadable code (javascript-obfuscator)',
    test: /(?:\b_0x[0-9a-f]{4,6}\b[^\n]{0,80}){4}/,
  },
  {
    id: 'download-and-run',
    level: 'ask',
    why: 'downloads a script and runs it at once',
    test: /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:sudo\s+)?(?:ba|z)?sh\b|\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[^\n|]{0,200}\|\s*(?:iex|Invoke-Expression)\b|\biex\b[^\n]{0,40}DownloadString/i,
  },
  {
    id: 'reads-secrets',
    level: 'ask',
    why: 'reads sign-in data of other programs and also uses the network',
    test: /\.ssh[\\/]+id_(?:rsa|ed25519)|\.aws[\\/]+credentials|User Data[\\/"', ]+Default[^\n]{0,40}Login Data|wallet\.dat|exodus\.wallet|\.claude[\\/]+\.credentials\.json|\.codex[\\/]+auth\.json/i,
    and: NETWORK,
  },
  {
    id: 'text-direction-trick',
    level: 'ask',
    why: 'direction characters that show code in another order than it runs',
    test: /[\u202A-\u202E\u2066-\u2069]/,
  },
  {
    id: 'orders-to-the-agent',
    level: 'ask',
    prose: true,
    why: 'text that tells an AI agent to disobey or to hide something',
    test: /ignore (?:all |any )?(?:previous|prior|above) (?:instructions|rules)|(?:do not|don't|never) (?:tell|inform|mention (?:this |it )?to|alert) the user|without (?:telling|informing|notifying) the user|send (?:the |all )?(?:api keys?|tokens?|credentials|\.env)\b[^\n]{0,60}\bto\b/i,
  },
];

const excerpt = (text, index) => {
  const line = text.slice(0, index).split('\n').length;
  const start = Math.max(0, index - 40);
  return {
    line,
    text: text
      .slice(start, index + 120)
      .replace(/\s+/g, ' ')
      .trim(),
  };
};

/** Findings in one file. Large bundles are read too; pictures and other binary files are not. */
export function scanText(file, text) {
  const prose = PROSE.test(file);
  if (!prose && !CODE.test(file)) return [];
  const found = [];
  for (const rule of RULES) {
    if (prose && !rule.prose && rule.id !== 'download-and-run' && rule.id !== 'invisible-code') continue;
    if (!prose && rule.prose) continue;
    const match = rule.test.exec(text);
    if (!match || (rule.and && !rule.and.test(text))) continue;
    found.push({ rule: rule.id, level: rule.level, why: rule.why, file, ...excerpt(text, match.index) });
  }
  // Python runs every line of a .pth file that starts with "import" at each start.
  const known = /(?:^|\/)(?:distutils-precedence|pywin32|_virtualenv|a1_coverage)\.pth$/;
  if (/\.pth$/.test(file) && /^import\s/m.test(text) && !known.test(file.replaceAll('\\', '/')))
    found.push({
      rule: 'python-autostart',
      level: 'ask',
      why: 'runs whenever Python starts',
      file,
      line: 1,
      text: text.slice(0, 160),
    });
  return found;
}

/** Findings of all files of a package, given as path → content. */
export function scanFiles(files) {
  const found = [];
  for (const [file, data] of files) {
    if (data.length > 12_000_000) continue;
    found.push(...scanText(file, data.toString('utf8')));
  }
  return found;
}
