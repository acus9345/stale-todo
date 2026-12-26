import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { run } from "../dist/main.js";
import { formatAge, renderMarkdown } from "../dist/report.js";
import { parseGrep, parsePorcelain, parseTodo, scan } from "../dist/scan.js";

const TAGS = ["TODO", "FIXME", "HACK", "XXX"];
const NOW = Date.parse("2026-10-20T12:00:00Z");

describe("parseTodo()", () => {
  it("finds keywords in comments of many languages", () => {
    assert.deepEqual(parseTodo("  // TODO: handle errors", TAGS), { tag: "TODO", text: "handle errors", owner: undefined });
    assert.deepEqual(parseTodo("# FIXME(alice): flaky on Windows", TAGS), { tag: "FIXME", text: "flaky on Windows", owner: "alice" });
    assert.deepEqual(parseTodo("/* HACK - remove after v2 */", TAGS), { tag: "HACK", text: "remove after v2", owner: undefined });
    assert.deepEqual(parseTodo(" * TODO(@bob) docs", TAGS), { tag: "TODO", text: "docs", owner: "bob" });
    assert.deepEqual(parseTodo("<!-- TODO: add image -->", TAGS), { tag: "TODO", text: "add image", owner: undefined });
    assert.deepEqual(parseTodo("-- XXX", TAGS), { tag: "XXX", text: "", owner: undefined });
    assert.equal(parseTodo("x = 1; // TODO later", TAGS)!.text, "later");
  });

  it("ignores keywords outside comments, and partial words", () => {
    assert.equal(parseTodo('const status = "TODO";', TAGS), undefined);
    for (const code of ['const a = 1; const s = "TODO";', "i--; s = 'TODO';", 'fetch("https://x.dev/TODO")', 'a { color: #fff; content: "TODO"; }']) {
      assert.equal(parseTodo(code, TAGS), undefined, code);
    }
    for (const comment of ["mov eax, 1 ; TODO x", "x = 1 # it's a TODO x", "default://TODO x", 'a = "1" % b % TODO x', "select 1 -- TODO x", '# "a" and "b" TODO x']) {
      assert.equal(parseTodo(comment, TAGS)?.text, "x", comment);
    }
    assert.equal(parseTodo('// see "TODO" list', TAGS)?.tag, "TODO");
    assert.equal(parseTodo("TODO list app", TAGS), undefined);
    assert.equal(parseTodo("// TODOS and TODO_ITEMS", TAGS), undefined);
    assert.equal(parseTodo("TODO list app", TAGS, false)!.text, "list app");
    assert.deepEqual(parseTodo('const status = "TODO"; // TODO: real todo', TAGS), { tag: "TODO", text: "real todo", owner: undefined });
    assert.deepEqual(parseTodo("// TODO: windows line\r", TAGS), { tag: "TODO", text: "windows line", owner: undefined });
    assert.deepEqual(parseTodo("{{!-- TODO: hbs --}} ", TAGS), { tag: "TODO", text: "hbs", owner: undefined });
    assert.deepEqual(parseTodo("{/* TODO: jsx comment */}", TAGS), { tag: "TODO", text: "jsx comment", owner: undefined });
    assert.equal(parseTodo("// TODO: x", []), undefined);
    assert.equal(parseTodo("// TODO: x", [""]), undefined);
    assert.deepEqual(parseTodo("// TODO: x", ["", "TODO"]), { tag: "TODO", text: "x", owner: undefined });
  });
});

describe("parsers", () => {
  it("parses git grep -z output", () => {
    assert.deepEqual(parseGrep("src/a.ts\x0012\x00// TODO x\nb:c.py\x003\x00# FIXME\n"), [
      { file: "src/a.ts", line: 12, content: "// TODO x" },
      { file: "b:c.py", line: 3, content: "# FIXME" },
    ]);
    assert.deepEqual(parseGrep("a.ts\x007:// TODO: y\r\n"), [{ file: "a.ts", line: 7, content: "// TODO: y" }]);
  });

  it("parses git blame --line-porcelain output", () => {
    const sha = "a".repeat(40);
    const out = [
      `${sha} 3 5 1`,
      "author Ada Lovelace",
      "author-mail <ada@example.com>",
      "author-time 1700000000",
      "author-tz +0000",
      "summary first",
      "filename a.ts",
      "\t// TODO: x",
      `${"0".repeat(40)} 9 9 1`,
      "author Not Committed Yet",
      "author-mail <not.committed.yet>",
      "author-time 1800000000",
      "filename a.ts",
      "\t// FIXME",
    ].join("\n");
    const map = parsePorcelain(out);
    assert.deepEqual(map.get(5), { commit: sha, author: "Ada Lovelace", authorEmail: "ada@example.com", time: 1700000000 });
    assert.equal(map.get(9)!.commit, "0".repeat(40));
  });

  it("formats ages", () => {
    assert.equal(formatAge(0), "today");
    assert.equal(formatAge(1), "1 day");
    assert.equal(formatAge(45), "45 days");
    assert.equal(formatAge(200), "6 months");
    assert.equal(formatAge(365), "1 year");
    assert.equal(formatAge(900), "2.5 years");
  });
});

