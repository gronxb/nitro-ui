"""Install the example on a fresh ADC device without submitting the build to Google."""

import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET


def submission_button(xml):
    nodes = list(ET.fromstring(xml).iter("node"))
    play_nodes = [n for n in nodes if n.get("package") == "com.android.vending"]
    titles = {"Send app for scanning?", "Send app for a security check?"}
    if not any(n.get("text") in titles for n in play_nodes):
        return None
    for node in play_nodes:
        text = node.get("text", "").replace("’", "'").casefold()
        if text == "don't send":
            bounds = re.fullmatch(
                r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", "")
            )
            if bounds:
                x1, y1, x2, y2 = map(int, bounds.groups())
                return (x1 + x2) // 2, (y1 + y2) // 2
    return None


def install(serial, apk):
    adb = ["adb", "-s", serial]
    shell = adb + ["shell"]
    deadline = time.monotonic() + 180
    with subprocess.Popen(adb + ["install", apk]) as process:
        try:
            while process.poll() is None:
                if time.monotonic() > deadline:
                    raise TimeoutError("Android did not finish installing the example")
                focus = subprocess.check_output(
                    shell + ["dumpsys", "window", "windows"], timeout=12
                )
                if (
                    b"com.google.android.finsky.protectdialogs.activity.PlayProtectDialogsActivity"
                    in focus
                ):
                    path = "/data/local/tmp/nitro-review-window.xml"
                    subprocess.run(
                        shell + ["uiautomator", "dump", path], check=True, timeout=15
                    )
                    xml = subprocess.check_output(shell + ["cat", path], timeout=10)
                    point = submission_button(xml)
                    if point:
                        x, y = point
                        subprocess.run(
                            shell + ["input", "tap", str(x), str(y)],
                            check=True,
                            timeout=10,
                        )
                time.sleep(1)
            if process.returncode:
                raise RuntimeError(
                    f"Android package installation exited with {process.returncode}"
                )
        finally:
            if process.poll() is None:
                process.kill()


if __name__ == "__main__":
    install(*sys.argv[1:])
