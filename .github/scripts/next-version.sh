#!/usr/bin/env bash
# Derive the next semantic version from Conventional Commits.
#
# Usage: PREV_VERSION=<package.json version> bash .github/scripts/next-version.sh
#
# Output: one line with four space-separated fields:
#   PREV NEW REASON COMMITS
#   PREV    - previous version without leading "v": latest vX.Y.Z tag, else
#             $PREV_VERSION (typically package.json), else 0.0.0
#   NEW     - next version without leading "v"
#   REASON  - breaking | feat | fix | other | none
#   COMMITS - number of commits considered
#
# Rules:
#   - Tags without the "v" prefix (for example 0.1.0) are ignored.
#   - If a vX.Y.Z tag exists, commits in `<tag>..HEAD` are considered.
#     Otherwise all commits in history are considered.
#   - "!" after the type/scope or a "BREAKING CHANGE:" footer bumps major, or
#     minor while major is 0 (pre-1.0 convention).
#   - A "feat" commit bumps minor; a "fix" commit bumps patch.
#   - Any other commit (chore/docs/ci/test/refactor/style/build/perf or a
#     non-conventional message) still bumps patch so every master push maps to
#     a published image and GitHub Release.
#   - No commits in range yields NEW == PREV and REASON "none".
set -euo pipefail

if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "next-version.sh: not a git repository" >&2
  exit 2
fi

prev_tag="$(
  git tag -l 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname |
    grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' |
    head -n 1 || true
)"

if [[ -n "${prev_tag}" ]]; then
  prev="${prev_tag#v}"
  range="${prev_tag}..HEAD"
else
  prev="${PREV_VERSION:-0.0.0}"
  prev="${prev#v}"
  range="HEAD"
fi

if [[ ! "${prev}" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
  echo "next-version.sh: invalid previous version '${prev}'" >&2
  exit 2
fi
major=$((10#${BASH_REMATCH[1]}))
minor=$((10#${BASH_REMATCH[2]}))
patch=$((10#${BASH_REMATCH[3]}))

commit_count="$(git rev-list --count "${range}")"
if [[ "${commit_count}" -eq 0 ]]; then
  echo "${prev} ${prev} none 0"
  exit 0
fi

breaking=false
feat=false
fix=false

if git log "${range}" --format=%B | grep -Eq '^BREAKING[ -]CHANGE:'; then
  breaking=true
fi

while IFS= read -r subject; do
  if [[ "${subject}" =~ ^[A-Za-z][A-Za-z0-9_-]*(\([^\)]*\))?!: ]]; then
    breaking=true
  fi
  if [[ "${subject}" =~ ^feat(\([^\)]*\))?!?: ]]; then
    feat=true
  fi
  if [[ "${subject}" =~ ^fix(\([^\)]*\))?!?: ]]; then
    fix=true
  fi
done < <(git log "${range}" --format=%s)

if [[ "${breaking}" == "true" ]]; then
  reason="breaking"
  if [[ "${major}" -eq 0 ]]; then
    new="0.$((minor + 1)).0"
  else
    new="$((major + 1)).0.0"
  fi
elif [[ "${feat}" == "true" ]]; then
  reason="feat"
  new="${major}.$((minor + 1)).0"
elif [[ "${fix}" == "true" ]]; then
  reason="fix"
  new="${major}.${minor}.$((patch + 1))"
else
  reason="other"
  new="${major}.${minor}.$((patch + 1))"
fi

echo "${prev} ${new} ${reason} ${commit_count}"
