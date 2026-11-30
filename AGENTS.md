# App startup

Always start the app bound to `0.0.0.0` so it is reachable from other devices. Start Vite with `npm run dev -- --host 0.0.0.0` and use `HOST=0.0.0.0` for the backend. Preserve the backend's required authentication and encryption configuration when using this host.

# Pull requests and merges

Always use the `oracle-dataforge-pr-merge` skill when creating, publishing, verifying, or merging pull requests for this project. Locate its `SKILL.md` through the available skills catalog and follow its workflow, including any applicable fallback reference.

Before every PR merge, include an app version increase and an update to the changelog displayed in the About dialog in the PR's validated changes. This applies to every PR, including documentation and maintenance changes.

- Increase `version` in `package.json` from the latest target-branch version; use a patch increase by default, or a minor/major increase when the scope warrants it. Keep the root and root-package versions in `package-lock.json` synchronized.
- Add a dated entry for that version to a visible Changelog section in About (`src/components/Chrome.tsx`), summarizing the PR's user-facing changes or maintenance work. Keep previous entries, newest first, and continue displaying the app version from `package.json`.
- Recheck the target branch before merging. If another PR has advanced the version, update the version and changelog entry and validate the resulting PR head again. Do not merge a PR missing either update.
