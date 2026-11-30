# Voyager fork notes

Voyager starts from Ardia’s stable `v0.2.46` tag (commit `4c10c4249ee07c905311444798bdb375f777fee8`). The fork’s default branch is `voyager`; `main` is the upstream development snapshot taken when the fork was created. Use the [Voyager issue tracker](https://github.com/StamatisFloratos/Voyager/issues) for this build.

## Which names change?

The installable Mac product, Xcode project, app menu, settings, localizations, CLI, internal page links and JavaScript package scope use Voyager. The Mac bundle identifier is `com.stamatisfloratos.voyager`. A local development build runs against its own profile and does not migrate an existing Ardia or Netnyahoo installation. Set `VOYAGER_DATA_DIR` to test with a disposable profile.

ArdiaCore is a dependency. The Apache and GPL notices, engine source, hashes, archive filenames and upstream download addresses keep their original names. The Mac framework for this tag has engine key `1c2355ca844e60155f5143097141d9502bfbaa66`. The upstream engine and its compiled interfaces still use names including ArdiaCore. Replacing them as text would invalidate the download or make the app fail at launch. Some engine-owned UI, diagnostic strings and keychain services may still say Ardia. A full engine rebrand requires rebuilding Chromium.

## Development builds and distribution

Voyager uses a separate app and profile, but ad-hoc builds use Chromium’s development keychain mode. Passkeys and payment features that require Apple entitlements are not available as in a properly signed browser. Before a daily-use release, supply your own signing and provisioning, build the engine with fork-owned secure-storage identities, test real credentials with a disposable profile, and configure and test your own signed update feed. Do not install upstream Ardia updates into Voyager.

The [Voyager app icon and traced mark](brand/voyager/) supply the browser and its companion targets. Historical screenshots, the old site, dashboard, videos, release notes and infrastructure describe Ardia, including its downloads and releases. The upstream GitHub deployment, CLA, release and moderation workflows are archived in `.github/upstream-workflows`; they do not run on this branch.

### Local builds and updates

**Voyager** uses `com.stamatisfloratos.voyager` and keeps its existing browser profile. **Voyager Build** uses `com.stamatisfloratos.voyager.test` and keeps a separate profile. Both builds use your Developer ID Application identity. Approve each app separately in **1Password → Settings → Browser → Add Browser** if you use 1Password in both.

Use the usual dependencies from the [README](../README.md). The local build scripts require a cached engine from the pinned toolchain or a local engine supplied through `ARDIACORE_FRAMEWORK`. To build and test a committed revision, first set `VOYAGER_SIGN_IDENTITY` to the full name of the authorized signing identity, then run:

```sh
scripts/local-build.sh test
```

The script prints the signed `Voyager Build.app` path under `dist/local-voyager.noindex/`. `VOYAGER_DERIVED_DATA` can point to a different incremental Xcode build directory. For temporary QA of uncommitted edits, pass `--allow-dirty` to the build command. Those artifacts carry a fingerprint of the uncommitted source and cannot be published.

To prepare the stable build, generate the local Sparkle key once. Then pass the path to the tested artifact and a build number larger than the installed and published stable builds:

```sh
apps/browser/macos/Pods/Sparkle/bin/generate_keys --account voyager-local
scripts/local-build.sh stable '/staged/Voyager Build.app' 118
```

Stable rebuilds the tested source with its own bundle identifier. The build must use the same source fingerprint and Chromium binary as the test artifact. For first-time local QA, use `--allow-dirty` with the stable command too if the tested source was uncommitted. Sparkle assigns precedence by `CFBundleVersion`, so increase the build number even when the marketing version stays the same.

Quit the Voyager copies before the one-time installation. Use the two staged paths printed by the build scripts:

```sh
scripts/local-update.py install
scripts/local-install.py bootstrap '/staged/Voyager.app' '/staged/Voyager Build.app'
```

After bootstrap, install new test artifacts with `scripts/local-install.py test '/staged/Voyager Build.app'`. To release a tested revision to stable, build it with a new build number and publish its staged stable artifact:

```sh
scripts/local-update.py publish '/staged/Voyager.app'
```

Publication verifies the Developer ID signature, source revision, build number and Sparkle signatures. The update archive becomes available before the appcast is replaced. The feed is served only on this Mac at `http://127.0.0.1:43873/appcast.xml`, with files in `~/Library/Application Support/Voyager Local Updates/feed`.

In Stable, go to **Settings → General → Updates** and turn on **Notify me about updates** for a macOS banner when a release arrives while Voyager is open. Use **Voyager → Check for Updates…** or the button in Settings to check manually. Installation requires your confirmation. After the first install, pin `/Applications/Voyager.app` in the Dock for daily use. `scripts/local-update.py uninstall` stops the local feed and retains the archives.

## Page loading on macOS

On a slow fresh navigation, the macOS pane can start its mesh while the new page is still connecting. A page that paints before the mesh starts stays visible as its remaining content loads. This also applies to cached reloads. Once the mesh appears, it covers the web view and its scrollbar, builds over 135 ms and stays opaque for at least 200 ms including its entrance. It dissolves over 185 ms once the viewport is usable. Time spent waiting for the page counts toward the minimum; it does not delay the network or the page.

After a restart, a saved tab that first opens in the foreground mounts an opaque backing with its web view. If the viewport is usable within the first 100 ms, the backing clears immediately. Otherwise it becomes the mesh and uses the same reveal. A tab already handed to the launch window or loaded in the background opens directly on selection.

Visible hero images, video posters and artwork in a gallery's visible cards count toward readiness. Small, read-only color samples update the mesh independently. Below-the-fold assets and background requests can continue after the reveal, and a stalled renderer or missing resource has a bounded wait. Clicks, typing and scrolling pass through to the page throughout. Reduce Motion skips the mesh. Normal reload (⌘R) uses the browser cache.

CSS colors and gradients are sampled without opening a drawing surface in the page. Only a decoded, same-origin photo can use a pixel read, after first contentful paint and within the sampling budget. On supported Chromium GPUs, Voyager enables the separate display compositor to reduce interruptions when a page reads pixels back during a scroll. [Measurements and offline reproduction](perf/first-scroll-readback.md)

## ChatGPT in the command bar

Choosing ChatGPT opens a normal chat with your prompt filled in. Press Send in ChatGPT when you’re ready. The same behavior applies to `!chatgpt` and `!cgpt`.
