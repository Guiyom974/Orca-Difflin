/**
 * Tests for workspaces (REQ-010): real git worktrees, dirty-removal refusal, diff parsing, folder fallback.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/core/events.js";
import { WorkspaceStore, git, parseUnifiedDiff } from "../src/core/workspaces.js";
import { rmTemp, tempGitProject, tempProject } from "./helpers.js";

test("creates a worktree on od/<id>, diffs it, refuses dirty removal, removes with force", async () => {
  const root = tempGitProject();
  try {
    writeFileSync(join(root, "app.txt"), "one\ntwo\nthree\n");
    await git(["add", "-A"], root);
    await git(["commit", "-q", "-m", "app"], root);
    const store = new WorkspaceStore(root, join(root, ".orca-difflin"), new EventBus(null));
    const ws = await store.create({ id: "t-1", owner: "rui", taskId: "t-1", isolation: "worktree", branchPrefix: "od/" });
    assert.equal(ws.kind, "worktree");
    assert.equal(ws.branch, "od/t-1");
    assert.ok(existsSync(join(ws.path, "app.txt")));
    assert.match(readFileSync(join(root, ".git", "info", "exclude"), "utf-8"), /\/\.orca-difflin\//);

    writeFileSync(join(ws.path, "app.txt"), "one\nTWO\nthree\n");
    writeFileSync(join(ws.path, "new.md"), "# hello\n");
    const diff = await store.diff(ws.id);
    const app = diff.find((f) => f.path === "app.txt")!;
    assert.deepEqual(
      app.hunks[0]!.lines.filter((l) => l.type !== "ctx").map((l) => [l.type, l.text, l.oldNo ?? l.newNo]),
      [["del", "two", 2], ["add", "TWO", 2]],
    );
    assert.equal(diff.find((f) => f.path === "new.md")?.status, "untracked");
    assert.equal((await git(["status", "--porcelain"], root)).trim(), "", "main checkout stays clean");

    await assert.rejects(store.remove(ws.id, false), /uncommitted changes/);
    await store.remove(ws.id, true);
    assert.equal(existsSync(ws.path), false);
    assert.match(await git(["branch", "--list", "od/t-1"], root), /od\/t-1/, "branch is kept");
  } finally {
    rmTemp(root);
  }
});

test("falls back to a folder workspace outside git", async () => {
  const root = tempProject();
  try {
    const store = new WorkspaceStore(root, join(root, ".orca-difflin"), new EventBus(null));
    const ws = await store.create({ id: "ada", owner: "ada", taskId: null, isolation: "worktree", branchPrefix: "od/" });
    assert.equal(ws.kind, "folder");
    assert.equal(ws.path, root);
    assert.deepEqual(await store.diff("ada"), []);
    await assert.rejects(store.create({ id: "../x", owner: null, taskId: null, isolation: "folder", branchPrefix: "od/" }), /invalid workspace id/);
  } finally {
    rmTemp(root);
  }
});

test("parseUnifiedDiff handles added, deleted and binary files", () => {
  const files = parseUnifiedDiff(
    ["diff --git a/x b/x", "new file mode 100644", "--- /dev/null", "+++ b/x", "@@ -0,0 +1,2 @@", "+a", "+b", "diff --git a/y b/y", "deleted file mode 100644", "@@ -1 +0,0 @@", "-gone", "diff --git a/z.png b/z.png", "Binary files a/z.png and b/z.png differ"].join("\n"),
  );
  assert.deepEqual(files.map((f) => [f.path, f.status, f.binary]), [["x", "added", false], ["y", "deleted", false], ["z.png", "modified", true]]);
  assert.deepEqual(files[0]!.hunks[0]!.lines.map((l) => l.newNo), [1, 2]);
});

test("the diff never reads untracked files through a link that leaves the workspace", async () => {
  const root = tempGitProject();
  const outside = mkdtempSync(join(tmpdir(), "od-secret-"));
  let link: string | null = null;
  try {
    writeFileSync(join(outside, "token.json"), '{"token":"do-not-leak"}');
    const store = new WorkspaceStore(root, join(root, ".orca-difflin"), new EventBus(null));
    const ws = await store.create({ id: "t-2", owner: "rui", taskId: "t-2", isolation: "worktree", branchPrefix: "od/" });
    // A junction needs no admin rights on Windows; elsewhere it is an ordinary directory symlink.
    link = join(ws.path, "leak");
    symlinkSync(outside, link, "junction");
    writeFileSync(join(ws.path, "ok.txt"), "fine\n");
    const diff = await store.diff(ws.id);
    assert.equal(diff.find((f) => f.path === "ok.txt")?.status, "untracked");
    assert.equal(JSON.stringify(diff).includes("do-not-leak"), false);
  } finally {
    // Remove the link itself first so no recursive delete ever runs through it.
    if (link && existsSync(link)) unlinkSync(link);
    rmTemp(root);
    rmTemp(outside);
  }
});