describe("in a git repository", () => {
  let repo: string;
  const git = (args: string[], date?: string) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
    });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const commit = (message: string, date: string, author = "Ada <ada@example.com>") => {
    git(["add", "-A"]);
    git(["-c", "user.name=Ada", "-c", "user.email=ada@example.com", "commit", "-q", "--author", author, "-m", message], date);
  };

  before(() => {
    repo = mkdtempSync(join(tmpdir(), "stale-todo-"));
    git(["init", "-q", "-b", "main"]);
    write("src/old.ts", "export const a = 1; // TODO: remove this hack\n// FIXME(bob): race condition\nconst s = 'TODO';\n");
    write("vendor/lib.js", "// TODO: vendored\n");
    commit("old", "2024-01-15T10:00:00Z");
    write("src/new.py", "# TODO add tests\nprint('hi')\n");
    commit("new", "2026-10-01T10:00:00Z", "Grace <grace@example.com>");
    // Touch an old file without changing the TODO line: blame keeps the old date.
    write("src/old.ts", "export const a = 1; // TODO: remove this hack\n// FIXME(bob): race condition\nconst s = 'TODO';\nexport const b = 2;\n");
    commit("touch", "2026-10-10T10:00:00Z", "Grace <grace@example.com>");
    write("src/wip.ts", "// HACK: not committed yet\n");
  });
  after(() => rmSync(repo, { recursive: true, force: true }));

  it("finds TODOs and dates them with git blame, oldest first", async () => {
    const todos = await scan({ cwd: repo, tags: TAGS, now: NOW });
    assert.deepEqual(
      todos.map((t) => [t.file, t.line, t.tag, t.author, t.ageDays]),
      [
        ["src/old.ts", 1, "TODO", "Ada", 1009],
        ["src/old.ts", 2, "FIXME", "Ada", 1009],
        ["src/new.py", 1, "TODO", "Grace", 19],
      ],
    );
    assert.equal(todos[1]!.owner, "bob");
    const all = await scan({ cwd: repo, tags: TAGS, now: NOW, skipVendored: false });
    assert.ok(all.some((t) => t.file === "vendor/lib.js"));
  });

  it("still dates TODOs when .git-blame-ignore-revs has a line git rejects", async () => {
    write(".git-blame-ignore-revs", "abc1234\n");
    try {
      const todos = await scan({ cwd: repo, tags: TAGS, include: ["src/old.ts"], now: NOW });
      assert.deepEqual(todos.map((t) => t.ageDays), [1009, 1009]);
    } finally {
      rmSync(join(repo, ".git-blame-ignore-revs"));
    }
  });

  it("respects include, exclude and file lists", async () => {
    const ex = await scan({ cwd: repo, tags: TAGS, exclude: ["vendor/**"], now: NOW });
    assert.ok(!ex.some((t) => t.file.startsWith("vendor/")));
    const inc = await scan({ cwd: repo, tags: TAGS, include: ["**/*.py"], now: NOW });
    assert.deepEqual(inc.map((t) => t.file), ["src/new.py"]);
    const only = await scan({ cwd: repo, tags: ["FIXME"], files: ["src/old.ts"], now: NOW });
    assert.deepEqual(only.map((t) => t.tag), ["FIXME"]);
    const both = await scan({ cwd: repo, tags: TAGS, files: ["src/old.ts", "src/new.py"], include: ["**/*.py"], now: NOW });
    assert.deepEqual(both.map((t) => t.file), ["src/new.py"]);
    assert.deepEqual(await scan({ cwd: repo, tags: TAGS, files: ["src/old.ts"], include: ["**/*.py"], now: NOW }), []);
    assert.deepEqual(await scan({ cwd: repo, tags: TAGS, files: [], now: NOW }), []);
  });

  it("runs as an action: outputs, summary, annotations and failure", async () => {
    const outFile = join(repo, "..", `out-${Date.now()}.txt`);
    const summaryFile = join(repo, "..", `summary-${Date.now()}.md`);
    writeFileSync(outFile, "");
    writeFileSync(summaryFile, "");
    const logs: string[] = [];
    const env = {
      GITHUB_WORKSPACE: repo,
      GITHUB_OUTPUT: outFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      GITHUB_REPOSITORY: "acme/app",
      GITHUB_SHA: "abc123",
      INPUT_DAYS: "365",
      INPUT_EXCLUDE: "vendor/**",
      "INPUT_FAIL-ON-STALE": "true",
    };
    const code = await run(env, { log: (l) => logs.push(l), now: NOW });
    assert.equal(code, 1);

    const outputs = readFileSync(outFile, "utf8");
    assert.match(outputs, /^total<<ghadelimiter_[\w-]+\n3\n/m);
    assert.match(outputs, /^stale<<ghadelimiter_[\w-]+\n2\n/m);
    const json = JSON.parse(/^json<<(\S+)\n([\s\S]*?)\n\1$/m.exec(outputs)![2]!);
    assert.equal(json[0].file, "src/old.ts");
    assert.equal(json[0].date, "2024-01-15T10:00:00.000Z");

    const summary = readFileSync(summaryFile, "utf8");
    assert.match(summary, /\*\*2\*\* of \*\*3\*\* TODOs are older than \*\*365 days\*\*/);
    assert.match(summary, /\[src\/old\.ts:1\]\(https:\/\/github\.com\/acme\/app\/blob\/abc123\/src\/old\.ts#L1\)/);
    assert.match(summary, /Ada \(owner: bob\)/);

    assert.ok(logs.some((l) => l.startsWith("::warning file=src/old.ts,line=1,title=Stale TODO (2.8 years old)::remove this hack (last changed by Ada on 2024-01-15)")), logs.join("\n"));
    assert.ok(logs.some((l) => l.startsWith("::error title=stale-todo::2 TODOs are older than 365 days.")));

    assert.equal(await run({ ...env, "INPUT_FAIL-ON-STALE": "false", "INPUT_MAX-STALE": "2" }, { log: () => {}, now: NOW }), 0);
    assert.equal(await run({ ...env, "INPUT_FAIL-ON-STALE": "false", "INPUT_MAX-STALE": "1" }, { log: () => {}, now: NOW }), 1);
    rmSync(outFile);
    rmSync(summaryFile);
  });

  it("limits a pull request to the files it changed", async () => {
    const base = git(["rev-parse", "HEAD~1"]).trim();
    const event = join(repo, "..", `event-${Date.now()}.json`);
    writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base } } }));
    const logs: string[] = [];
    const env = { GITHUB_WORKSPACE: repo, GITHUB_EVENT_PATH: event, "INPUT_ONLY-CHANGED": "true", INPUT_DAYS: "0" };
    assert.equal(await run(env, { log: (l) => logs.push(l), now: NOW }), 0);
    // Only src/old.ts changed since HEAD~1.
    assert.match(logs.at(-1)!, /^Found 2 TODOs, 2 older than 0 days\.$/);
    rmSync(event);
  });

  it("rejects bad inputs", async () => {
    await assert.rejects(run({ GITHUB_WORKSPACE: repo, INPUT_DAYS: "soon" }, { log: () => {} }), /"days" must be a number/);
  });

  it("handles CRLF files, non-ASCII paths, parens in links, subdir path and >100 TODOs in a file", async () => {
    const subRepo = mkdtempSync(join(tmpdir(), "stale-todo-edge-"));
    const subGit = (args: string[], date?: string) =>
      execFileSync("git", args, {
        cwd: subRepo,
        encoding: "utf8",
        env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
      });
    const subWrite = (path: string, text: string) => {
      mkdirSync(dirname(join(subRepo, path)), { recursive: true });
      writeFileSync(join(subRepo, path), text);
    };
    try {
      subGit(["init", "-q", "-b", "main"]);
      subWrite("pkg/src/win.cs", "// TODO: crlf todo\r\nconst string s = \"TODO\"; // TODO: after string\r\n");
      subWrite("pkg/src/café.ts", "// TODO: unicode path\n");
      subWrite("pkg/app/(auth)/login.ts", "// TODO: parens link\n");
      subWrite("pkg/many.ts", Array.from({ length: 120 }, (_, i) => `// TODO: item ${i + 1}`).join("\n") + "\n");
      subWrite("other/skip.ts", "// TODO: outside subdir\n");
      subGit(["add", "-A"]);
      subGit(["-c", "user.name=Ada", "-c", "user.email=ada@example.com", "commit", "-q", "-m", "base"], "2024-01-15T10:00:00Z");

      const base = subGit(["rev-parse", "HEAD"]).trim();
      subWrite("pkg/src/café.ts", "// TODO: unicode path\n// FIXME: added\n");
      subWrite("other/skip.ts", "// TODO: changed outside subdir\n");
      subGit(["add", "-A"]);
      subGit(["-c", "user.name=Ada", "-c", "user.email=ada@example.com", "commit", "-q", "-m", "pr"], "2024-02-01T10:00:00Z");

      const todos = await scan({ cwd: join(subRepo, "pkg"), tags: TAGS, now: NOW });
      assert.equal(todos.length, 125);
      assert.ok(todos.some((t) => t.file === "src/win.cs" && t.line === 1 && t.text === "crlf todo"));
      assert.ok(todos.some((t) => t.file === "src/win.cs" && t.line === 2 && t.text === "after string"));

      const event = join(subRepo, "event.json");
      const outFile = join(subRepo, "out.txt");
      writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base } } }));
      writeFileSync(outFile, "");
      const code = await run(
        {
          GITHUB_WORKSPACE: subRepo,
          GITHUB_EVENT_PATH: event,
          GITHUB_OUTPUT: outFile,
          GITHUB_REPOSITORY: "acme/app",
          GITHUB_SHA: "abc",
          INPUT_PATH: "pkg",
          "INPUT_ONLY-CHANGED": "true",
          INPUT_DAYS: "0",
        },
        { log: () => {}, now: NOW },
      );
      assert.equal(code, 0);
      const outputs = readFileSync(outFile, "utf8");
      assert.match(outputs, /^total<<ghadelimiter_[\w-]+\n2\n/m);

      // Verify parentheses are percent-encoded in Markdown links.
      const outAll = join(subRepo, "out-all.txt");
      writeFileSync(outAll, "");
      await run(
        {
          GITHUB_WORKSPACE: join(subRepo, "pkg"),
          GITHUB_OUTPUT: outAll,
          GITHUB_REPOSITORY: "acme/app",
          GITHUB_SHA: "abc",
          INPUT_INCLUDE: "app/**",
          INPUT_DAYS: "0",
        },
        { log: () => {}, now: NOW },
      );
      const md = readFileSync(outAll, "utf8");
      assert.match(md, /\[app\/\(auth\)\/login\.ts:1\]\(https:\/\/github\.com\/acme\/app\/blob\/abc\/pkg\/app\/%28auth%29\/login\.ts#L1\)/);
      assert.match(outputs, /\[src\/café\.ts:1\]\(https:\/\/github\.com\/acme\/app\/blob\/abc\/pkg\/src\/caf%C3%A9\.ts#L1\)/);

      // Verify .git-blame-ignore-revs at the repository root applies when scanning a subdirectory.
      subWrite("pkg/src/reformatted.ts", "// TODO: original\n");
      subGit(["add", "-A"]);
      subGit(["-c", "user.name=Ada", "-c", "user.email=ada@example.com", "commit", "-q", "-m", "orig"], "2023-01-01T00:00:00Z");
      subWrite("pkg/src/reformatted.ts", "  // TODO: original\n");
      subGit(["add", "-A"]);
      subGit(["-c", "user.name=Bot", "-c", "user.email=bot@example.com", "commit", "-q", "-m", "format"], "2026-10-01T00:00:00Z");
      const formatSha = subGit(["rev-parse", "HEAD"]).trim();
      subWrite(".git-blame-ignore-revs", `${formatSha}\n`);
      subGit(["add", "-A"]);
      subGit(["-c", "user.name=Ada", "-c", "user.email=ada@example.com", "commit", "-q", "-m", "ignore-revs"], "2026-10-02T00:00:00Z");
      const subBlamed = await scan({ cwd: join(subRepo, "pkg"), tags: TAGS, include: ["src/reformatted.ts"], now: NOW });
      assert.equal(subBlamed[0]!.author, "Ada");
    } finally {
      rmSync(subRepo, { recursive: true, force: true });
    }
  });
});

describe("renderMarkdown()", () => {
  it("says so when nothing is stale", () => {
    assert.match(renderMarkdown([], { days: 30, total: 4 }), /No TODOs older than \*\*30 days\*\* \(4 TODOs checked\)/);
  });

  it("escapes brackets in Markdown link labels", () => {
    const md = renderMarkdown(
      [
        {
          file: "app/posts/[id]/page.tsx",
          line: 5,
          tag: "TODO",
          text: "add pagination",
          owner: undefined,
          author: "Ada",
          authorEmail: "ada@example.com",
          commit: "a".repeat(40),
          date: Date.parse("2024-01-15T10:00:00Z"),
          ageDays: 100,
        },
      ],
      { days: 30, total: 1, link: (t) => `https://github.com/acme/app/blob/abc/app/posts/%5Bid%5D/page.tsx#L${t.line}` },
    );
    assert.match(md, /\[app\/posts\/\\\[id\\\]\/page\.tsx:5\]\(https:\/\/github\.com\/acme\/app\/blob\/abc\/app\/posts\/%5Bid%5D\/page\.tsx#L5\)/);
  });
});
