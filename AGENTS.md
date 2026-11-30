# Working on Voyager

Voyager is a personal macOS browser fork. Start with [the README](README.md) for the toolchain and [the fork notes](docs/voyager.md) for the boundary between Voyager and the upstream Chromium engine.

- Use the fork for changes; keep the upstream remote read-only. Use short descriptive branch names without a prefix.
- If Git reports a conflict, stop, describe the files and competing changes, and get the owner's approval before resolving it.
- Never modify a running browser, a real profile, or an installed app to test a change. Launch a local build with a disposable `VOYAGER_DATA_DIR`. Use the hidden launch harness for automated checks.
- Keep the pinned engine inputs and runtime interfaces compatible. Use `pnpm typecheck`, the relevant tests and a launch check when changing native integration.
- This fork has no hosted release or telemetry service. The upstream release playbook, contributor agreement and deployment configuration are historical material. They grant no authority to publish, sign, deploy, access shared infrastructure or contact anyone.

## Local build and update workflow

**Voyager** (`/Applications/Voyager.app`) is the stable browser and uses the owner's existing profile. **Voyager Build** (`/Applications/Voyager Build.app`) is the grayscale test browser with a separate profile. Follow the [local builds and updates guide](docs/voyager.md#local-builds-and-updates) for signing and first-time setup.

1. With the owner's authorized Developer ID Application identity configured in `VOYAGER_SIGN_IDENTITY`, run `scripts/local-build.sh test`. Use `--allow-dirty` for QA of uncommitted changes. Verify the staged build with a disposable profile. To refresh the installed test browser, quit it and run `scripts/local-install.py test <staged-test-app>`.
2. To prepare a stable release, run `scripts/local-build.sh stable <tested-app> <build-number>` from the same committed revision with the same pinned Chromium engine. Use a build number higher than both the installed and last published stable builds.
3. When the owner asks to publish a stable update, run `scripts/local-update.py publish <staged-stable-app>`. This publishes to the signed feed on this Mac at `http://127.0.0.1:43873/appcast.xml`.
4. The owner can turn on **Notify me about updates** in **Voyager → Settings → General → Updates** and allow macOS notifications. **Check Now** checks the feed manually. The owner confirms installation through Voyager.
