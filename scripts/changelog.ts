#!/usr/bin/env bun
// Generate CHANGELOG.md sections and GitHub Release notes from Conventional Commits.
//
// Usage:
//   bun run scripts/changelog.ts section --version 0.3.0 --range v0.2.0..HEAD
//   bun run scripts/changelog.ts update --version 0.3.0 --range v0.2.0..HEAD [--file CHANGELOG.md]
//   bun run scripts/changelog.ts release-notes --tag v0.3.0 [--out release-notes.md]
//
// Common options: --date YYYY-MM-DD, --repo-url URL, --cwd DIR.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export const CHANGELOG_HEADER = [
  "# Changelog",
  "",
  "All notable changes to this project are documented in this file.",
  "",
  "The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).",
  "",
  "This file is generated automatically from Conventional Commits by the release workflow. Do not edit it by hand.",
].join("\n");

export interface RawCommit {
  hash: string;
  subject: string;
  body: string;
}

export type GroupKey =
  "added" | "changed" | "fixed" | "deprecated" | "removed" | "security" | "other";

export interface ParsedCommit extends RawCommit {
  shortHash: string;
  type: string | null;
  scope: string | null;
  breaking: boolean;
  breakingNotes: string[];
  description: string;
  prNumber: number | null;
  group: GroupKey;
  excluded: boolean;
}

export interface ReleaseSectionInput {
  version: string;
  date: string;
  commits: RawCommit[];
  repoUrl?: string;
}

export interface GenerateSectionOptions {
  cwd?: string;
  range: string;
  version: string;
  date: string;
  repoUrl?: string;
}

export interface HistoryOptions {
  cwd?: string;
  repoUrl?: string;
}

export interface ReleaseNotesOptions {
  cwd?: string;
  tag: string;
  repoUrl?: string;
  changelogPath?: string;
  date?: string;
  prevTag?: string;
}

const HEADER_PATTERN = /^([A-Za-z][A-Za-z0-9_-]*)(?:\(([^)]*)\))?(!)?: (.+)$/;
const PR_PATTERN = /^(.*?)\s*\(#(\d+)\)$/;
const BREAKING_FOOTER_PATTERN = /^BREAKING[ -]CHANGE:\s*(.*)$/;
const TRAILER_PATTERN = /^[A-Za-z][A-Za-z0-9-]*: /;
const FIELD_SEPARATOR = "\x1f";
const RECORD_SEPARATOR = "\x1e";

const GROUPS: ReadonlyArray<{ key: GroupKey; title: string }> = [
  { key: "added", title: "Added" },
  { key: "changed", title: "Changed" },
  { key: "fixed", title: "Fixed" },
  { key: "deprecated", title: "Deprecated" },
  { key: "removed", title: "Removed" },
  { key: "security", title: "Security" },
];

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

export function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/, "");
}

