# Tasks

## 1. Parsed row, item title, and documentation
- [x] 1.1 Record on the parsed EasyNews row whether its filename came from the service or was derived from the release subject, without changing the existing filename and extension values. Verification: the parser tests cover a row with a service filename and a row without one, and the derived and service-supplied cases are distinguishable.
- [x] 1.2 Title an EasyNews result item with the row's filename and its extension, falling back to the row's release subject when the row carries no filename of its own, leaving the item identifier, publication date, size and attributes unchanged. Verification: a mapping test asserts the item title for a row with an opaque subject and a real filename, for a row with no filename, and for a row whose subject is a release name.
- [x] 1.3 Match the requested season and episode against the same text as the item title, so a posting whose subject is opaque can still be matched on its filename. Verification: an episode test asserts that a row with `S02E02` in its filename matches a season two episode two request, and that a row with a different episode in its filename does not.
- [x] 1.4 Extend the EasyNews provider tests to cover the new title source, and update the existing assertions that expected a title equal to the release subject. Verification: the provider test suite passes and no assertion was weakened to accommodate the change.
- [x] 1.5 Update the documentation that describes how an EasyNews result is titled, and the troubleshooting guidance that covers a client profile not matching an EasyNews result. Verification: the documented title source matches the code and the example release names in the documentation are the filename form.

## 2. Validation
- [x] 2.1 Run the full project validation and confirm it is green: `bun run check`. Verification: the command exits zero with lint, typecheck, and tests all passing.
- [x] 2.2 Run the strict OpenSpec validation for this change and confirm it is green: `bunx openspec validate fix-easynews-item-title --strict`. Verification: the command exits zero and reports the change as valid.
- [x] 2.3 Confirm the change artifacts are internally consistent: every requirement in the spec delta is covered by at least one task, and every task names a path that exists in the repository or is created by an earlier task in this checklist. Verification: report any requirement with no covering task and any task naming a path no earlier task creates.
