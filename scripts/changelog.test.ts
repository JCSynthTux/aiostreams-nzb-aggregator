import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  extractBreakingNotes,
  extractReleaseSection,
  generateChangelogFromHistory,
  generateReleaseNotes,
  generateSection,
  listReleaseTags,
  normalizeRepoUrl,
  resolveRepoUrl,
  updateChangelog,
} from "./changelog.ts";

const repoRoot = resolve(import.meta.dir, "..");
const repoUrl = "https://github.com/acme/widgets";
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
  const dir = mkdtempSync(join(tmpdir(), "changelog-test-"));
  tempDirs.push(dir);
  git(dir, ["init", "-q", "-b", "master"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  return dir;
}

function commit(cwd: string, subject: string, body?: string): string {
  const args = ["commit", "-q", "--allow-empty", "-m", subject];
  if (body !== undefined) {
    args.push("-m", body);
  }
  git(cwd, args);
  return git(cwd, ["rev-parse", "HEAD"]);
}

function commitLink(hash: string, baseUrl: string = repoUrl): string {
  return `[${hash.slice(0, 7)}](${baseUrl}/commit/${hash})`;
}

describe("changelog generator", () => {
  test("groups conventional commits, excludes process noise, and links entries", () => {
    const repo = createRepo();
    const openspecHash = commit(repo, "chore(openspec): archive something");
    const featScopeHash = commit(repo, "feat(config): add yaml loader");
    const featBreakingHash = commit(
      repo,
      "feat(api)!: drop legacy endpoint",
      "BREAKING CHANGE: The /old endpoint was removed.",
    );
    const fixHash = commit(repo, "fix(server): handle timeout");
    const securityHash = commit(repo, "fix(security): patch traversal");
    const refactorHash = commit(repo, "refactor: simplify parser");
    const perfHash = commit(repo, "perf(cache): speed up lookups");
    const docsHash = commit(repo, "docs: update readme");
    const testHash = commit(repo, "test: add coverage");
    const ciHash = commit(repo, "ci(release): add workflow");
    const releaseHash = commit(repo, "chore(release): v1.0.0");
    const unconventionalHash = commit(repo, "not a conventional subject");
    const prFixHash = commit(repo, "fix: squash merged fix (#123)");

    git(repo, ["checkout", "-q", "-b", "feature"]);
    const featureHash = commit(repo, "feat(feature): branch work");
    git(repo, ["checkout", "-q", "master"]);
    const masterChoreHash = commit(repo, "chore: master work");
    git(repo, [
      "merge",
      "-q",
      "--no-ff",
      "feature",
      "-m",
      "Merge pull request #9 from acme/feature",
    ]);

    const section = generateSection({
      cwd: repo,
      range: "HEAD",
      version: "1.1.0",
      date: "2026-12-29",
      repoUrl,
    });

    expect(section.startsWith("## [1.1.0] - 2026-12-29\n")).toBe(true);

    const headings = [
      "### Added",
      "### Changed",
      "### Fixed",
      "### Security",
      "### Breaking changes",
      "### Other",
    ];
    let previous = -1;
    for (const heading of headings) {
      const index = section.indexOf(heading);
      expect(index).toBeGreaterThan(previous);
      previous = index;
    }
    expect(section).not.toContain("### Deprecated");
    expect(section).not.toContain("### Removed");

    expect(section).toContain(`- **config:** add yaml loader (${commitLink(featScopeHash)})`);
    expect(section).toContain(`- **api:** drop legacy endpoint (${commitLink(featBreakingHash)})`);
    expect(section).toContain(`- **server:** handle timeout (${commitLink(fixHash)})`);
    expect(section).toContain(`- **security:** patch traversal (${commitLink(securityHash)})`);
    expect(section).toContain(`- simplify parser (${commitLink(refactorHash)})`);
    expect(section).toContain(`- **cache:** speed up lookups (${commitLink(perfHash)})`);
    expect(section).toContain(`- **feature:** branch work (${commitLink(featureHash)})`);

    expect(section).toContain(
      `### Breaking changes\n\n- **api:** drop legacy endpoint (${commitLink(featBreakingHash)})\n  - BREAKING CHANGE: The /old endpoint was removed.`,
    );
    expect(section.split("drop legacy endpoint").length - 1).toBe(2);

    expect(section).toContain(
      "- squash merged fix ([#123](https://github.com/acme/widgets/pull/123))",
    );
    expect(section).not.toContain(`/commit/${prFixHash}`);

    expect(section).toContain("### Other\n\n<details>\n<summary>Other changes</summary>\n\n");
    expect(section).toContain(`- update readme (${commitLink(docsHash)})`);
    expect(section).toContain(`- add coverage (${commitLink(testHash)})`);
    expect(section).toContain(`- **release:** add workflow (${commitLink(ciHash)})`);
    expect(section).toContain(`- master work (${commitLink(masterChoreHash)})`);
    expect(section).toContain(`- not a conventional subject (${commitLink(unconventionalHash)})`);
    expect(section).toContain("</details>");
    expect(section.indexOf("- update readme")).toBeGreaterThan(section.indexOf("### Other"));

    expect(section).not.toContain(openspecHash.slice(0, 7));
    expect(section).not.toContain(releaseHash.slice(0, 7));
    expect(section).not.toContain("Merge pull request");
  });

  test("breaking marker without footer still lists a breaking change", () => {
    const repo = createRepo();
    const hash = commit(repo, "feat!: drop old thing");
    const section = generateSection({
      cwd: repo,
      range: "HEAD",
      version: "2.0.0",
      date: "2026-01-01",
      repoUrl,
    });
    expect(section).toContain(`### Breaking changes\n\n- drop old thing (${commitLink(hash)})\n`);
    expect(section).not.toContain("BREAKING CHANGE:");
  });

  test("extracts breaking change footer text", () => {
    expect(
      extractBreakingNotes(
        "Some context.\n\nBREAKING CHANGE: first line\ncontinues here\nSigned-off-by: Test <test@example.com>",
      ),
    ).toEqual(["first line continues here"]);
    expect(extractBreakingNotes("BREAKING-CHANGE: hyphenated")).toEqual(["hyphenated"]);
    expect(extractBreakingNotes("No footer here")).toEqual([]);
  });

  test("updateChangelog prepends sections without duplicating", () => {
    const first = "## [0.1.0] - 2026-01-01\n\n### Added\n\n- first\n";
    const initial = updateChangelog(null, first, "0.1.0");
    expect(initial.startsWith("# Changelog\n")).toBe(true);
    expect(initial).toContain(first.trim());

    const second = "## [0.2.0] - 2026-02-02\n\n### Fixed\n\n- second\n";
    const updated = updateChangelog(initial, second, "0.2.0");
    expect(updated.indexOf("## [0.2.0]")).toBeGreaterThan(updated.indexOf("# Changelog"));
    expect(updated.indexOf("## [0.2.0]")).toBeLessThan(updated.indexOf("## [0.1.0]"));
    expect(updated.split("## [0.2.0]").length - 1).toBe(1);
    expect(updated.split("## [0.1.0]").length - 1).toBe(1);
    expect(updated.split("# Changelog").length - 1).toBe(1);

    const again = updateChangelog(updated, second, "0.2.0");
    expect(again).toBe(updated);

    const replaced = updateChangelog(
      updated,
      "## [0.2.0] - 2026-02-03\n\n### Fixed\n\n- second revised\n",
      "0.2.0",
    );
    expect(replaced.split("## [0.2.0]").length - 1).toBe(1);
    expect(replaced).toContain("second revised");
    expect(replaced).not.toContain("- second\n");
  });

  test("extractReleaseSection returns only the requested release section", () => {
    const doc = `${updateChangelog(null, "## [0.1.0] - 2026-01-01\n\n### Added\n\n- first\n", "0.1.0")}`;
    const withSecond = updateChangelog(
      doc,
      "## [0.2.0] - 2026-02-02\n\n### Fixed\n\n- second\n",
      "0.2.0",
    );
    const section = extractReleaseSection(withSecond, "v0.2.0");
    expect(section).toBe("## [0.2.0] - 2026-02-02\n\n### Fixed\n\n- second\n");
    expect(section).not.toContain("# Changelog");
    expect(extractReleaseSection(withSecond, "9.9.9")).toBe("");
  });

  test("generateReleaseNotes prefers CHANGELOG.md and falls back to generation", () => {
    const repo = createRepo();
    const hash = commit(repo, "feat: first feature");
    git(repo, ["tag", "v1.0.0"]);
    commit(repo, "fix: repair thing");
    const taggedDoc = updateChangelog(
      null,
      `## [1.0.0] - 2026-01-01\n\n### Added\n\n- first feature (${commitLink(hash)})\n`,
      "1.0.0",
    );
    const changelogPath = join(repo, "CHANGELOG.md");
    writeFileSync(changelogPath, taggedDoc);

    const notes = generateReleaseNotes({
      cwd: repo,
      tag: "v1.0.0",
      repoUrl,
      changelogPath,
    });
    expect(notes).toBe(
      `## [1.0.0] - 2026-01-01\n\n### Added\n\n- first feature (${commitLink(hash)})\n`,
    );

    const fallback = generateReleaseNotes({
      cwd: repo,
      tag: "v1.0.0",
      repoUrl,
      changelogPath: join(repo, "missing.md"),
      date: "2026-01-01",
    });
    expect(fallback).toContain("### Added");
    expect(fallback).toContain(`- first feature (${commitLink(hash)})`);
  });

  test("normalizes repository URLs", () => {
    expect(normalizeRepoUrl("git@github.com:acme/widgets.git")).toBe(repoUrl);
    expect(normalizeRepoUrl("https://github.com/acme/widgets.git")).toBe(repoUrl);
    expect(normalizeRepoUrl("ssh://git@github.com/acme/widgets.git")).toBe(repoUrl);
    expect(normalizeRepoUrl("https://github.com/acme/widgets/")).toBe(repoUrl);
  });

  test("committed CHANGELOG.md matches generated release history", () => {
    const tags = listReleaseTags(repoRoot);
    if (tags.length === 0) {
      return;
    }
    const expected = generateChangelogFromHistory({
      cwd: repoRoot,
      repoUrl: resolveRepoUrl(repoRoot),
    });
    const actual = readFileSync(resolve(repoRoot, "CHANGELOG.md"), "utf8");
    expect(actual).toBe(expected);
  });
});
