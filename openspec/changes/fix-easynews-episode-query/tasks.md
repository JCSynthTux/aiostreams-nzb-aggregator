# Tasks

## 1. Episode query construction and documentation

- [x] 1.1 Join the enumerated season-and-episode forms with the pipe operator the EasyNews search interprets, in place of the word `OR`, keeping the existing grouping, the order of the forms, and every other part of the query unchanged. Verification: a unit test asserts the assembled query for a season-and-episode request contains every enumerated episode form joined by the pipe operator and does not contain the word `OR`.
- [x] 1.2 Cover the neighbouring query shapes so the change cannot regress them: a season-only request, a request with neither season nor episode, and a request with no episode at all. Verification: unit tests assert each assembled query, and a plain search's query is byte-identical to before the change.
- [x] 1.3 Document that an episode-scoped EasyNews search depends on the service interpreting the alternation between the episode forms, and add a troubleshooting entry explaining that a client may show an EasyNews result's audio tracks as unnamed placeholders while the real audio languages come from the NZB's own metadata once the stream starts. Verification: the troubleshooting entry states both points and names no incorrect behaviour.

## 2. Validation

- [x] 2.1 Run the full project validation and confirm it is green: `bun run check`. Verification: the command exits zero with lint, typecheck, and tests all passing.
- [x] 2.2 Run the strict OpenSpec validation for this change and confirm it is green: `bunx openspec validate fix-easynews-episode-query --strict`. Verification: the command exits zero and reports the change as valid.
- [x] 2.3 Confirm the change artifacts are internally consistent: every requirement in the spec delta is covered by at least one task, and every task names a path that exists in the repository or is created by an earlier task in this checklist. Verification: report any requirement with no covering task and any task naming a path no earlier task creates.
