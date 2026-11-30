#!/bin/bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  scripts/local-build.sh test [--allow-dirty]
  scripts/local-build.sh stable <tested Voyager Build.app> <build number> [--allow-dirty]

Set VOYAGER_SIGN_IDENTITY to an authorized Developer ID Application identity.
VOYAGER_DERIVED_DATA overrides the Xcode build directory.
VOYAGER_LOCAL_BUILD_DIR overrides the directory for the signed artifacts.
The command builds and signs an artifact without installing it or publishing it.
EOF
}

fail() { printf 'local-build: %s\n' "$*" >&2; exit 1; }
plist() { /usr/bin/plutil -extract "$1" raw "$2/Contents/Info.plist"; }
allow_dirty=false
args=()
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    --allow-dirty) allow_dirty=true ;;
    *) args+=("$arg") ;;
  esac
done
[ -n "${args[0]:-}" ] || { usage >&2; exit 64; }

root="$(cd "$(dirname "$0")/.." && pwd -P)"
variant="${args[0]}"
app_name=Voyager
bundle_id=com.stamatisfloratos.voyager
feed_url=http://127.0.0.1:43873/appcast.xml
public_key=""
case "$variant" in
  test)
    [ "${#args[@]}" -eq 1 ] || fail 'test takes no positional arguments'
    app_name='Voyager Build'
    bundle_id+=.test
    ;;
  stable)
    [ "${#args[@]}" -eq 3 ] || fail 'stable requires the tested app and a build number'
    test_app="${args[1]}"
    build_number="${args[2]}"
    [[ "$build_number" =~ ^[1-9][0-9]*$ ]] || fail 'build number must be a positive integer'
    [ -d "$test_app" ] || fail "no tested app at $test_app"
    ;;
  *) fail "unknown build variant: $variant" ;;
esac

identity="${VOYAGER_SIGN_IDENTITY:?Set VOYAGER_SIGN_IDENTITY to your Developer ID Application identity}"
sparkle="${SPARKLE_BIN:-$root/apps/browser/macos/Pods/Sparkle/bin}"
sparkle_account=voyager-local
derived="${VOYAGER_DERIVED_DATA:-$root/apps/browser/build-local-voyager.noindex}"
artifacts="${VOYAGER_LOCAL_BUILD_DIR:-$root/dist/local-voyager.noindex}"
apple_requirement='anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'

source_fingerprint() {
  /usr/bin/python3 -I - "$root" <<'PY'
import hashlib
import os
import pathlib
import subprocess
import sys

root = pathlib.Path(sys.argv[1])

def git(*args):
    return subprocess.check_output(["git", "-C", str(root), *args])

revision = git("rev-parse", "HEAD").decode().strip()
diff = git("diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD", "--")
untracked = git("ls-files", "--others", "--exclude-standard", "-z").split(b"\0")[:-1]
if not diff and not untracked:
    print(revision)
    sys.exit(0)

digest = hashlib.sha256(diff)
for name in sorted(untracked):
    path = root / os.fsdecode(name)
    digest.update(b"\0" + name + b"\0")
    if path.is_symlink():
        digest.update(b"link\0" + os.fsencode(os.readlink(path)))
    elif path.is_file():
        digest.update(b"executable\0" if path.stat().st_mode & 0o111 else b"file\0")
        with path.open("rb") as contents:
            for chunk in iter(lambda: contents.read(1024 * 1024), b""):
                digest.update(chunk)
    else:
        sys.exit(f"Cannot fingerprint untracked input {path}")
print(f"{revision}+{digest.hexdigest()}")
PY
}

source="$(source_fingerprint)"
case "$source" in
  *+*) [ "$allow_dirty" = true ] || fail 'uncommitted source requires --allow-dirty (QA only)' ;;
esac

