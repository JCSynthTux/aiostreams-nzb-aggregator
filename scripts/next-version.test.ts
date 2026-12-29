import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../.github/scripts/next-version.sh");
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function createRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "next-version-test-"));
  tempDirs.push(dir);
  git(dir, ["init", "-q", "-b", "master"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  return dir;
}

function commit(cwd: string, subject: string, body?: string): void {
  const args = ["commit", "-q", "--allow-empty", "-m", subject];
  if (body !== undefined) {
    args.push("-m", body);
  }
  git(cwd, args);
}

function tag(cwd: string, name: string): void {
  git(cwd, ["tag", name]);
}

function nextVersion(cwd: string, prevVersion: string): string {
  const result = spawnSync("bash", [script], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PREV_VERSION: prevVersion,
    },
  });
  if (result.status !== 0) {
    throw new Error(`next-version.sh failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

describe("next-version.sh", () => {
  test("no v tag uses PREV_VERSION and scans all history", () => {
    const repo = createRepo();
    commit(repo, "feat: initial feature");
    commit(repo, "chore: follow-up");
    expect(nextVersion(repo, "0.1.0")).toBe("0.1.0 0.2.0 feat 2");
  });

  test("ignores tags without the v prefix", () => {
    const repo = createRepo();
    commit(repo, "feat: initial feature");
    tag(repo, "0.9.0");
    commit(repo, "fix: later fix");
    expect(nextVersion(repo, "0.1.0")).toBe("0.1.0 0.2.0 feat 2");
  });

  test("fix after a v tag bumps patch", () => {
    const repo = createRepo();
    commit(repo, "feat: initial feature");
    tag(repo, "v0.2.0");
    commit(repo, "fix: handle timeout");
    expect(nextVersion(repo, "0.1.0")).toBe("0.2.0 0.2.1 fix 1");
  });

  test("feat after a v tag bumps minor", () => {
    const repo = createRepo();
    commit(repo, "feat: initial feature");
    tag(repo, "v1.2.3");
    commit(repo, "feat(server): add route");
    expect(nextVersion(repo, "0.1.0")).toBe("1.2.3 1.3.0 feat 1");
  });

  test("chore-only commits bump patch with reason other", () => {
    const repo = createRepo();
    commit(repo, "feat: initial feature");
    tag(repo, "v0.3.0");
    commit(repo, "chore: tidy up");
    commit(repo, "docs: update readme");
    expect(nextVersion(repo, "0.1.0")).toBe("0.3.0 0.3.1 other 2");
  });

  test("breaking change footer bumps major for stable versions", () => {
    const repo = createRepo();
    commit(repo, "feat: initial feature");
    tag(repo, "v1.2.3");
    commit(repo, "feat: new api", "BREAKING CHANGE: old api removed");
    expect(nextVersion(repo, "0.1.0")).toBe("1.2.3 2.0.0 breaking 1");
  });

  test("breaking marker bumps minor for pre-1.0 versions", () => {
    const repo = createRepo();
    commit(repo, "feat: initial feature");
    tag(repo, "v0.3.0");
    commit(repo, "refactor!: drop legacy option");
    expect(nextVersion(repo, "0.1.0")).toBe("0.3.0 0.4.0 breaking 1");
  });

  test("breaking footer on fix also bumps pre-1.0 minor", () => {
    const repo = createRepo();
    commit(repo, "feat: initial feature");
    tag(repo, "v0.3.0");
    commit(repo, "fix(core): change behaviour", "BREAKING-CHANGE: behaviour changed");
    expect(nextVersion(repo, "0.1.0")).toBe("0.3.0 0.4.0 breaking 1");
  });

  test("no commits since the latest v tag is a no-op", () => {
    const repo = createRepo();
    commit(repo, "feat: initial feature");
    tag(repo, "v0.4.0");
    expect(nextVersion(repo, "0.1.0")).toBe("0.4.0 0.4.0 none 0");
  });

  test("selects the highest v tag by version sort", () => {
    const repo = createRepo();
    commit(repo, "feat: initial feature");
    tag(repo, "v0.9.0");
    commit(repo, "feat: next feature");
    tag(repo, "v0.10.0");
    commit(repo, "fix: regression");
    expect(nextVersion(repo, "0.1.0")).toBe("0.10.0 0.10.1 fix 1");
  });
});
