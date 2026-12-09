import fs from 'node:fs';
import path from 'node:path';

// No \b before gh: raw JSON lines escape newlines, so a later line of a command starts with `\ngh`.
const PR_CREATE_COMMAND = /gh\s+pr\s+create\b/;
const PR_URL = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/gi;
const NEWLINE = 0x0a;
// How far GitHub's creation time may be outside the run of a command that created a PR without
// printing its URL.
const UNLINKED_WINDOW_MS = 2 * 60 * 1000;
const NOT_CREATING = /--(?:help|dry-run|web)\b/;
const TOOL_USE_ID = /"tool_use_id":"([^"]+)"/;

export function normalizePrUrl(url) {
  const match = new RegExp(PR_URL.source, 'i').exec(url);
  if (!match) throw new TypeError(`Not a pull request URL: ${url}`);
  return `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`.toLowerCase();
}

// "owner/name", lowercase.
export function repoSlug(prUrl) {
  return normalizePrUrl(prUrl).split('/').slice(3, 5).join('/');
}

// For caches: a failed write just means computing it again next time.
export function writeJsonAtomically(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(value));
    fs.renameSync(temporary, file);
  } catch {
    fs.rmSync(temporary, { force: true });
  }
}

const INDEX_VERSION = 4;

/**
 * Finds the session that ran `gh pr create` for this PR, searching `projects` in every dir of `configDirs`.
 * Returns null when no transcript on this machine created it.
 *
 * Transcripts are big, so which PRs each one created is cached in `indexFile`
 * and only transcripts whose size or mtime changed are read again.
 *
 * When the output of `gh pr create` was cut, e.g. by `| tail`, the transcript has no URL for the
 * PR. Then `pullRequest()` is asked for the PR's { createdAt, headRefName } on GitHub, and a
 * creation without a URL on that branch at about that time counts, unless --repo or
 * `repoOf(cwd)`, the repo checked out in the session's folder, names another repo.
 */
export function findCreatorSession(
  prUrl,
  { configDirs, indexFile, pullRequest = () => null, repoOf = () => null },
) {
  const target = normalizePrUrl(prUrl);
  const index = readTranscripts(configDirs, indexFile);
  const creator =
    findCreator(target, index) ?? findUnlinkedCreator(target, { pullRequest, repoOf }, index);
  if (!creator) return null;

  const session = followHandoffs(creator.transcript);
  return {
    sessionId: session.sessionId,
    title: session.title,
    cwd: session.cwd,
    createdAt: new Date(creator.createdAt).toISOString(),
    configDir: creator.configDir,
  };
}

// The index entry and config dir of every transcript, by its absolute path. The index is keyed
// the same way, so one index serves every config dir.
function readTranscripts(configDirs, indexFile) {
  const known = readIndex(indexFile);
  const files = {};
  const transcripts = new Map();
  let changed = false;
  for (const configDir of configDirs) {
    const projectsDir = path.join(configDir, 'projects');
    for (const file of fs.globSync('*/*.jsonl', { cwd: projectsDir })) {
      const transcript = path.join(projectsDir, file);
      const stat = fs.statSync(transcript);
      const mtimeMs = Math.floor(stat.mtimeMs);
      const { size } = stat;
      let entry = known[transcript];
      if (entry?.mtimeMs !== mtimeMs || entry.size !== size) {
        entry = { mtimeMs, size, ...scanTranscript(transcript) };
        changed = true;
      }
      files[transcript] = entry;
      transcripts.set(transcript, { configDir, entry });
    }
  }
  if (changed || Object.keys(known).length !== Object.keys(files).length) {
    writeIndex(indexFile, files);
  }
  return transcripts;
}

function findCreator(target, index) {
  let creator = null;
  for (const [transcript, { configDir, entry }] of index) {
    const created = entry.prs[target];
    // Forks copy the creation, but no pr-links, so the original linked the PR first.
    if (created && (!creator || created.linkedAt < creator.linkedAt)) {
      creator = { transcript, configDir, ...created };
    }
  }
  return creator;
}