if [ "$variant" = stable ]; then
  # A stable candidate is rebuilt with the stable identity from the source that was tested.
  /usr/bin/codesign --verify --deep --strict "$test_app"
  /usr/bin/codesign --verify -R="$apple_requirement" "$test_app"
  [ "$(plist VoyagerAppVariant "$test_app")" = test ] &&
    [ "$(plist CFBundleIdentifier "$test_app")" = com.stamatisfloratos.voyager.test ] || fail 'expected a signed Voyager Build test artifact'
  [ "$(plist VoyagerSourceRevision "$test_app")" = "$source" ] || fail 'the tested app was built from different source'
  public_key="$("$sparkle/generate_keys" --account "$sparkle_account" -p)" || fail 'create the voyager-local Sparkle key first'
  [[ "$public_key" =~ ^[A-Za-z0-9+/]{43}=$ ]] || fail 'the voyager-local Sparkle public key is invalid'
fi

# Use a local engine or the exact pinned cache. The ordinary build's fetcher can provision the cache separately.
. "$root/scripts/lib/paths.sh"
if [ ! -d "$chromium_framework" ] && [ -z "${ARDIACORE_FRAMEWORK:-}" ]; then
  engine_key="$("$root/engine/engine-key.sh")"
  engine_cache="$root/apps/browser/build-ardiacore/prebuilt/${engine_key:0:12}"
  if [ -f "$engine_cache/.complete" ]; then chromium_framework="$engine_cache/Chromium Framework.framework"; fi
fi
[ -d "$chromium_framework" ] || fail 'no local engine framework; run the normal toolchain setup or set ARDIACORE_FRAMEWORK'
export ARDIACORE_FRAMEWORK="$(cd "$chromium_framework" && pwd -P)"
engine_fingerprint() {
  /usr/bin/shasum -a 256 "$ARDIACORE_FRAMEWORK/Versions/Current/Chromium Framework" | cut -d ' ' -f 1
}
engine="$(engine_fingerprint)"
if [ "$variant" = stable ]; then
  [ "$(plist VoyagerEngineSHA256 "$test_app")" = "$engine" ] || fail 'the tested app used a different Chromium engine'
fi

mkdir -p "$derived" "$artifacts/$variant"
derived="$(cd "$derived" && pwd -P)"
artifacts="$(cd "$artifacts/$variant" && pwd -P)"
work="$(mktemp -d "$artifacts/.pending.XXXXXX")"
trap 'rm -rf -- "$work"' EXIT
build_plist="$work/Voyager-Info.plist"
app="$work/$app_name.app"

/usr/bin/python3 -I - "$root/apps/browser/macos/Voyager-macOS/Info.plist" "$build_plist" "$variant" "$source" "$engine" "$feed_url" "$public_key" <<'PY'
import plistlib
import sys

source_plist, dest, variant, revision, engine, feed_url, key = sys.argv[1:]
with open(source_plist, "rb") as stream:
    info = plistlib.load(stream)

info["VoyagerAppVariant"] = variant
info["VoyagerSourceRevision"] = revision
info["VoyagerEngineSHA256"] = engine
info["CFBundleDisplayName"] = "Voyager" if variant == "stable" else "Voyager Build"
info["SUEnableAutomaticChecks"] = variant == "stable"
info["SUAutomaticallyUpdate"] = False
info["SUAllowsAutomaticUpdates"] = False
info["SUEnableSystemProfiling"] = False
if variant == "stable":
    info["SUFeedURL"] = feed_url
    info["SUPublicEDKey"] = key
    info["SURequireSignedFeed"] = True
    info["SUVerifyUpdateBeforeExtraction"] = True
    info["SUSignedFeedFailureExpirationInterval"] = 0
    info["NSAppTransportSecurity"].setdefault("NSExceptionDomains", {})["127.0.0.1"] = {
        "NSExceptionAllowsInsecureHTTPLoads": True,
    }
else:
    for name in ("CFBundleDocumentTypes", "CFBundleURLTypes", "NSUserActivityTypes", "NSAppleScriptEnabled",
                 "OSAScriptingDefinition", "NSDockTilePlugIn", "SUFeedURL", "SUPublicEDKey", "SURequireSignedFeed",
                 "SUVerifyUpdateBeforeExtraction", "SUSignedFeedFailureExpirationInterval"):
        info.pop(name, None)

with open(dest, "wb") as stream:
    plistlib.dump(info, stream, sort_keys=False)
PY

