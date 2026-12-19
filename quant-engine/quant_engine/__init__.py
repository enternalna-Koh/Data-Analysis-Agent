"""Deterministic quantitative research engine (V2)."""

from __future__ import annotations

import pathlib
import subprocess
import sys

__version__ = "0.2.0"


def ensure_lightgbm_runtime() -> None:
    """On macOS without Homebrew libomp, bind venv's lib_lightgbm.dylib to scikit-learn's bundled libomp."""
    if sys.platform != "darwin":
        return
    try:
        import lightgbm  # noqa: F401
        return
    except OSError:
        pass

    prefix = pathlib.Path(sys.prefix)
    site_packages = list(prefix.glob("lib/python*/site-packages"))
    if not site_packages:
        return
    sp = site_packages[0]
    lgb_dylib = sp / "lightgbm" / "lib" / "lib_lightgbm.dylib"
    skl_dylibs = sp / "sklearn" / ".dylibs"
    if not (lgb_dylib.exists() and (skl_dylibs / "libomp.dylib").exists()):
        return
    rpath = "@loader_path/../../sklearn/.dylibs"
    subprocess.run(
        ["install_name_tool", "-add_rpath", rpath, str(lgb_dylib)],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["codesign", "--force", "--sign", "-", str(lgb_dylib)],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
