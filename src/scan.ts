import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export interface Todo {
  /** Path relative to the repository root, with `/` separators. */
  file: string;
  line: number;
  /** The keyword found, like `TODO` or `FIXME`. */
  tag: string;
  /** The text after the keyword, without comment markers. */
  text: string;
  /** Owner written in the comment, like `alice` in `TODO(alice):`. */
  owner: string | undefined;
  /** Who last changed the line, from git blame. */
  author: string;
  authorEmail: string;
  /** Commit that last changed the line (all zeros when not committed yet). */
  commit: string;
  /** When the line was last changed, in milliseconds since the epoch. */
  date: number;
  /** Whole days since `date`. */
  ageDays: number;
}

export interface ScanOptions {
  cwd: string;
  /** Keywords to look for. Matched case-sensitively as whole words. */
  tags: readonly string[];
  /** Git pathspec globs to search (default: every tracked file). */
  include?: readonly string[];
  /** Git pathspec globs to skip. */
  exclude?: readonly string[];
  /** Only these files (like the files a pull request changed). */
  files?: readonly string[];
  /** Only report keywords that appear in a comment. Default `true`. */
  commentsOnly?: boolean;
  /** "Now", for computing ages. Default `Date.now()`. */
  now?: number;
  /** Skip vendored and generated files. Default `true`. */
  skipVendored?: boolean;
}

export interface ScanResult {
  /** The TODOs found, oldest first. */
  todos: Todo[];
  /** TODOs left out by a `stale-todo-ignore` comment. */
  ignored: number;
  /** Files with TODOs that were skipped as vendored or generated. */
  skippedFiles: string[];
}

