#!/usr/bin/env node
/**
 * Stands before npm, npx, bun, bunx, uv, uvx, pip and cargo: whatever would bring in packages that were not checked
 * yet is checked first (vet.mjs); everything else goes straight to the real tool.
 *
 *   node guard.mjs <tool> [arguments]   used by the commands in runtime/guard, which come first in Workbarn's PATH
 *   node guard.mjs --hook               Claude Code hook: also sees tools started by their full path, `python -m pip`
 *                                       and scripts piped from the internet into a shell
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COOLDOWN_DAYS, cooldownDate, pythonName } from './registry.mjs';
import { realTool } from './tools.mjs';
import { approved, readLedger, rememberPassed, report, vetNames, vetPackages, vetRepository } from './vet.mjs';

const HOME_INDEX =
  /^https:\/\/(?:registry\.npmjs\.org|(?:files\.pythonhosted|pypi)\.org|download\.pytorch\.org)(?:\/|$)/;

/** Options that are followed by a value; the value must not be taken for a package. */
const WITH_VALUE = {
  npm: '--registry --prefix --tag --omit --include -w --workspace -C --dir --cache --userconfig --loglevel --install-strategy --cpu --os --libc --before --min-release-age -c --call --cwd --filter --backend --linker --config --concurrent-scripts --network-concurrency --cafile --cache-dir --minimum-release-age',
  uv: '-r --requirement -c --constraint --constraints --override --overrides -i --index-url --default-index --extra-index-url --index -f --find-links -p --python -t --target --prefix --python-version --python-platform --directory --project --extra --group --no-group --only-group --package --no-extra --link-mode --index-strategy --keyring-provider --resolution --prerelease --config-file --cache-dir --color --env-file --exclude-newer -m --module --with --with-requirements --with-editable --from -P --upgrade-package --reinstall-package --refresh-package --config-settings -C --no-binary --only-binary --no-build-package --no-binary-package --platform --abi --implementation -d --dest --progress-bar --root --src --tag --branch --rev --script --torch-backend --build-constraint --trusted-host --timeout --retries --proxy --log --exists-action --report',
  cargo:
    '--version --vers --git --branch --tag --rev --path --root --registry --index -F --features --profile --target --target-dir -j --jobs --manifest-path -p --package --rename --color --config -Z',
};
const FAMILY = { npx: 'npm', bun: 'npm', bunx: 'npm', pnpm: 'npm', yarn: 'npm', uvx: 'uv', pip: 'uv' };

/** Splits arguments into words and options. With `stopAtWord` the rest after the first word is left alone. */
function split(family, args, stopAtWord = false) {
  const valued = new Set(WITH_VALUE[family].split(' '));
  const words = [];
  const options = [];
  let first = args.length;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === '--') {
      words.push(...args.slice(at + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      if (!words.length) first = at;
      words.push(arg);
      if (stopAtWord) break;
    } else if (arg.includes('=')) options.push([arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]);
    else if (valued.has(arg)) options.push([arg, args[++at] ?? '']);
    else options.push([arg, true]);
  }
  const all = (...names) => options.filter(([name]) => names.includes(name)).map(([, value]) => value);
  // `first`: where the first word stands; the same text can come earlier as the value of an option.
  return { words, all, first };
}

const local = (word) => /^(?:\.{1,2}(?:[\\/]|$)|[A-Za-z]:[\\/]|[\\/]|~[\\/]|file:|link:|workspace:)/.test(word);

function above(cwd, relative) {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const file = path.join(dir, relative);
    if (fs.existsSync(file)) return file;
    if (dir === path.dirname(dir)) return null;
  }
}
const localCommand = (cwd, name) =>
  ['', '.cmd', '.exe', '.bunx'].some((end) => above(cwd, path.join('node_modules', '.bin', name + end)));

