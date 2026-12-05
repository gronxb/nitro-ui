"""Publish the exact UI verification fixture and extract bounded public media files."""

import io
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

API = "repos/margelo/nitro-ui"
PATH = ".github/workflows/review-runtime.yml"


def api(path, body=None):
    args = ["gh", "api", API + "/" + path]
    if body is not None:
        args.extend(["--method", "POST", "--input", "-"])
    return json.loads(
        subprocess.check_output(
            args, input=json.dumps(body).encode() if body is not None else None
        )
    )


def source(run_id):
    run = api("actions/runs/" + run_id)
    if (
        run["event"] != "workflow_dispatch"
        or run["head_branch"] != "triage-runtime"
        or run["path"] != PATH
        or run["head_repository"]["full_name"] != "margelo/nitro-ui"
    ):
        raise ValueError("Unrecognized device workflow")
    match = re.fullmatch(
        r"Runtime PR ([1-9][0-9]*) at ([a-f0-9]{40}) on ([a-f0-9]{40}) \((focus|launch|scenario)\)(?: \[[0-9a-f]{64}\])?",
        run["display_title"],
    )
    if not match:
        raise ValueError("Invalid device run title")
    return run, match.groups()


def capture(run_id, platform, side):
    run, (_, _, _, profile) = source(run_id)
    if platform not in ("android", "ios") or side not in ("base", "head"):
        raise ValueError("Unknown platform or revision")
    attempt = run["run_attempt"]
    jobs = api(f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")["jobs"]
    if not any(
        j["name"] == f"device ({side}, {platform})"
        and j["conclusion"] == "success"
        and j["runner_group_name"] == "GitHub Actions"
        for j in jobs
    ):
        return
    name = f"evidence-{platform}-{side}-{attempt}"
    data = api(f"actions/runs/{run_id}/artifacts?name={name}")["artifacts"]
    matches = [
        a
        for a in data
        if a["name"] == name
        and not a["expired"]
        and a["size_in_bytes"] <= 64 * 1024 * 1024
    ]
    if len(matches) != 1:
        raise ValueError("Missing device evidence")
    artifact_id = matches[0]["id"]
    raw = subprocess.check_output(
        ["gh", "api", f"{API}/actions/artifacts/{artifact_id}/zip"], timeout=120
    )
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        picture = (
            "autofocus.keyboardInset.png"
            if profile == "focus"
            and "autofocus.keyboardInset.png" in archive.namelist()
            else "final.png"
        )
        for entry, extension in [(picture, "png"), ("session.mp4", "mp4")]:
            info = archive.getinfo(entry)
            if info.file_size < 100 or info.file_size > 64 * 1024 * 1024:
                raise ValueError("Invalid media length")
            media = archive.read(info)
            if extension == "png" and not media.startswith(b"\x89PNG\r\n\x1a\n"):
                raise ValueError("Invalid screenshot")
            if extension == "mp4" and media[4:8] != b"ftyp":
                raise ValueError("Invalid recording")
            Path(f"{platform}-{side}.{extension}").write_bytes(media)


def fixture(run_id):
    run, (number, head, base, profile) = source(run_id)
    if profile != "focus":
        return
    jobs = api(
        f"actions/runs/{run_id}/attempts/{run['run_attempt']}/jobs?per_page=100"
    )["jobs"]
    if not any(
        j["name"].startswith("device (")
        and j["conclusion"] == "success"
        and j["runner_group_name"] == "GitHub Actions"
        for j in jobs
    ):
        return
    harness = run["head_sha"]
    # The parent records the reviewed source. The new tree contains only the trusted fixture and driver.
    files = []
    directory = api(f"contents/.github/runtime-review?ref={harness}")
    blobs = {
        entry["name"]: entry["sha"] for entry in directory if entry["type"] == "file"
    }
    names = ["FocusProbe.tsx", "device.py"]
    if "still.swift" in blobs:
        names.append("still.swift")
    for name in names:
        files.append(
            {"path": name, "mode": "100644", "type": "blob", "sha": blobs[name]}
        )
    instructions = f"""# Text input device check

The parent of this evidence commit is the tested head `{head}` from PR #{number}. The comparison used `{base}`.

From this branch in an isolated test environment:

```sh
git worktree add --detach ../focus-example {head}
cp FocusProbe.tsx ../focus-example/apps/example/src/App.tsx
(cd ../focus-example && git submodule update --init --recursive && bun install --frozen-lockfile)
(cd ../focus-example/apps/example && bun run nitro-ui android --release --build-only)
```

For iOS, use `bun run nitro-ui ios --release --build-only`. Install the built app on a fresh device. Set `RUNNER_TEMP` and `EVIDENCE_DIR` to working directories and run `python3 device.py PLATFORM DEVICE focus {head}` with `android` or `ios` and the target device ID. To compare the base, repeat against `{base}`.

[Builds and device logs]({run["html_url"]}).
"""
    files.append(
        {
            "path": "README.md",
            "mode": "100644",
            "type": "blob",
            "content": instructions,
        }
    )
    tree = api("git/trees", {"tree": files})["sha"]
    ref = f"triage-repro/{number}-{head[:12]}-{harness[:8]}"
    refs = api("git/matching-refs/heads/" + ref)
    for row in refs:
        if row["ref"] == "refs/heads/" + ref:
            existing = api("git/commits/" + row["object"]["sha"])
            if existing["tree"]["sha"] != tree or existing["parents"][0]["sha"] != head:
                raise ValueError("Existing reproduction branch has other work")
            return
    commit = api(
        "git/commits",
        {
            "message": f"test(renderer): verify input focus on PR #{number}",
            "tree": tree,
            "parents": [head],
        },
    )
    api("git/refs", {"ref": "refs/heads/" + ref, "sha": commit["sha"]})


if __name__ == "__main__":
    if sys.argv[1] == "capture":
        capture(*sys.argv[2:])
    elif sys.argv[1] == "fixture":
        fixture(sys.argv[2])
    else:
        raise ValueError("Unknown publication mode")
