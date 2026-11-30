#!/usr/bin/env python3
"""Install the first stable and test pair, or replace the test app alone."""

import argparse
import os
import plistlib
import re
import subprocess
import tempfile
from pathlib import Path

STABLE_ID = "com.stamatisfloratos.voyager"
TEST_ID = f"{STABLE_ID}.test"
DEVELOPER_ID = "anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
NAMES = {"stable": "Voyager", "test": "Voyager Build"}
LOCAL_FEED = "http://127.0.0.1:43873/appcast.xml"


def run(*args):
    return subprocess.run(args, check=True, capture_output=True, text=True)


def info(app):
    with (app / "Contents" / "Info.plist").open("rb") as file:
        return plistlib.load(file)


def check_signature(app):
    run("/usr/bin/codesign", "--verify", "--deep", "--strict", str(app))
    run("/usr/bin/codesign", "--verify", "--strict", "-R=" + DEVELOPER_ID, str(app))
    signature = run("/usr/bin/codesign", "--display", "--verbose=4", str(app)).stderr
    team = re.search(r"^TeamIdentifier=([A-Z0-9]{10})$", signature, re.M)
    if not team:
        raise ValueError(f"Cannot identify the signing team for {app}")
    return team[1]


def verify(app, variant):
    properties = info(app)
    expected_id = STABLE_ID if variant == "stable" else TEST_ID
    if (properties.get("CFBundleIdentifier") != expected_id
            or properties.get("VoyagerAppVariant") != variant
            or properties.get("CFBundleDisplayName") != NAMES[variant]):
        raise ValueError(f"{app} is not a {variant} Voyager bundle")
    if variant == "stable":
        if (properties.get("SUFeedURL") != LOCAL_FEED
                or properties.get("SURequireSignedFeed") is not True
                or properties.get("SUVerifyUpdateBeforeExtraction") is not True
                or properties.get("SUAllowsAutomaticUpdates") is not False):
            raise ValueError("The stable app must require signed local updates and manual installation.")
    elif properties.get("SUFeedURL") or properties.get("SUPublicEDKey"):
        raise ValueError("The test app must not have an update feed or signing key.")
    return check_signature(app)


def check_closed(apps):
    commands = (line.strip() for line in run("/bin/ps", "-axo", "comm=").stdout.splitlines())
    processes = [Path(command).resolve() for command in commands if command.startswith("/") and ".app/" in command]
    active = [str(app) for app in apps if any(app in process.parents for process in processes)]
    if active:
        raise ValueError("Quit this Voyager copy before installing: " + ", ".join(active))


def install(args):
    applications = args.applications.resolve()
    backups = args.backups.expanduser().resolve()
    if any(path.suffix == ".app" for root in (applications, backups) for path in (root, *root.parents)):
        raise ValueError("Choose Applications and backup directories outside app bundles.")
    test = applications / "Voyager Build.app"
    stable = applications / "Voyager.app"
    candidates = {"test": args.test_app.resolve()}
    if args.command == "bootstrap":
        if os.path.lexists(stable):
            raise ValueError("Voyager is already installed. Use its update button to update the stable app.")
        candidates["stable"] = args.stable_app.resolve()

    teams = {verify(path, variant) for variant, path in candidates.items()}
    if len(teams) != 1:
        raise ValueError("Stable and test must use the same Developer ID team.")
    if args.command == "test" and os.path.lexists(stable):
        if stable.is_symlink() or verify(stable, "stable") not in teams:
            raise ValueError("The installed stable app uses a different Developer ID team.")

    previous_test = os.path.lexists(test)
    if previous_test:
        if test.is_symlink():
            raise ValueError(f"The installed path is a symbolic link: {test}")
        test_id = info(test).get("CFBundleIdentifier")
        if test_id == STABLE_ID:
            if args.command != "bootstrap":
                raise ValueError("Voyager Build is still the previous stable app. Bootstrap both channels first.")
            requirement = run("/usr/bin/codesign", "--display", "--requirements", "-", str(test))
            output = requirement.stdout + "\n" + requirement.stderr
            old_requirement = next((line.removeprefix("designated => ") for line in output.splitlines()
                                    if line.startswith("designated => ")), "")
            if not old_requirement:
                raise ValueError("Cannot read the previous stable app's signing requirement.")
            run("/usr/bin/codesign", "--verify", "-R=" + old_requirement, str(candidates["stable"]))
            old_build = info(test).get("CFBundleVersion", "")
            new_build = info(candidates["stable"]).get("CFBundleVersion", "")
            if not (old_build.isascii() and old_build.isdecimal() and new_build.isascii()
                    and new_build.isdecimal() and int(new_build) > int(old_build)):
                raise ValueError("The first stable build must be newer than the previous signed Voyager.")
        elif test_id != TEST_ID:
            raise ValueError(f"Unexpected application at {test}")
        if check_signature(test) not in teams:
            raise ValueError("The existing app uses a different Developer ID team.")

    for path in candidates.values():
        if path in (stable, test):
            raise ValueError("Use a staged build as the installer input.")
    destinations = {"test": test, "stable": stable}
    changed = [destinations[variant] for variant in candidates]
    check_closed(changed)

    with tempfile.TemporaryDirectory(prefix=".voyager-install-", dir=applications) as directory:
        stage = Path(directory)
        for variant, candidate in candidates.items():
            staged = stage / destinations[variant].name
            run("/bin/cp", "-cR", str(candidate), str(staged))
            verify(staged, variant)

        check_closed(changed)
        backup = None
        if previous_test:
            backups.mkdir(mode=0o700, parents=True, exist_ok=True)
            backup = Path(tempfile.mkdtemp(prefix="previous-app-", dir=backups))
            archived = backup / "Previous app"
            test.rename(archived)
            try:
                (archived / "Contents").rename(archived / "Archived Contents")
            except OSError:
                archived.rename(test)
                raise
        placed = []
        try:
            for variant, destination in destinations.items():
                if variant not in candidates:
                    continue
                if os.path.lexists(destination):
                    raise FileExistsError(f"An application appeared while installing: {destination}")
                (stage / destination.name).rename(destination)
                placed.append(destination)
                verify(destination, variant)
        except (OSError, ValueError, subprocess.CalledProcessError):
            for destination in reversed(placed):
                destination.rename(stage / destination.name)
            if backup:
                archived = backup / "Previous app"
                (archived / "Archived Contents").rename(archived / "Contents")
                archived.rename(test)
                backup.rmdir()
            raise

    for destination in placed:
        print(f"Installed {destination}")
    if backup:
        print(f"Previous app saved at {backup}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--applications", type=Path, default=Path("/Applications"))
    parser.add_argument("--backups", type=Path,
                        default=Path.home() / "Library/Application Support/Voyager Local Updates/Backups.noindex")
    commands = parser.add_subparsers(dest="command", required=True)
    bootstrap = commands.add_parser("bootstrap", help="Install both builds for the first time.")
    bootstrap.add_argument("stable_app", type=Path)
    bootstrap.add_argument("test_app", type=Path)
    test = commands.add_parser("test", help="Replace Voyager Build while stable stays available.")
    test.add_argument("test_app", type=Path)
    try:
        install(parser.parse_args())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        detail = error.stderr.strip() if isinstance(error, subprocess.CalledProcessError) else str(error)
        parser.exit(1, f"{detail or error}\n")


if __name__ == "__main__":
    main()