/** What a command would install: names to look up, folders whose lock file counts. `null` when it installs nothing. */
export function installOf(tool, args, cwd = process.cwd()) {
  const family = FAMILY[tool] ?? tool;
  if (args.some((arg) => arg === '--help' || arg === '-h') && !['npx', 'bunx', 'uvx'].includes(tool)) return null;
  const plan = { ecosystem: 'npm', names: [], locks: [], requirements: [], indexes: [], local: [] };
  const add = (words) => {
    for (const word of words) (local(word) ? plan.local : plan.names).push(word);
  };
  const once = (list) => {
    const { words, all } = split('npm', list, true);
    const packages = all('-p', '--package').filter((value) => typeof value === 'string');
    if (packages.length) add(packages);
    else if (words[0] && !localCommand(cwd, words[0])) add([words[0]]);
    plan.indexes.push(...all('--registry'));
    return plan.names.length || plan.local.length ? plan : null;
  };

  if (family === 'npm') {
    if (tool === 'npx' || tool === 'bunx') return once(args);
    const { words, all, first } = split('npm', args);
    const [command, ...rest] = words;
    if (tool === 'yarn' && !command) return { ...plan, locks: [cwd] };
    const known =
      tool === 'bun'
        ? /^(?:install|i|add|a|update|create|c|x)$/
        : /^(?:install|i|in|ins|inst|insta|instal|isnt|isnta|isntal|isntall|add|ci|clean-install|ic|install-clean|it|install-test|cit|update|up|upgrade|udpate|exec|x|dlx|create|init|innit)$/;
    if (!known.test(command ?? '')) return null;
    const after = args.slice(first + 1);
    if (/^(?:exec|x|dlx)$/.test(command)) return once(after);
    if (/^(?:create|c|init|innit)$/.test(command)) {
      const [starter] = split('npm', after, true).words;
      if (!starter || local(starter)) return null;
      const [, scope, name = ''] = /^(@[^/@]+)?\/?(.*)$/.exec(starter);
      add([
        scope
          ? `${scope}/create${name && !name.startsWith('@') ? `-${name}` : name}`
          : starter.includes('/')
            ? `github:${starter}`
            : `create-${name}`,
      ]);
      return plan;
    }
    plan.indexes.push(...all('--registry'));
    const folder = all('--cwd', '--prefix', '-C', '--dir').find((value) => typeof value === 'string');
    if (/^(?:update|up|upgrade|udpate)$/.test(command))
      return { ...plan, names: rest, update: path.resolve(cwd, folder ?? '.') };
    add(rest);
    if (!rest.length) plan.locks.push(path.resolve(cwd, folder ?? '.'));
    return plan;
  }

  if (family === 'uv') {
    plan.ecosystem = 'PyPI';
    const python = (list, withWords = true) => {
      const { words, all } = split('uv', list);
      if (withWords) add(words);
      add(all('--with', '--from').flatMap((value) => String(value).split(',')));
      add(all('-e', '--editable', '--with-editable').filter((value) => typeof value === 'string'));
      plan.requirements.push(...all('-r', '--requirement', '--with-requirements'));
      plan.indexes.push(
        ...all('-i', '--index-url', '--default-index', '--extra-index-url', '--index', '-f', '--find-links').map(
          (value) => String(value).replace(/^[\w-]+=(?=http)/, '')
        )
      );
      return plan;
    };
    const any = (value) =>
      value.names.length || value.local.length || value.requirements.length || value.locks.length ? value : null;
    const one = (list) => {
      const { words, all, first } = split('uv', list, true);
      python(list.slice(0, first), false);
      if (words[0] && !all('--from').length) add([words[0].replace(/@latest$/, '').replace('@', '==')]);
      return any(plan);
    };
    if (tool === 'uvx') return one(args);
    if (tool === 'pip') {
      const { words, first } = split('uv', args, true);
      return /^(?:install|download|wheel)$/.test(words[0] ?? '') ? any(python(args.slice(first + 1))) : null;
    }
    const outer = split('uv', args, true);
    const [command] = outer.words;
    const after = args.slice(outer.first + 1);
    const inner = split('uv', after, true);
    const [second] = inner.words;
    const deeper = after.slice(inner.first + 1);
    if (command === 'pip')
      return /^(?:install|sync)$/.test(second ?? '')
        ? any(
            second === 'sync' ? { ...python(deeper, false), requirements: split('uv', deeper).words } : python(deeper)
          )
        : null;
    if (command === 'tool')
      return second === 'run' ? one(deeper) : /^(?:install|upgrade)$/.test(second ?? '') ? any(python(deeper)) : null;
    if (command === 'add') return any(python(after));
    if (command === 'sync' || command === 'lock') return { ...plan, locks: [cwd] };
    if (command === 'run') return any(python(after.slice(0, inner.first), false));
    return null;
  }

  plan.ecosystem = 'crates.io';
  const { words, all } = split(
    'cargo',
    args.filter((arg) => !arg.startsWith('+'))
  );
  const [command, ...rest] = words;
  if (/^(?:build|b|check|c|test|t|run|r|clippy|bench|doc|fetch|vendor)$/.test(command ?? '')) {
    const manifest = all('--manifest-path')[0];
    const lock = above(manifest ? path.dirname(path.resolve(cwd, manifest)) : cwd, 'Cargo.lock');
    return lock ? { ...plan, locks: [path.dirname(lock)], refresh: true } : null;
  }
  if (!/^(?:install|add|update)$/.test(command ?? '')) return null;
  if (command === 'update') return rest.length ? { ...plan, names: rest } : null;
  plan.names.push(...all('--git').map((url) => `git+${url}`));
  if (all('--path').length) return null;
  const [version] = all('--version', '--vers');
  if (!plan.names.length)
    plan.names.push(...rest.map((name) => (version && !name.includes('@') ? `${name}@${version}` : name)));
  return plan.names.length ? plan : null;
}

