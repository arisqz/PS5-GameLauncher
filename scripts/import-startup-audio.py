#!/usr/bin/env python3
"""Prepare the startup-audio sidecar from a local official 2.0.0 portable ZIP."""
import argparse
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile

EXPECTED_SHA256 = "97dc44a4bb95b895a10f0a55cfc047f1d256af720e4d49d106bda49e103f4abc"
PACK_DIR = "ps5assets/sounds/ps5/"
STARTUP_FILES = ("sfx_coldboot.ogg", "bgm_onboarding.ogg", "open_home.wav")


def install(zip_path: Path, launcher_folder: Path) -> None:
    with zip_path.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != EXPECTED_SHA256:
            raise SystemExit("The input does not match the official Windows x64 2.0.0 portable ZIP.")
        source.seek(0)
        with ZipFile(source) as archive:
            manifest = json.loads(archive.read(PACK_DIR + "pack.json"))
            track = dict(manifest["music"]["onboarding"])
            encoded = manifest["encoded"]
            if (encoded[manifest["boot"]["cold"]], encoded[track["file"]]) != STARTUP_FILES[:2]:
                raise SystemExit("Unexpected audio manifest in the official ZIP.")
            files = {name: archive.read(PACK_DIR + name) for name in STARTUP_FILES}
    folder = launcher_folder / PACK_DIR
    folder.mkdir(exist_ok=True, parents=True)
    for filename, content in files.items():
        (folder / filename).write_bytes(content)
    track["file"] = STARTUP_FILES[1]
    sidecar = {
        "boot": {"cold": STARTUP_FILES[0], "home": STARTUP_FILES[2]},
        "uiGainDb": manifest["uiGainDb"],
        "music": {"onboarding": track},
    }
    (folder / "boot-pack.json").write_text(json.dumps(sidecar, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release_zip", type=Path)
    parser.add_argument("launcher_folder", type=Path, help="folder containing the built Windows launcher")
    args = parser.parse_args()
    install(args.release_zip, args.launcher_folder)