// GitHub is only asked when some transcript has a creation without a URL.
function findUnlinkedCreator(target, { pullRequest, repoOf }, index) {
  const candidates = [...index].flatMap(([transcript, { configDir, entry }]) =>
    entry.unlinked.map((creation) => ({ transcript, configDir, ...creation })),
  );
  if (candidates.length === 0) return null;
  const pr = pullRequest();
  const prCreatedAt = Date.parse(pr?.createdAt);
  if (!pr?.headRefName || Number.isNaN(prCreatedAt)) return null;
  const repo = repoSlug(target);
  const creator = candidates.find(
    (creation) =>
      prCreatedAt >= creation.startedAt - UNLINKED_WINDOW_MS &&
      prCreatedAt <= creation.at + UNLINKED_WINDOW_MS &&
      creation.branches.includes(pr.headRefName) &&
      (creation.repo ?? (creation.cwd && repoOf(creation.cwd)) ?? repo) === repo,
  );
  return creator && { ...creator, createdAt: creator.at };
}

// Which PRs this transcript created, { [prUrl]: { linkedAt, createdAt } }, and its creations whose
// output has no PR URL, [{ startedAt, at, branches, repo, cwd }].
function scanTranscript(file) {
  const buffer = fs.readFileSync(file);
  const { times: createdTimes, unlinked } = creations(file, buffer);
  const linkTimes = prLinkTimes(buffer);
  const prs = {};
  for (const [url, links] of linkTimes) {
    const created = createdTimes.get(url);
    if (created) prs[url] = { linkedAt: Math.min(...links), createdAt: Math.min(...created) };
  }
  return { prs, unlinked };
}

function readIndex(indexFile) {
  if (!indexFile) return {};
  try {
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    return index.version === INDEX_VERSION ? index.files : {};
  } catch {
    return {};
  }
}

function writeIndex(indexFile, files) {
  if (indexFile) writeJsonAtomically(indexFile, { version: INDEX_VERSION, files });
}

// Link times per PR URL (lowercase).
function prLinkTimes(buffer) {
  const times = new Map();
  for (const record of recordsContaining(buffer, '"prUrl":"')) {
    if (record.type !== 'pr-link' || typeof record.prUrl !== 'string') continue;
    pushTo(times, record.prUrl.toLowerCase(), Date.parse(record.timestamp));
  }
  return times;
}

// Creation times per PR URL (lowercase), and the creations without a URL.
function creations(file, buffer) {
  const sessionId = path.basename(file, '.jsonl');
  const subagentDir = path.join(file.slice(0, -'.jsonl'.length), 'subagents');
  const subagentFiles = fs
    .globSync('*.jsonl', { cwd: subagentDir })
    .map((name) => path.join(subagentDir, name));
  const times = new Map();
  const unlinked = [];
  for (const transcript of [file, ...subagentFiles]) {
    const bytes = transcript === file ? buffer : fs.readFileSync(transcript);
    // Cheap before decoding; misses only a command with more than one space before "create".
    if (!bytes.includes('pr create')) continue;
    // tool_use id → the command, until its result
    const commands = new Map();
    // A cut result has neither the command nor a gitOperation, so it is found by the id of its
    // command. readRecords is lazy, so commands already holds every command above the line.
    const lines = (line) =>
      PR_CREATE_COMMAND.test(line) ||
      line.includes('"gitOperation"') ||
      (commands.size > 0 && commands.has(line.match(TOOL_USE_ID)?.[1]));
    for (const record of readRecords(bytes.toString('utf8'), lines)) {
      for (const block of contentBlocks(record)) {
        const command = block.input?.command ?? '';
        if (
          record.type === 'assistant' &&
          block.type === 'tool_use' &&
          block.name === 'Bash' &&
          PR_CREATE_COMMAND.test(command)
        ) {
          commands.set(block.id, { call: ghCall(command), record });
        }
        const run =
          record.type === 'user' && block.type === 'tool_result' && commands.get(block.tool_use_id);
        if (!run) continue;
        commands.delete(block.tool_use_id);
        const at = Date.parse(record.timestamp);
        const urls = createdPrUrls(record);
        for (const url of urls) pushTo(times, url, at);
        // Whether it created anything is left to GitHub's creation time: the exit code and the
        // output belong to the whole command, not to the gh call.
        // A fork copies the original's records with the original's id; subagents carry their
        // parent's. Without a pr-link to tell them apart, the copy must not count.
        const own = !run.record.sessionId || run.record.sessionId === sessionId;
        if (urls.length === 0 && own && !NOT_CREATING.test(run.call)) {
          unlinked.push({ startedAt: Date.parse(run.record.timestamp), at, ...target(run) });
        }
      }
    }
  }
  return { times, unlinked };
}