settings=("VOYAGER_APP_VARIANT=$variant" "VOYAGER_INFO_PLIST=$build_plist" "VOYAGER_PRODUCT_NAME=$app_name"
  "VOYAGER_BUNDLE_IDENTIFIER=$bundle_id" "AC_UPDATE_CHANNEL=$variant")
if [ "$variant" = stable ]; then
  settings+=("CURRENT_PROJECT_VERSION=$build_number")
else
  settings+=(VOYAGER_APP_ICON=AppIconMono)
fi

log="$derived/local-$variant.log"
printf 'Building %s. Log at %s\n' "$app_name" "$log"
(
  cd "$root/apps/browser"
  "$root/scripts/agent/locked" pod --wait 1800 -- "$root/scripts/agent/locked" xcodebuild --wait 1800 -- \
    xcodebuild -workspace macos/Voyager.xcworkspace -scheme Voyager-macOS -configuration Release \
      -destination 'platform=macOS,arch=arm64' -derivedDataPath "$derived" \
      "ARDIACORE_STAGE_DIR=$derived/ArdiaCoreFramework" "${settings[@]}" -hideShellScriptEnvironment build
) >"$log" 2>&1 || { tail -35 "$log" >&2; fail 'Xcode build failed'; }
[ "$(source_fingerprint)" = "$source" ] || fail 'source changed during the build; rebuild from the intended source'
[ "$(engine_fingerprint)" = "$engine" ] || fail 'the Chromium engine changed during the build'

/usr/bin/ditto "$derived/Build/Products/Release/$app_name.app" "$app"
[ "$(plist CFBundleIdentifier "$app")" = "$bundle_id" ] || fail 'unexpected bundle identifier'
[ "$(plist VoyagerAppVariant "$app")" = "$variant" ] || fail 'unexpected build variant'
[ "$(plist VoyagerSourceRevision "$app")" = "$source" ] || fail 'missing source revision in the built app'
[ -x "$app/Contents/MacOS/Voyager" ] || fail 'missing Voyager executable'
if [ "$variant" = stable ]; then
  [ "$(plist CFBundleVersion "$app")" = "$build_number" ] || fail 'unexpected build number'
  [ "$(plist SUFeedURL "$app")" = "$feed_url" ] || fail 'unexpected Sparkle feed URL'
fi

sign() { /usr/bin/codesign --force --timestamp=none --sign "$identity" "$@"; }
framework="$app/Contents/Frameworks/Chromium Framework.framework"
version_dir="$(cd "$framework/Versions/Current" && pwd -P)"
entitlements="$root/packages/ardiacore/scripts/signing"

while IFS= read -r -d '' code; do
  sign --preserve-metadata=identifier,entitlements,flags,runtime "$code"
done < <(find "$app/Contents" -depth -not -path '*/Chromium Framework.framework/*' \
  -not -name 'Chromium Framework.framework' \
  \( -type d \( -name '*.app' -o -name '*.framework' -o -name '*.plugin' -o -name '*.xpc' -o -name '*.appex' \) \
  -o -type f \( -name '*.dylib' -o -path '*/Sparkle.framework/Versions/*/Autoupdate' \) \) -print0)

for code in "$version_dir"/Libraries/*.dylib; do [ ! -f "$code" ] || sign "$code"; done
for helper in "$version_dir"/Helpers/*.app; do
  case "$(basename "$helper")" in
    *'Renderer).app') sign --options runtime --entitlements "$entitlements/renderer.entitlements" "$helper" ;;
    *'GPU).app') sign --options runtime --entitlements "$entitlements/gpu.entitlements" "$helper" ;;
    *) sign --options runtime "$helper" ;;
  esac
done
for tool in chrome_crashpad_handler app_mode_loader web_app_shortcut_copier; do
  [ ! -f "$version_dir/Helpers/$tool" ] || sign --options runtime "$version_dir/Helpers/$tool"
done
sign "$framework"
sign --identifier "$bundle_id" "$app"
/usr/bin/codesign --verify --deep --strict "$app"
/usr/bin/codesign --verify -R="$apple_requirement" "$app"

release="$(mktemp -d "$artifacts/$(date +%Y%m%d-%H%M%S).XXXXXX")"
mv "$app" "$release/"
printf 'app: %s/%s.app\n' "$release" "$app_name"
