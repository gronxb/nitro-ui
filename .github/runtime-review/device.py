"""Run the installed example and retain UI evidence on a dedicated test device."""

import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

PLATFORM, DEVICE, PROFILE, REVISION = sys.argv[1:]
OUT = Path(os.environ["EVIDENCE_DIR"])
OUT.mkdir(parents=True, exist_ok=True)
ANDROID_APP = "com.margelo.nitroui.example"
IOS_APP = "com.margelo.NitroUI-Example"
ADB = ["adb", "-s", DEVICE]
SIM = ["xcrun", "simctl"]
EXPECTED = {
    "autofocus": True,
    "autofocus.keyboardInset": "positive",
    "immediate.return": True,
    "immediate.focused": True,
    "immediate.keyboardInset": "positive",
    "cancel.focusReturn": True,
    "cancel.blurReturn": True,
    "cancel.focused": False,
    "cancel.keyboardInset": 0,
    "reused.return": False,
    "reused.focused": False,
    "covered.return": False,
    "covered.focused": False,
    "uncovered.focused": False,
    "complete": True,
}


def run(args):
    return subprocess.check_output(args, timeout=40, stderr=subprocess.DEVNULL)


def android_screenshot(name):
    destination = OUT / (name + ".png")
    # Capture keyboard state and pixels on the device before transferring the image across ADB.
    remote = "/sdcard/nitro-runtime-capture.png"
    output = run(
        ADB
        + [
            "shell",
            "dumpsys input_method | grep -m1 mInputShown; screencap -p " + remote,
        ]
    )
    run(ADB + ["pull", remote, str(destination)])
    match = re.search(rb"\bmInputShown=(true|false)\b", output)
    return match[1] == b"true" if match else None


def main():
    temporary = Path(os.environ["RUNNER_TEMP"]) / "runtime-device.log"
    values = {}
    ime_samples = {}
    samples = {}
    if PLATFORM == "android":
        run(
            ADB
            + ["shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", "1"]
        )
        run(ADB + ["logcat", "-c"])
        logger = ADB + ["logcat", "-v", "brief", "NitroUI:V", "*:S"]
        movie = ADB + [
            "shell",
            "screenrecord",
            "--time-limit",
            "55",
            "/sdcard/nitro-focus.mp4",
        ]
        launch = ADB + [
            "shell",
            "am",
            "start",
            "-W",
            "-n",
            ANDROID_APP + "/.MainActivity",
        ]
    else:
        logger = SIM + [
            "spawn",
            DEVICE,
            "log",
            "stream",
            "--level",
            "info",
            "--style",
            "compact",
            "--predicate",
            'category == "JavaScript"',
        ]
        movie = SIM + [
            "io",
            DEVICE,
            "recordVideo",
            "--codec=h264",
            str(OUT / "session.mp4"),
        ]
        launch = SIM + ["launch", DEVICE, IOS_APP]
    with temporary.open("wb") as stream:
        logs = subprocess.Popen(logger, stdout=stream, stderr=subprocess.DEVNULL)
        recording = subprocess.Popen(
            movie, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        try:
            time.sleep(2)
            run(launch)
            started = time.monotonic()
            if PROFILE == "scenario":
                from scenario import exercise

                time.sleep(2)
                app = ANDROID_APP if PLATFORM == "android" else IOS_APP
                samples["scenario"] = exercise(DEVICE, app, OUT)
            observation_limit = 180 if PLATFORM == "ios" else 65
            while (
                PROFILE != "scenario" and time.monotonic() - started < observation_limit
            ):
                time.sleep(0.7)
                data = temporary.read_bytes()[-200000:].decode(errors="replace")
                for match in re.finditer(
                    r'NITRO_RUNTIME (\{"check":"[\w.]+","value":(?:true|false|-?[\d.]+)\})',
                    data,
                ):
                    event = json.loads(match[1])
                    key = event["check"]
                    if key not in EXPECTED or key in values:
                        continue
                    values[key] = event["value"]
                    print(json.dumps(event), flush=True)
                    if PLATFORM == "android" and key in (
                        "autofocus.keyboardInset",
                        "immediate.keyboardInset",
                        "cancel.keyboardInset",
                        "covered.focused",
                    ):
                        ime_samples[key] = android_screenshot(key)
                if PROFILE == "launch" and time.monotonic() - started > 8:
                    if PLATFORM == "android":
                        resumed = run(
                            ADB + ["shell", "dumpsys", "activity", "activities"]
                        ).decode(errors="replace")
                        samples["foreground"] = any(
                            ANDROID_APP in line
                            for line in resumed.splitlines()
                            if "topResumedActivity" in line
                            or "mResumedActivity" in line
                        )
                    else:
                        services = run(
                            SIM + ["spawn", DEVICE, "launchctl", "list"]
                        ).decode(errors="replace")
                        samples["foreground"] = any(
                            IOS_APP in line and line.split()[0].isdigit()
                            for line in services.splitlines()
                        )
                    break
                if values.get("complete") is True:
                    break
        finally:
            if PLATFORM == "android":
                android_screenshot("final")
                subprocess.run(
                    ADB + ["shell", "pkill", "-2", "screenrecord"],
                    timeout=10,
                    check=False,
                )
            else:
                recording.send_signal(signal.SIGINT)
            try:
                recording.wait(timeout=60)
            except subprocess.TimeoutExpired:
                recording.kill()
                recording.wait()
            logs.terminate()
            logs.wait(timeout=10)
        if PLATFORM == "android":
            run(ADB + ["pull", "/sdcard/nitro-focus.mp4", str(OUT / "session.mp4")])
        else:
            still = Path(__file__).with_name("still.swift")
            subprocess.run(
                ["swift", str(still), str(OUT / "session.mp4"), str(OUT / "final.png")],
                check=True,
                timeout=120,
            )
    checks = {}
    if PROFILE == "focus":
        for key, expected in EXPECTED.items():
            if key not in values:
                checks[key] = "unobserved"
                continue
            actual = values[key]
            matches = actual > 0 if expected == "positive" else actual == expected
            checks[key] = "pass" if matches else "fail"
    elif PROFILE == "scenario":
        checks["scenario"] = samples["scenario"]
    else:
        checks["launch"] = "pass" if samples.get("foreground") else "fail"
    result = {
        "platform": PLATFORM,
        "revision": REVISION,
        "profile": PROFILE,
        "plan_id": os.getenv("PLAN_ID", ""),
        "values": values,
        "checks": checks,
        "ime": ime_samples,
    }
    (OUT / "result.json").write_text(json.dumps(result, indent=2))
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