// Where the PR went: the branch the session was on and any named with --head or -H, the repo
// named with --repo or -R, and the session's folder.
function target({ call, record }) {
  const named = [...call.matchAll(/(?:--head[=\s]|-H\s)\s*["']?([^\s"']+)/g)]
    .map((match) => match[1].replace(/^[^:]+:/, ''))
    .filter((branch) => !branch.startsWith('$'));
  const repo = call
    .match(/(?:--repo[=\s]|-R\s)\s*["']?([^\s"']+)/)?.[1]
    ?.replace(/\.git$/, '')
    .split('/')
    .slice(-2)
    .join('/')
    .toLowerCase();
  return {
    branches: [...new Set([record.gitBranch, ...named].filter(Boolean))],
    repo: repo?.includes('/') ? repo : null,
    cwd: record.cwd ?? null,
  };
}

// The gh call alone, without what the command runs before or after it.
function ghCall(command) {
  const start = command.search(PR_CREATE_COMMAND);
  return command.slice(start).split(/[|;&\n]/)[0];
}

// One gh call can create several PRs; gitOperation only names the last one.
function createdPrUrls(record) {
  const result = record.toolUseResult;
  if (result?.gitOperation?.pr?.action !== 'created') return [];
  return (result.stdout ?? '').match(PR_URL)?.map((url) => url.toLowerCase()) ?? [];
}

function pushTo(map, key, value) {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

function followHandoffs(file) {
  const seen = new Set();
  let session = readSession(file);
  while (session.continuedIn && !seen.has(session.continuedIn)) {
    seen.add(session.continuedIn);
    const next = path.join(path.dirname(file), `${session.continuedIn}.jsonl`);
    if (!fs.existsSync(next)) break;
    const nextSession = readSession(next);
    // A handoff that never ran leaves a transcript with a title but no conversation, so no cwd.
    if (!nextSession.cwd) break;
    file = next;
    session = nextSession;
  }
  return session;
}

function readSession(file) {
  const buffer = fs.readFileSync(file);
  const last = (marker) => recordsContaining(buffer, marker).at(-1);
  const sessionId = path.basename(file, '.jsonl');
  return {
    sessionId,
    title:
      last('"type":"custom-title"')?.customTitle || last('"type":"ai-title"')?.aiTitle || sessionId,
    cwd: lastCwd(buffer),
    continuedIn: last('"type":"continued-in"')?.continuedInSessionId ?? null,
  };
}

function lastCwd(buffer) {
  const marker = Buffer.from('"cwd":"');
  for (let at = buffer.lastIndexOf(marker); at !== -1; at = buffer.lastIndexOf(marker, at - 1)) {
    const cwd = lineAt(buffer, at).record?.cwd;
    if (cwd) return cwd;
  }
  return null;
}

// Searching the raw bytes avoids decoding and splitting whole transcripts.
function recordsContaining(buffer, text) {
  const marker = Buffer.from(text);
  const records = [];
  for (let at = buffer.indexOf(marker); at !== -1; ) {
    const { record, end } = lineAt(buffer, at);
    if (record) records.push(record);
    at = buffer.indexOf(marker, end);
  }
  return records;
}

function lineAt(buffer, at) {
  const start = buffer.lastIndexOf(NEWLINE, at) + 1;
  const newline = buffer.indexOf(NEWLINE, at);
  const end = newline === -1 ? buffer.length : newline;
  return { record: parse(buffer.subarray(start, end).toString('utf8')), end };
}

function* readRecords(text, lineFilter) {
  for (const line of text.split('\n')) {
    if (!lineFilter(line)) continue;
    const record = parse(line);
    if (record) yield record;
  }
}

function contentBlocks(record) {
  const content = record.message?.content;
  return Array.isArray(content) ? content : [];
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