export function normalizeRepoUrl(url: string): string {
  let value = url.trim();
  const scpLike = /^git@([^:]+):(.+)$/.exec(value);
  if (scpLike) {
    value = `https://${scpLike[1]}/${scpLike[2]}`;
  } else {
    const sshLike = /^ssh:\/\/git@([^/]+)\/(.+)$/.exec(value);
    if (sshLike) {
      value = `https://${sshLike[1]}/${sshLike[2]}`;
    }
  }
  return value.replace(/\.git$/, "").replace(/\/+$/, "");
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr ?? "").trim()}`);
  }
  return result.stdout;
}

export function resolveRepoUrl(cwd: string = process.cwd()): string | undefined {
  try {
    const remote = git(cwd, ["remote", "get-url", "origin"]).trim();
    return remote ? normalizeRepoUrl(remote) : undefined;
  } catch {
    return undefined;
  }
}

export function extractBreakingNotes(body: string): string[] {
  const notes: string[] = [];
  const lines = body.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const match = BREAKING_FOOTER_PATTERN.exec(lines[i]);
    if (!match) {
      i += 1;
      continue;
    }
    const parts: string[] = [];
    const first = match[1].trim();
    if (first) {
      parts.push(first);
    }
    let j = i + 1;
    while (j < lines.length) {
      const line = lines[j].trim();
      if (!line || TRAILER_PATTERN.test(line)) {
        break;
      }
      parts.push(line);
      j += 1;
    }
    if (parts.length > 0) {
      notes.push(parts.join(" "));
    }
    i = j;
  }
  return notes;
}

function classify(type: string | null, scope: string | null): GroupKey {
  if (type === "security" || scope?.toLowerCase() === "security") {
    return "security";
  }
  switch (type) {
    case "feat":
      return "added";
    case "refactor":
    case "perf":
    case "change":
      return "changed";
    case "fix":
      return "fixed";
    case "deprecated":
      return "deprecated";
    case "remove":
    case "removed":
      return "removed";
    default:
      return "other";
  }
}

export function parseCommit(commit: RawCommit): ParsedCommit {
  let type: string | null = null;
  let scope: string | null = null;
  let description = commit.subject;
  let prNumber: number | null = null;
  let bang = false;

  const match = HEADER_PATTERN.exec(commit.subject);
  if (match) {
    type = match[1].toLowerCase();
    scope = match[2]?.trim() || null;
    bang = match[3] === "!";
    description = match[4].trim();
    const prMatch = PR_PATTERN.exec(description);
    if (prMatch) {
      description = prMatch[1].trim();
      prNumber = Number(prMatch[2]);
    }
  }

  const breakingNotes = extractBreakingNotes(commit.body);
  const excluded = type === "chore" && (scope === "release" || scope === "openspec");

  return {
    hash: commit.hash,
    shortHash: commit.hash.slice(0, 7),
    subject: commit.subject,
    body: commit.body,
    type,
    scope,
    breaking: bang || breakingNotes.length > 0,
    breakingNotes,
    description,
    prNumber,
    group: excluded ? "other" : classify(type, scope),
    excluded,
  };
}

function renderEntry(commit: ParsedCommit, repoUrl?: string): string {
  const text =
    commit.type === null
      ? commit.subject
      : `${commit.scope ? `**${commit.scope}:** ` : ""}${commit.description}`;

  let link: string;
  if (commit.prNumber !== null) {
    link = repoUrl
      ? `[#${commit.prNumber}](${repoUrl}/pull/${commit.prNumber})`
      : `#${commit.prNumber}`;
  } else if (repoUrl) {
    link = `[${commit.shortHash}](${repoUrl}/commit/${commit.hash})`;
  } else {
    link = commit.shortHash;
  }
  return `- ${text} (${link})`;
}

export function renderReleaseSection(input: ReleaseSectionInput): string {
  const version = normalizeVersion(input.version);
  const parsed = input.commits
    .filter((commit) => !/^Merge pull request\b/.test(commit.subject))
    .map(parseCommit)
    .filter((commit) => !commit.excluded);

  const lines: string[] = [`## [${version}] - ${input.date}`];

  for (const group of GROUPS) {
    const entries = parsed.filter((commit) => commit.group === group.key);
    if (entries.length === 0) {
      continue;
    }
    lines.push("", `### ${group.title}`, "");
    for (const commit of entries) {
      lines.push(renderEntry(commit, input.repoUrl));
    }
  }

  const breaking = parsed.filter((commit) => commit.breaking);
  if (breaking.length > 0) {
    lines.push("", "### Breaking changes", "");
    for (const commit of breaking) {
      lines.push(renderEntry(commit, input.repoUrl));
      for (const note of commit.breakingNotes) {
        lines.push(`  - BREAKING CHANGE: ${note}`);
      }
    }
  }

  const other = parsed.filter((commit) => commit.group === "other");
  if (other.length > 0) {
    lines.push("", "### Other", "", "<details>", "<summary>Other changes</summary>", "");
    for (const commit of other) {
      lines.push(renderEntry(commit, input.repoUrl));
    }
    lines.push("", "</details>");
  }

  return `${lines.join("\n")}\n`;
}