/** `owner/repo[@ref]` when a package is named by its GitHub repository. */
export function repositoryOf(spec) {
  const text = spec.replace(/^[A-Za-z0-9._-]+(?:\[[^\]]*\])?\s*@\s*(?=git\+|https?:)/, '');
  const url =
    /^(?:git\+)?(?:https?|ssh|git):\/\/(?:git@)?github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[@#]([\w./-]+))?(?:#.*)?$/.exec(
      text
    );
  const short = /^(?:github:)?([A-Za-z0-9][\w.-]*\/[\w.-]+?)(?:#([\w./-]+))?$/.exec(text);
  const found = url ?? short;
  return found ? found[1] + (found[2] ? `@${found[2]}` : '') : null;
}

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

/** Packages of a project folder: those in its lock file, and names in its manifest that the lock file does not have. */
export function projectPackages(ecosystem, dir) {
  const locked = [];
  const missing = [];
  if (ecosystem === 'npm') {
    for (const [, name, version] of read(path.join(dir, 'bun.lock')).matchAll(
      /^\s+"[^"\n]+": \["((?:@[^/"\n]+\/)?[^@"\n]+)@(\d[^"\n]*)"/gm
    ))
      locked.push({ ecosystem, name, version });
    const lock = read(path.join(dir, 'package-lock.json'));
    for (const [where, entry] of Object.entries(lock ? (JSON.parse(lock).packages ?? {}) : {}))
      if (where.includes('node_modules/') && !entry.link && entry.version)
        locked.push({
          ecosystem,
          name: entry.name ?? where.split('node_modules/').pop(),
          version: entry.version,
          scripts: Boolean(entry.hasInstallScript),
        });
    const manifest = JSON.parse(read(path.join(dir, 'package.json')) || '{}');
    const names = new Set(locked.map((item) => item.name));
    const wanted = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies };
    for (const [name, range] of Object.entries(wanted))
      if (!names.has(name) && !/^(?:workspace|file|link|catalog|patch):/.test(range))
        missing.push(/^npm:/.test(range) ? range.slice(4) : /[:/]/.test(range) ? range : `${name}@${range}`);
  } else if (ecosystem === 'PyPI') {
    for (const [, name, version] of read(path.join(dir, 'uv.lock')).matchAll(
      /\[\[package\]\]\r?\nname = "([^"]+)"\r?\nversion = "([^"]+)"\r?\nsource = \{ registry/g
    ))
      locked.push({ ecosystem, name, version });
    const listed = /^dependencies\s*=\s*\[([\s\S]*?)^\]/m.exec(read(path.join(dir, 'pyproject.toml')))?.[1] ?? '';
    const names = new Set(locked.map((item) => pythonName(item.name)));
    for (const [, spec] of listed.matchAll(/["']([^"'\n]+)["']/g))
      if (!names.has(pythonName(/^[\w.-]+/.exec(spec)?.[0] ?? ''))) missing.push(spec);
  } else {
    for (const [, name, version] of read(path.join(dir, 'Cargo.lock')).matchAll(
      /\[\[package\]\]\r?\nname = "([^"]+)"\r?\nversion = "([^"]+)"\r?\nsource = "registry/g
    ))
      locked.push({ ecosystem, name, version });
  }
  return { locked, missing };
}

function requirementNames(file, seen = new Set()) {
  if (seen.has(file)) return [];
  seen.add(file);
  if (/pyproject\.toml$/.test(file)) return projectPackages('PyPI', path.dirname(file)).missing;
  return read(file)
    .split(/\r?\n/)
    .flatMap((line) => {
      const text = line
        .replace(/(?:^|\s)#.*$/, '')
        .replace(/\s+--hash=\S+|\s*\\$/g, '')
        .trim();
      const nested = /^(?:-r|--requirement)[\s=]+(.+)$/.exec(text);
      if (nested) return requirementNames(path.resolve(path.dirname(file), nested[1]), seen);
      return !text || text.startsWith('-') ? [] : [text];
    });
}

/** Brings Cargo.lock up to date after an edit of a Cargo.toml. Reads and downloads only; nothing is compiled. */
function refreshCargoLock(dir) {
  const { file, prefix } = realTool('cargo');
  const metadata = (...more) =>
    spawnSync(file, [...prefix, 'metadata', '--format-version', '1', ...more], {
      cwd: dir,
      stdio: 'ignore',
      windowsHide: true,
      timeout: 300_000,
    }).status === 0;
  if (!metadata('--locked', '--offline')) metadata();
}

/** Carries out the check of a plan. */
export async function check(plan, cwd = process.cwd()) {
  const results = [];
  const other = (name, reason) =>
    results.push(approved({ ecosystem: 'url', name, version: 'as-given', verdict: 'ask', reasons: [reason] }));
  for (const url of plan.indexes)
    if (!HOME_INDEX.test(String(url)))
      other(String(url), 'packages would come from this place instead of the public registry');
  for (const name of plan.local)
    if (/\.(?:whl|tgz|tar\.gz|zip|crate)$/i.test(name))
      other(name, `a downloaded archive; check it first with: ${VET} file:${name}`);
  const names = [
    ...plan.names,
    ...plan.requirements.flatMap((file) => requirementNames(path.resolve(cwd, String(file)))),
  ];
  for (const dir of plan.locks) {
    if (plan.refresh) refreshCargoLock(dir);
    const { locked, missing } = projectPackages(plan.ecosystem, dir);
    results.push(...(await vetPackages(locked, { recheck: false })));
    names.push(...missing);
  }
  if (plan.update) {
    const { locked, missing } = projectPackages(plan.ecosystem, plan.update);
    const wanted = plan.names.length ? [] : [...new Set(locked.map((item) => item.name))];
    names.push(
      ...missing,
      ...(plan.ecosystem === 'npm'
        ? Object.entries(JSON.parse(read(path.join(plan.update, 'package.json')) || '{}').dependencies ?? {})
            .map(([name, range]) => `${name}@${range}`)
            .filter((spec) => !/[:]/.test(spec))
        : wanted)
    );
  }
  const plain = [];
  for (const name of new Set(names)) {
    const foreign = /:\/\/|^git[+@]|^github:/.test(name) || (plan.ecosystem === 'npm' && /^[^@][^/]*\//.test(name));
    if (!foreign) plain.push(name.replace(/^npm:/, ''));
    else {
      const repository = repositoryOf(name);
      if (repository) results.push(approved(await vetRepository(repository)));
      else other(name, 'does not come from the public registry');
    }
  }
  const index = plan.indexes.map(String).filter((url) => HOME_INDEX.test(url) && /pytorch/.test(url));
  if (!plain.length) return results;
  const named = await vetNames(plan.ecosystem, plain, { index });
  return Object.assign([...results, ...named], { young: named.young });
}

/** `text`: why the command may not run. `cooldown`: the real tool must pass over versions that are too young. */
export async function decide(tool, args, cwd) {
  const plan = installOf(tool, args, cwd);
  if (!plan) return {};
  // Connectors start through npx/uvx many times a day; the same line is looked up once a day.
  const run = `run:${tool} ${[...plan.names, ...plan.requirements].join(' ')}`;
  const repeat = !plan.locks.length && !plan.update && !plan.requirements.length;
  if (repeat && Date.now() - Date.parse(readLedger()[run]?.at ?? 0) < 86_400_000) return { cooldown: true };
  let results;
  try {
    results = await check(plan, cwd);
  } catch (error) {
    return { text: `The safety check did not finish, so nothing was installed: ${error.message}` };
  }
  rememberPassed(
    results,
    repeat && !results.young && (tool === 'npx' || tool === 'bunx' || tool === 'uvx') ? run : undefined
  );
  const { verdict, text } = report(results);
  return verdict === 'pass' ? { cooldown: !results.young && !plan.locks.length } : { text };
}

const SHELL_TOOLS = /^(?:npm|npx|pnpm|yarn|bun|bunx|uv|uvx|pip3?|cargo)$/;

/** The commands of a shell line, each as a list of words; here-documents and quoted text are data, not commands. */
export function shellCommands(line) {
  const text = line
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, '$3\n')
    .replace(/@(['"])\r?\n[\s\S]*?\n\1@/g, "''")
    .replace(/[\\`]\r?\n/g, ' ');
  const commands = [[]];
  let word = null;
  let quote = '';
  const end = () => {
    if (word !== null) commands.at(-1).push(word);
    word = null;
  };
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= '';
    } else if (char === '>' || char === '<' || (char === '&' && text[at + 1] === '>')) {
      // A redirection (2>&1, > file, &> file) with its target is not an argument.
      if (/^\d*$/.test(word ?? '')) word = null;
      end();
      at += /^&?[<>]+(?:&[\d-]|&?\s*(?:"[^"]*"|'[^']*'|[^\s;|&()]*))/.exec(text.slice(at))[0].length - 1;
    } else if (/[\n;|&(){}]/.test(char)) {
      end();
      if (commands.at(-1).length) commands.push([]);
    } else if (/\s/.test(char)) end();
    else if (char === '#' && word === null) while (at + 1 < text.length && text[at + 1] !== '\n') at++;
    else word = (word ?? '') + char;
  }
  end();
  return commands.filter((command) => command.length);
}

/** The package tool a command starts, however it is written, with its arguments. */
export function toolOf(words) {
  let at = 0;
  while (
    /^(?:\w+=.*|sudo|env|exec|command|time|nohup|start|do|then|else|if|!|timeout|cmd(?:\.exe)?|\/c|-?\d+[smh]?)$/i.test(
      words[at] ?? ''
    )
  )
    at++;
  const name = (words[at] ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/\.(?:exe|cmd|ps1)$/i, '')
    .toLowerCase();
  if (SHELL_TOOLS.test(name)) return { tool: name === 'pip3' ? 'pip' : name, args: words.slice(at + 1) };
  if (/^(?:python[\d.]*|py)$/.test(name)) {
    const module = words.indexOf('-m', at);
    const mod = words[module + 1];
    if (module > 0 && /^(?:pip|uv)$/.test(mod)) return { tool: mod, args: words.slice(module + 2) };
  }
  return null;
}

const VET = `node "${path.join(path.dirname(fileURLToPath(import.meta.url)), 'vet.mjs')}"`;
const PIPED =
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:\w+\/)*(?:ba|z|da)?sh\b|\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b|\b(?:iex|Invoke-Expression)\b[^\n]{0,30}\b(?:irm|iwr|Invoke-RestMethod|DownloadString)\b/i;

/** Why a shell line may not run, or `null`. Used by the Claude Code hook. */
export async function refusalOfLine(line, cwd) {
  const commands = shellCommands(line);
  const bare = commands.map((words) => words.join(' '));
  const starters = commands.map((words) => words[0]?.toLowerCase());
  if (
    PIPED.test(line) &&
    starters.some((word) => /^(?:curl|wget|irm|iwr|iex|invoke-(?:restmethod|webrequest|expression))$/.test(word))
  )
    return `This downloads a script and runs it unread. Save it to a file, read it, check it with: ${VET} file:<path>, then run the saved file.`;
  let where = cwd;
  for (const words of commands) {
    if (/^(?:cd|set-location|pushd)$/i.test(words[0]) && words[1]) {
      const target = words.at(-1).replace(/^\/([a-z])(?=\/|$)/i, (_, drive) => `${drive}:`);
      where = path.resolve(where, target);
      continue;
    }
    const start = toolOf(words);
    if (!start) continue;
    const { text } = await decide(start.tool, start.args, fs.existsSync(where) ? where : cwd);
    if (text) return text;
  }
  return bare.some((text) => /^git clone\b/.test(text) || /\bgh repo clone\b/.test(text)) ? { note: true } : null;
}

async function hook() {
  let input = '';
  for await (const part of process.stdin) input += part;
  const { tool_input: { command = '' } = {}, cwd = process.cwd() } = JSON.parse(input);
  const refused = await refusalOfLine(command, cwd);
  if (!refused) return;
  const answer =
    typeof refused === 'string'
      ? { permissionDecision: 'deny', permissionDecisionReason: `Workbarn's install check: ${refused}` }
      : {
          additionalContext: `Somebody else's repository: before anything in it is run, installed or used as a skill, check it with: ${VET} github:<owner>/<repo>`,
        };
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...answer } }));
}

/** Makes the real tool choose among the same versions as the check did: none younger than the cooldown. */
export function cooldownFor(tool, args) {
  if (tool === 'npm' || tool === 'npx') return { env: { npm_config_min_release_age: String(COOLDOWN_DAYS) } };
  const flag = `--minimum-release-age=${COOLDOWN_DAYS * 86_400}`;
  if (args.some((arg) => arg.startsWith('--minimum-release-age'))) return {};
  if (tool === 'bunx') return { args: [flag, ...args] };
  if (tool === 'bun') return { args: [args[0], flag, ...args.slice(1)] };
  // In a uv project the date would be written into its lock file.
  if (tool === 'uvx' || (tool === 'uv' && /^(?:pip|tool)$/.test(args[0])))
    return { env: { UV_EXCLUDE_NEWER: cooldownDate() } };
  if (tool === 'pip') return { env: { PIP_UPLOADED_PRIOR_TO: cooldownDate() } };
  return {};
}

async function main([tool, ...args]) {
  if (tool === '--hook') return hook();
  const { text, cooldown } = await decide(tool, args, process.cwd());
  if (text) {
    console.error(`Workbarn's install check:\n${text}`);
    process.exitCode = 1;
    return;
  }
  const { file, prefix } = realTool(tool);
  const wait = cooldown ? cooldownFor(tool, args) : {};
  const child = spawn(file, [...prefix, ...(wait.args ?? args)], {
    stdio: 'inherit',
    env: { ...process.env, ...wait.env },
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => child.kill(signal));
  child.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => (process.exitCode = code ?? (signal ? 1 : 0)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Workbarn's install check failed: ${error.message}`);
    // A broken check must not stop ordinary work, only installs; those never get this far without an answer.
    process.exitCode = process.argv[2] === '--hook' ? 0 : 1;
  });
