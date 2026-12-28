<!-- spec-component change rule: start -->
## Behaviour changes go through spec-component first

`spec/` holds this component's contract: what its callers can rely on.
Before writing code for a new feature, or for any change a caller could
notice (behaviour, options, defaults, limits, outputs, errors), run the
[spec-component](https://github.com/clarabstract/spec-component) skill
on this folder and follow "Changing a contract" in its SKILL.md. That
holds for small changes too, and when the person asks for the feature
directly without mentioning the spec. If you were started to build an
approved contract, stop and say the contract has to change first.

- Build only once the person has approved the changed contract, and
  build what it says.
- No contract change is needed to build what an approved contract
  already says, to fix code that doesn't do what it says, or for work no
  caller could notice, such as a refactor or tests. If you can't tell,
  treat it as a behaviour change.
- If the code already does something the contract doesn't say, tell the
  person. Don't quietly change either one to match.
- Commit by naming the files, never with `git commit -a` or
  `git add -A`, and never a file in `review/`: those can describe
  weaknesses that are still open. Only that skill's
  `commit-records.mjs` commits them.
<!-- spec-component change rule: end -->