function buildRawCommits(cwd: string, range: string): RawCommit[] {
  const format = `--format=%H${FIELD_SEPARATOR}%s${FIELD_SEPARATOR}%b${RECORD_SEPARATOR}`;
  const output = git(cwd, ["log", "--no-merges", format, range]);
  const commits: RawCommit[] = [];
  for (const rawRecord of output.split(RECORD_SEPARATOR)) {
    const record = rawRecord.replace(/^\n+/, "");
    if (!record) {
      continue;
    }
    const [hash, subject, ...rest] = record.split(FIELD_SEPARATOR);
    if (!hash || subject === undefined) {
      continue;
    }
    const body = rest.join(FIELD_SEPARATOR).replace(/\n+$/, "");
    if (/^Merge pull request\b/.test(subject)) {
      continue;
    }
    commits.push({ hash: hash.trim(), subject: subject.trim(), body });
  }
  return commits;
}

export function generateSection(options: GenerateSectionOptions): string {
  const cwd = options.cwd ?? process.cwd();
  const commits = buildRawCommits(cwd, options.range);
  return renderReleaseSection({
    version: options.version,
    date: options.date,
    commits,
    repoUrl: options.repoUrl,
  });
}

function splitSections(content: string): { preamble: string; sections: string[] } {
  const normalized = content.replace(/\r\n/g, "\n");
  const firstIndex = normalized.search(/^## \[/m);
  if (firstIndex === -1) {
    return { preamble: normalized.trimEnd(), sections: [] };
  }
  const preamble = normalized.slice(0, firstIndex).trimEnd();
  const body = normalized.slice(firstIndex).trim();
  const sections = body
    .split(/^(?=## \[)/m)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return { preamble, sections };
}

export function updateChangelog(
  existing: string | null | undefined,
  section: string,
  version: string,
): string {
  const normalizedVersion = normalizeVersion(version);
  const normalizedSection = section.trim();
  if (!existing || existing.trim() === "") {
    return `${CHANGELOG_HEADER}\n\n${normalizedSection}\n`;
  }

  const { preamble, sections } = splitSections(existing);
  const kept = sections.filter((part) => !part.startsWith(`## [${normalizedVersion}]`));
  kept.unshift(normalizedSection);
  const header = preamble.length > 0 ? preamble : CHANGELOG_HEADER;
  return `${header}\n\n${kept.join("\n\n")}\n`;
}

export function extractReleaseSection(content: string, version: string): string {
  const normalizedVersion = normalizeVersion(version);
  const { sections } = splitSections(content);
  const section = sections.find((part) => part.startsWith(`## [${normalizedVersion}]`));
  return section ? `${section}\n` : "";
}

function parseSemver(value: string): [number, number, number] {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid semver version: ${value}`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) {
      return pa[i] - pb[i];
    }
  }
  return 0;
}

export function listReleaseTags(cwd: string): string[] {
  const output = git(cwd, ["tag", "-l", "v[0-9]*.[0-9]*.[0-9]*", "--merged", "HEAD"]);
  return output
    .split("\n")
    .map((tag) => tag.trim())
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag))
    .sort(compareSemver);
}

export function generateChangelogFromHistory(options: HistoryOptions = {}): string {
  const cwd = options.cwd ?? process.cwd();
  const repoUrl = options.repoUrl ?? resolveRepoUrl(cwd);
  const tags = listReleaseTags(cwd);
  if (tags.length === 0) {
    return `${CHANGELOG_HEADER}\n`;
  }

  const sections: string[] = [];
  let previousTag: string | null = null;
  for (const tag of tags) {
    const range = previousTag ? `${previousTag}..${tag}` : tag;
    const date = git(cwd, ["log", "-1", "--format=%cs", tag]).trim();
    sections.unshift(
      generateSection({
        cwd,
        range,
        version: tag,
        date,
        repoUrl,
      }),
    );
    previousTag = tag;
  }
  return `${CHANGELOG_HEADER}\n\n${sections.map((part) => part.trim()).join("\n\n")}\n`;
}

export function generateReleaseNotes(options: ReleaseNotesOptions): string {
  const cwd = options.cwd ?? process.cwd();
  const version = normalizeVersion(options.tag);
  const repoUrl = options.repoUrl ?? resolveRepoUrl(cwd);
  const changelogPath = options.changelogPath ?? resolve(cwd, "CHANGELOG.md");

  if (existsSync(changelogPath)) {
    const content = readFileSync(changelogPath, "utf8");
    const extracted = extractReleaseSection(content, version);
    if (extracted.trim().length > 0) {
      return extracted;
    }
  }

  const tag = `v${version}`;
  const tags = listReleaseTags(cwd);
  let previousTag = options.prevTag;
  if (previousTag === undefined) {
    const candidates = tags.filter((candidate) => compareSemver(candidate, tag) < 0);
    previousTag = candidates.at(-1);
  }
  const range = previousTag ? `${previousTag}..${tag}` : tag;
  const date =
    options.date ??
    (tags.includes(tag) ? git(cwd, ["log", "-1", "--format=%cs", tag]).trim() : todayUtc());

  return generateSection({
    cwd,
    range,
    version,
    date,
    repoUrl,
  });
}

function parseArgs(argv: string[]): { command: string; flags: Record<string, string> } {
  const [command, ...rest] = argv;
  if (!command) {
    throw new Error("Missing command: expected section, update, or release-notes");
  }
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined) {
      throw new Error(`Missing value for ${arg}`);
    }
    flags[arg.slice(2)] = value;
    i += 1;
  }
  return { command, flags };
}

function requiredFlag(flags: Record<string, string>, name: string): string {
  const value = flags[name];
  if (!value) {
    throw new Error(`Missing required option --${name}`);
  }
  return value;
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const { command, flags } = parseArgs(argv);
  const cwd = flags.cwd ? resolve(flags.cwd) : process.cwd();
  const repoUrl = flags["repo-url"] ?? resolveRepoUrl(cwd);
  const date = flags.date ?? todayUtc();

  if (command === "section") {
    const section = generateSection({
      cwd,
      range: requiredFlag(flags, "range"),
      version: requiredFlag(flags, "version"),
      date,
      repoUrl,
    });
    process.stdout.write(section);
    return;
  }

  if (command === "update") {
    const version = normalizeVersion(requiredFlag(flags, "version"));
    const section = generateSection({
      cwd,
      range: requiredFlag(flags, "range"),
      version,
      date,
      repoUrl,
    });
    const changelogPath = resolve(cwd, flags.file ?? "CHANGELOG.md");
    const existing = existsSync(changelogPath) ? readFileSync(changelogPath, "utf8") : null;
    writeFileSync(changelogPath, updateChangelog(existing, section, version));
    process.stdout.write(`Updated ${changelogPath} with ## [${version}]\n`);
    return;
  }

  if (command === "release-notes") {
    const tag = requiredFlag(flags, "tag");
    const notes = generateReleaseNotes({
      cwd,
      tag,
      repoUrl,
      date,
      changelogPath: flags.file ? resolve(cwd, flags.file) : undefined,
      prevTag: flags["prev-tag"],
    });
    if (flags.out) {
      writeFileSync(resolve(cwd, flags.out), notes);
      process.stdout.write(`Wrote ${resolve(cwd, flags.out)}\n`);
    } else {
      process.stdout.write(notes);
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`changelog: ${message}\n`);
    process.exit(1);
  }
}