/** Runs git and returns stdout. Exit code 1 is allowed (git grep's "no matches"). */
export function git(args: readonly string[], cwd: string, allowExit1 = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 1024 * 1024 * 512, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        if (allowExit1 && error.code === 1 && !stderr.trim()) return resolve("");
        return reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`));
      }
      resolve(stdout);
    });
  });
}

export interface GrepHit {
  file: string;
  line: number;
  content: string;
}

/** Parses `git grep -n -z` output: `path\0line\0content` (or `path\0line:content` on older git). */
export function parseGrep(output: string): GrepHit[] {
  const hits: GrepHit[] = [];
  for (const row of output.split(/\r?\n/)) {
    if (!row) continue;
    const [file, rest = "", ...more] = row.split("\0");
    let lineNo: string;
    let content: string;
    if (more.length > 0) {
      lineNo = rest;
      content = more.join("\0");
    } else {
      const colon = rest.indexOf(":");
      if (colon === -1) continue;
      lineNo = rest.slice(0, colon);
      content = rest.slice(colon + 1);
    }
    const line = Number(lineNo);
    if (file && Number.isInteger(line)) hits.push({ file, line, content });
  }
  return hits;
}

/** Comment starters for most languages: `//`, `#`, `/*`, `*`, `--`, `<!--`, `;`, `%`, `'`, `{#`, `{{!`, `"""`. */
const COMMENT_BEFORE =
  /(?:(?<!\b(?:https?|wss?|ftp|file|ssh|git):)\/\/|\/\*|<!--|\{#|\{\{!|"""|'''|^\s*(?:\*|#|--|;|%|'|REM\b))/i;
/** These also start comments after code, but mean something else in many languages: `a = 1; s = "TODO"`. */
const COMMENT_AFTER_CODE = /#|--|;|%/g;

/** Is the keyword at `index` inside a comment? */
function inComment(line: string, index: number, length: number): boolean {
  const before = line.slice(0, index);
  if (COMMENT_BEFORE.test(before)) return true;
  const after = line.slice(index + length);
  // Between a real comment starter and the keyword, no string is left open.
  return [...before.matchAll(COMMENT_AFTER_CODE)].some((m) => {
    const quote = openQuote(before.slice(m.index + m[0].length));
    return quote === undefined || !after.includes(quote);
  });
}

/** The quote character of a string still open at the end of `text`. Apostrophes in words don't count. */
function openQuote(text: string): string | undefined {
  let open: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (open !== undefined) {
      if (c === "\\") i++;
      else if (c === open) open = undefined;
    } else if (c === '"' || c === "`" || (c === "'" && !/\w/.test(text[i - 1] ?? ""))) open = c;
  }
  return open;
}

export interface ParsedTodo {
  tag: string;
  text: string;
  owner: string | undefined;
}

/** Finds the first keyword in a line and pulls out its owner and text. */
export function parseTodo(content: string, tags: readonly string[], commentsOnly = true): ParsedTodo | undefined {
  const cleanTags = tags.filter(Boolean);
  if (cleanTags.length === 0) return undefined;
  const line = content.replace(/\r$/, "");
  const escaped = cleanTags.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const tagRe = new RegExp(`(?<![\\w$])(${escaped})(?![\\w$])`, "g");
  for (let m = tagRe.exec(line); m; m = tagRe.exec(line)) {
    if (commentsOnly && !inComment(line, m.index, m[0].length)) continue;
    const tail = /^(?:\s*\(([^)]*)\))?\s*[:\-–—]?\s*(.*)$/.exec(line.slice(m.index + m[0].length))!;
    const text = tail[2]!
      .replace(/\s*(?:\*\/\}?|-->|#\}|--\}\}|\}\}|"""|''')\s*$/, "")
      .trim();
    const owner = tail[1]?.trim().replace(/^@/, "") || undefined;
    return { tag: m[1]!, text, owner };
  }
  return undefined;
}

export interface BlameLine {
  commit: string;
  author: string;
  authorEmail: string;
  /** Seconds since the epoch. */
  time: number;
}

/** Parses `git blame --line-porcelain` output into a map of final line number → commit info. */
export function parsePorcelain(output: string): Map<number, BlameLine> {
  const lines = new Map<number, BlameLine>();
  let current: { line: number; info: Partial<BlameLine> } | undefined;
  for (const row of output.split("\n")) {
    if (current === undefined || /^[0-9a-f]{40,64} \d+ \d+/.test(row)) {
      const header = /^([0-9a-f]{40,64}) \d+ (\d+)/.exec(row);
      if (header) current = { line: Number(header[2]), info: { commit: header[1]! } };
      continue;
    }
    if (row.startsWith("\t")) {
      const { commit = "", author = "", authorEmail = "", time = 0 } = current.info;
      lines.set(current.line, { commit, author, authorEmail, time });
      current = undefined;
    } else if (row.startsWith("author ")) current.info.author = row.slice(7);
    else if (row.startsWith("author-mail ")) current.info.authorEmail = row.slice(12).replace(/^<|>$/g, "");
    else if (row.startsWith("author-time ")) current.info.time = Number(row.slice(12));
  }
  return lines;
}

/** Runs `fn` over `items` with at most `limit` running at once. */
async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

const DAY = 24 * 60 * 60 * 1000;
const UNCOMMITTED = /^0+$/;

/** Paths that are almost always vendored or generated. */
const VENDORED_PATH =
  /(?:^|\/)(?:node_modules|bower_components|vendor|vendored|third[_-]party|Pods|Carthage)\/|\.min\.(?:js|mjs|cjs|css)$|\.(?:pb|g|generated)\.\w+$/;
/** Headers code generators write at the top of a file. */
const GENERATED_HEADER = /@generated\b|\bDO NOT EDIT\b|\bauto-?generated\b/i;

/** Which of `files` are vendored or generated: by `linguist-vendored` / `linguist-generated` in .gitattributes, path, or header. */
export async function vendoredFiles(cwd: string, files: readonly string[]): Promise<Set<string>> {
  const attrs = new Map<string, boolean>();
  for (let i = 0; i < files.length; i += 50) {
    const out = await git(["check-attr", "-z", "linguist-vendored", "linguist-generated", "--", ...files.slice(i, i + 50)], cwd).catch(() => "");
    const parts = out.split("\0");
    for (let j = 0; j + 2 < parts.length; j += 3) {
      const [file, , value] = [parts[j]!, parts[j + 1]!, parts[j + 2]!];
      if (value === "set" || value === "true") attrs.set(file, true);
      else if ((value === "unset" || value === "false") && !attrs.get(file)) attrs.set(file, false);
    }
  }
  const skipped = new Set<string>();
  for (const file of files) {
    const attr = attrs.get(file);
    if (attr === false) continue;
    if (attr === true || VENDORED_PATH.test(file) || hasGeneratedHeader(join(cwd, file))) skipped.add(file);
  }
  return skipped;
}

function hasGeneratedHeader(path: string): boolean {
  try {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(4096);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const head = buf.toString("utf8", 0, n).slice(0, 2000).split(/\r?\n/).slice(0, 5).join("\n");
      return GENERATED_HEADER.test(head);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

const IGNORE = "stale-todo-ignore";

/** Finds TODO-style comments with git grep and dates each one with git blame. Oldest first. */
export async function scan(options: ScanOptions): Promise<Todo[]> {
  return (await scanReport(options)).todos;
}

/** Like {@link scan}, plus what was ignored or skipped. */
export async function scanReport(options: ScanOptions): Promise<ScanResult> {
  const { cwd, commentsOnly = true, skipVendored = true } = options;
  const tags = options.tags.filter(Boolean);
  const now = options.now ?? Date.now();
  const empty: ScanResult = { todos: [], ignored: 0, skippedFiles: [] };
  if (tags.length === 0) return empty;
  if (options.files && options.files.length === 0) return empty;

  let targetFiles = options.files;
  if (targetFiles && options.include && options.include.length > 0) {
    const lsOut = await git(["ls-files", "-z", "--", ...options.include.map((g) => `:(glob)${g}`)], cwd);
    const allowed = new Set(lsOut.split("\0").filter(Boolean));
    targetFiles = targetFiles.filter((f) => allowed.has(f));
    if (targetFiles.length === 0) return empty;
  }

  const excludeSpecs = (options.exclude ?? []).map((g) => `:(glob,exclude)${g}`);
  const pathspecBatches: string[][] = [];
  if (targetFiles) {
    for (let i = 0; i < targetFiles.length; i += 100) {
      pathspecBatches.push([...targetFiles.slice(i, i + 100).map((f) => `:(literal)${f}`), ...excludeSpecs]);
    }
  } else {
    const pathspecs = [...(options.include ?? []).map((g) => `:(glob)${g}`), ...excludeSpecs];
    if (pathspecs.length > 0 && pathspecs.every((p) => p.startsWith(":(glob,exclude)"))) pathspecs.unshift(".");
    pathspecBatches.push(pathspecs);
  }

  const pattern = tags.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const grepChunks = await Promise.all(
    pathspecBatches.map((pathspecs) =>
      Promise.all([
        git(["grep", "-n", "-z", "-I", "--no-color", "-w", "-E", "-e", pattern, "--", ...pathspecs], cwd, true),
        git(["grep", "-n", "-z", "-I", "--no-color", "-F", "-e", IGNORE, "--", ...pathspecs], cwd, true),
      ]),
    ),
  );
  const out = grepChunks.map(([hits]) => hits).join("\n");
  const ignoreOut = grepChunks.map(([, ignores]) => ignores).join("\n");

  // `stale-todo-ignore` skips its own line, `-next-line` the line after it, `-file` the whole file.
  const ignoredLines = new Set<string>();
  const ignoredFiles = new Set<string>();
  for (const hit of parseGrep(ignoreOut)) {
    if (hit.content.includes(`${IGNORE}-file`)) ignoredFiles.add(hit.file);
    else if (hit.content.includes(`${IGNORE}-next-line`)) ignoredLines.add(`${hit.line + 1}:${hit.file}`);
    else ignoredLines.add(`${hit.line}:${hit.file}`);
  }

  let ignored = 0;
  const byFile = new Map<string, Array<GrepHit & ParsedTodo>>();
  for (const hit of parseGrep(out)) {
    const todo = parseTodo(hit.content, tags, commentsOnly);
    if (!todo) continue;
    if (ignoredFiles.has(hit.file) || ignoredLines.has(`${hit.line}:${hit.file}`)) {
      ignored++;
      continue;
    }
    const list = byFile.get(hit.file) ?? [];
    list.push({ ...hit, ...todo });
    byFile.set(hit.file, list);
  }

  const skippedFiles = skipVendored ? [...(await vendoredFiles(cwd, [...byFile.keys()]))] : [];
  for (const file of skippedFiles) byFile.delete(file);

  const files = [...byFile.keys()];
  let ignoreRevsFile = join(cwd, ".git-blame-ignore-revs");
  if (files.length > 0 && !existsSync(ignoreRevsFile)) {
    const top = (await git(["rev-parse", "--show-toplevel"], cwd).catch(() => "")).replace(/\r?\n$/, "");
    ignoreRevsFile = top ? join(top, ".git-blame-ignore-revs") : "";
  }
  const ignoreRevs = ignoreRevsFile && existsSync(ignoreRevsFile) ? ["--ignore-revs-file", ignoreRevsFile] : [];
  const blames = await pool(files, 8, async (file) => {
    const hits = byFile.get(file)!;
    const blamed = new Map<number, BlameLine>();
    try {
      for (let i = 0; i < hits.length; i += 100) {
        const ranges = hits.slice(i, i + 100).flatMap((h) => ["-L", `${h.line},${h.line}`]);
        const blame = (extra: readonly string[]) => git(["blame", "--line-porcelain", "-w", "-M", ...extra, ...ranges, "--", file], cwd);
        // git rejects a whole ignore-revs file over one bad line, like an abbreviated hash.
        const out = await blame(ignoreRevs).catch((error: unknown) => (ignoreRevs.length > 0 ? blame([]) : Promise.reject(error)));
        const chunk = parsePorcelain(out);
        for (const [line, info] of chunk) blamed.set(line, info);
      }
      return blamed;
    } catch {
      // Untracked or unreadable: treat every line as new.
      return new Map<number, BlameLine>();
    }
  });

  const todos: Todo[] = [];
  files.forEach((file, i) => {
    for (const hit of byFile.get(file)!) {
      const blame = blames[i]!.get(hit.line);
      const uncommitted = !blame || UNCOMMITTED.test(blame.commit);
      const date = uncommitted ? now : blame.time * 1000;
      todos.push({
        file,
        line: hit.line,
        tag: hit.tag,
        text: hit.text,
        owner: hit.owner,
        author: uncommitted ? "Not committed yet" : blame.author,
        authorEmail: uncommitted ? "" : blame.authorEmail,
        commit: blame?.commit ?? "0".repeat(40),
        date,
        ageDays: Math.max(0, Math.floor((now - date) / DAY)),
      });
    }
  });
  todos.sort((a, b) => a.date - b.date || a.file.localeCompare(b.file) || a.line - b.line);
  return { todos, ignored, skippedFiles: skippedFiles.sort() };
}
