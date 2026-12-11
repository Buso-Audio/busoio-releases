#!/usr/bin/env python3
"""
Writes release-notes.json, the snapshot the release notes page falls back on
when the GitHub API can't be reached (rate limit, outage, blocked network).

    python3 tools/make-snapshot.py [path/to/release-notes.json]

It reads the same public API the page reads, so the snapshot holds exactly
what the page would show: a private repository contributes nothing, even when
the token below could read it.

GITHUB_TOKEN, if set, only buys a higher rate limit (CI runners share IPs and
run out of anonymous calls). It is never written to the output.

When no release has changed, the file is left as it was. When GitHub can't be
read, the script exits 1 and the file is left as it was: a failed run must
never replace a good snapshot with an empty one.
"""
import json
import os
import ssl
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

REPOS = ["Buso-Audio/BUSOIO-Release", "Buso-Audio/busoio-releases"]

# The python.org installer on macOS ships without CA certificates until its
# "Install Certificates" step is run; macOS keeps its own bundle here. The
# connection is verified either way.
TLS = ssl.create_default_context()
if not TLS.get_ca_certs() and os.path.exists("/etc/ssl/cert.pem"):
    TLS.load_verify_locations("/etc/ssl/cert.pem")


def get(path):
    request = urllib.request.Request(
        f"https://api.github.com/{path}",
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "busoio-release-notes-snapshot",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(request, timeout=30, context=TLS) as response:
        return json.load(response)


def public_releases(repo):
    try:
        if get(f"repos/{repo}").get("private"):
            print(f"{repo}: private, left out", file=sys.stderr)
            return []
    except urllib.error.HTTPError as error:
        if error.code == 404:
            print(f"{repo}: not public, left out", file=sys.stderr)
            return []
        raise

    releases = []
    for r in get(f"repos/{repo}/releases?per_page=100"):
        if r.get("draft"):
            continue
        # The same fields, in the same shape, as app.js keeps from a live answer.
        # Download counts are left out on purpose: they change all the time.
        releases.append({
            "tag_name": r["tag_name"],
            "name": r.get("name") or "",
            "published_at": r["published_at"],
            "draft": False,
            "prerelease": bool(r.get("prerelease")),
            "body": r.get("body") or "",
            "html_url": r["html_url"],
            "assets": [
                {"name": a["name"], "size": a["size"], "browser_download_url": a["browser_download_url"]}
                for a in r.get("assets", [])
            ],
        })
    return releases


def main():
    if len(sys.argv) > 1:
        path = Path(sys.argv[1])
    else:
        path = Path(__file__).resolve().parent.parent / "release-notes.json"

    try:
        repos = {repo: public_releases(repo) for repo in REPOS}
    except (OSError, ValueError, KeyError) as error:   # URLError and HTTPError are OSErrors
        sys.exit(f"Could not read the releases from GitHub; {path.name} left as it was. {error}")

    try:
        if json.loads(path.read_text(encoding="utf-8")).get("repos") == repos:
            print(f"{path.name}: no release changed, left as it was")
            return
    except (OSError, ValueError):
        pass

    snapshot = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "repos": repos,
    }
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(snapshot, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    temporary.replace(path)
    counts = ", ".join(f"{repo} {len(releases)}" for repo, releases in repos.items())
    print(f"{path.name}: written ({counts})")


if __name__ == "__main__":
    main()
