#!/usr/bin/env python3
"""Serve and publish Voyager's per-user Sparkle feed on the loopback interface."""

import argparse
import fcntl
import http.client
import http.server
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET


HOST = "127.0.0.1"
PORT = 43873
ORIGIN = f"http://{HOST}:{PORT}"
FEED_URL = f"{ORIGIN}/appcast.xml"
LABEL = "com.stamatisfloratos.voyager.local-updates"
BUNDLE_ID = "com.stamatisfloratos.voyager"
SPARKLE_ACCOUNT = "voyager-local"
SPARKLE_KEY_ARGS = ("--account", SPARKLE_ACCOUNT)
EMPTY_APPCAST = b'<?xml version="1.0" encoding="utf-8"?>\n<rss version="2.0"><channel><title>Voyager</title></channel></rss>\n'
SPARKLE_NS = "{http://www.andymatuschak.org/xml-namespaces/sparkle}"
ROOT = Path(__file__).resolve().parent.parent
STATE = Path.home() / "Library/Application Support/Voyager Local Updates"
FEED = STATE / "feed"
RUNTIME = STATE / "local-update.py"
AGENT = Path.home() / "Library/LaunchAgents" / f"{LABEL}.plist"
DOMAIN = f"gui/{os.getuid()}"
APPLE_REQUIREMENT = "anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"


def run(*args, capture=False):
    return subprocess.run(args, check=True, capture_output=capture, text=capture)


def sparkle_bin():
    return Path(os.environ.get("SPARKLE_BIN", ROOT / "apps/browser/macos/Pods/Sparkle/bin"))


def secure_state():
    for path in (STATE, FEED):
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError(f"Expected a private directory owned by this user at {path}")


class FeedHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.respond(body=True)

    def do_HEAD(self):
        self.respond(body=False)

    def respond(self, body):
        if self.headers.get("Host") != f"{HOST}:{PORT}":
            self.send_error(421)
            return
        path = self.path.partition("?")[0]
        if path == "/health":
            self.send_headers("text/plain", len(LABEL), "no-store")
            if body:
                self.wfile.write(LABEL.encode())
            return
        if path == "/appcast.xml":
            content_type, caching = "application/rss+xml", "no-cache"
        elif re.fullmatch(r"/Voyager-[1-9][0-9]*\.zip", path):
            content_type, caching = "application/zip", "private, max-age=86400"
        else:
            self.send_error(404)
            return
        try:
            fd = os.open(FEED / path[1:], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            self.send_error(404)
            return
        with os.fdopen(fd, "rb") as update:
            info = os.fstat(update.fileno())
            if not stat.S_ISREG(info.st_mode):
                self.send_error(404)
                return
            self.send_headers(content_type, info.st_size, caching)
            if body:
                try:
                    shutil.copyfileobj(update, self.wfile)
                except (BrokenPipeError, ConnectionResetError):
                    pass

    def send_headers(self, content_type, length, caching):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", caching)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()

    def log_message(self, *_):
        pass


def serve():
    secure_state()
    with http.server.ThreadingHTTPServer((HOST, PORT), FeedHandler) as server:
        server.serve_forever()


def healthy():
    connection = http.client.HTTPConnection(HOST, PORT, timeout=1)
    try:
        connection.request("GET", "/health")
        response = connection.getresponse()
        return response.status == 200 and response.read(len(LABEL) + 1) == LABEL.encode()
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()


def agent_file():
    return {
        "Label": LABEL,
        "ProgramArguments": ["/usr/bin/python3", "-I", str(RUNTIME), "serve"],
        "RunAtLoad": True,
        "KeepAlive": {"SuccessfulExit": False},
    }


def check_agent():
    if not AGENT.exists():
        return False
    with AGENT.open("rb") as handle:
        if plistlib.load(handle) != agent_file():
            raise ValueError(f"An unfamiliar launch agent already exists at {AGENT}")
    return True


def bootout_agent():
    service = f"{DOMAIN}/{LABEL}"
    if subprocess.run(("/bin/launchctl", "print", service), capture_output=True).returncode == 0:
        run("/bin/launchctl", "bootout", service)


def verify_or_initialize_feed(sparkle):
    appcast = FEED / "appcast.xml"
    with (STATE / ".publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if appcast.exists():
            run(str(sparkle / "sign_update"), *SPARKLE_KEY_ARGS, "--verify", str(appcast))
            feed_item(appcast, allow_empty=True)
            return
        with tempfile.TemporaryDirectory(prefix=".bootstrapping.", dir=STATE) as tmp:
            pending = Path(tmp) / "appcast.xml"
            pending.write_bytes(EMPTY_APPCAST)
            run(str(sparkle / "sign_update"), *SPARKLE_KEY_ARGS, str(pending))
            run(str(sparkle / "sign_update"), *SPARKLE_KEY_ARGS, "--verify", str(pending))
            if feed_item(pending, allow_empty=True)[0] != 0:
                raise ValueError("The bootstrap appcast must not contain a release")
            os.replace(pending, appcast)


def install():
    secure_state()
    configured = check_agent()
    sparkle = sparkle_bin()
    run(str(sparkle / "generate_keys"), *SPARKLE_KEY_ARGS, "-p", capture=True)
    verify_or_initialize_feed(sparkle)
    source = Path(__file__).read_bytes()
    if configured and RUNTIME.is_file() and RUNTIME.read_bytes() == source and healthy():
        return
    if configured:
        bootout_agent()
    atomic_write(RUNTIME, source)
    AGENT.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(AGENT, plistlib.dumps(agent_file()))
    run("/bin/launchctl", "bootstrap", DOMAIN, str(AGENT))
    for _ in range(30):
        if healthy():
            print(f"Voyager local updates are served at {FEED_URL}")
            return
        time.sleep(0.2)
    raise ValueError(f"The local update agent did not answer at {ORIGIN}")


def uninstall():
    if check_agent():
        bootout_agent()
        AGENT.unlink()


def atomic_write(path, contents):
    fd, temp = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(contents)
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)


def app_info(app):
    with (app / "Contents/Info.plist").open("rb") as handle:
        return plistlib.load(handle)


def integer_version(value):
    if not isinstance(value, str) or not re.fullmatch(r"[1-9][0-9]*", value):
        raise ValueError(f"Expected a positive integer build number, got {value!r}")
    return int(value)


def signing_team(app):
    result = run("/usr/bin/codesign", "-dv", "--verbose=4", str(app), capture=True)
    match = re.search(r"^TeamIdentifier=([A-Z0-9]{10})$", result.stderr, re.MULTILINE)
    if not match:
        raise ValueError(f"No Developer ID signing team for {app}")
    return match[1]


def feed_item(appcast, *, allow_empty=False):
    root = ET.parse(appcast).getroot()
    channel = root.find("channel")
    if root.tag != "rss" or channel is None:
        raise ValueError("The local appcast must be an RSS feed with a channel")
    items = channel.findall("item")
    if allow_empty and not items:
        return 0, None
    if len(items) != 1:
        raise ValueError("The local appcast must contain exactly one release")
    version = integer_version(items[0].findtext(f"{SPARKLE_NS}version"))
    enclosure = items[0].find("enclosure")
    if enclosure is None or items[0].find(f"{SPARKLE_NS}channel") is not None:
        raise ValueError("The local appcast must contain one untagged Sparkle enclosure")
    if enclosure.get("url") != f"{ORIGIN}/Voyager-{version}.zip":
        raise ValueError("The Sparkle enclosure URL is outside the local feed")
    if not enclosure.get(f"{SPARKLE_NS}edSignature"):
        raise ValueError("The Sparkle enclosure is unsigned")
    return version, enclosure


def publish(app):
    secure_state()
    if not healthy():
        raise ValueError("Start the local feed using scripts/local-update.py install before publishing")

    info = app_info(app)
    revision = info.get("VoyagerSourceRevision", "")
    if app.name != "Voyager.app" or info.get("CFBundleIdentifier") != BUNDLE_ID or info.get("VoyagerAppVariant") != "stable":
        raise ValueError("Publish a stable Voyager.app artifact built by scripts/local-build.sh")
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("An artifact built from uncommitted source cannot be published")
    if info.get("SUFeedURL") != FEED_URL or not info.get("SURequireSignedFeed") or not info.get("SUVerifyUpdateBeforeExtraction"):
        raise ValueError("The stable artifact does not require signed updates from the local feed")
    version = integer_version(info.get("CFBundleVersion"))

    run("/usr/bin/codesign", "--verify", "--deep", "--strict", str(app))
    run("/usr/bin/codesign", "--verify", f"-R={APPLE_REQUIREMENT}", str(app))
    installed = Path("/Applications/Voyager.app")
    if installed.exists():
        if app == installed:
            raise ValueError("Publish from a staged artifact outside /Applications")
        previous = app_info(installed)
        if previous.get("CFBundleIdentifier") != BUNDLE_ID or signing_team(installed) != signing_team(app):
            raise ValueError("The archive must match the installed stable bundle ID and signing team")
        if version <= integer_version(previous.get("CFBundleVersion")):
            raise ValueError("The build number must be greater than the installed stable build")
        if previous.get("VoyagerAppVariant") == "stable" and previous.get("SUPublicEDKey") != info.get("SUPublicEDKey"):
            raise ValueError("The artifact must use the installed stable update key")

    sparkle = sparkle_bin()
    key = run(str(sparkle / "generate_keys"), *SPARKLE_KEY_ARGS, "-p", capture=True).stdout.strip()
    if not key or key != info.get("SUPublicEDKey"):
        raise ValueError("The app's Sparkle public key does not match the voyager-local Keychain key")
    appcast = FEED / "appcast.xml"
    with (STATE / ".publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if appcast.exists():
            run(str(sparkle / "sign_update"), *SPARKLE_KEY_ARGS, "--verify", str(appcast))
            previous_version, _ = feed_item(appcast, allow_empty=True)
            if version <= previous_version:
                raise ValueError(f"The build number must be greater than the published build {previous_version}")
        with tempfile.TemporaryDirectory(prefix=".publishing.", dir=STATE) as tmp:
            work = Path(tmp)
            archive = work / f"Voyager-{version}.zip"
            appcast_new = work / "appcast.xml"
            run("/usr/bin/ditto", "-c", "-k", "--keepParent", str(app), str(archive))
            run(str(sparkle / "generate_appcast"), *SPARKLE_KEY_ARGS, "--maximum-versions", "1", "--maximum-deltas", "0",
                "--download-url-prefix", f"{ORIGIN}/", "-o", str(appcast_new), str(work))
            run(str(sparkle / "sign_update"), *SPARKLE_KEY_ARGS, "--verify", str(appcast_new))
            generated_version, enclosure = feed_item(appcast_new)
            if generated_version != version or int(enclosure.get("length", "0")) != archive.stat().st_size:
                raise ValueError("The appcast does not match the built archive")
            run(str(sparkle / "sign_update"), *SPARKLE_KEY_ARGS, "--verify", str(archive), enclosure.attrib[f"{SPARKLE_NS}edSignature"])
            if not healthy():
                raise ValueError("The local feed stopped before publication")
            os.replace(archive, FEED / archive.name)
            os.replace(appcast_new, appcast)
    print(f"Published Voyager build {version} ({revision}) to {FEED_URL}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("install", help="start the per-user launch agent")
    commands.add_parser("uninstall", help="stop and remove the per-user launch agent")
    commands.add_parser("serve", help="serve the updates in the foreground")
    promote = commands.add_parser("publish", help="publish a verified stable artifact")
    promote.add_argument("app", type=Path, metavar="Voyager.app")
    args = parser.parse_args()
    try:
        if args.command == "publish":
            publish(args.app.resolve(strict=True))
        else:
            {"install": install, "uninstall": uninstall, "serve": serve}[args.command]()
    except (OSError, ValueError, ET.ParseError, subprocess.CalledProcessError) as error:
        sys.exit(f"local-update: {error}")


if __name__ == "__main__":
    main()
