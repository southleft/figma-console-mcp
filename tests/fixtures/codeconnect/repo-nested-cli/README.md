The repository is `repo/`. Tests install the fake CLI into this folder (the parent of repoRoot), never inside `repo/`, to prove the CLI is only looked for between the project and repoRoot.
