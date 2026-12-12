#!/usr/bin/env python3
"""Design-system invariant verifier for pi-slate-ui (OKLCH/APCA/256/CVD + live PTY layout)."""

import argparse
import json
import math
import os
import shutil
import time
from pathlib import Path

from miniterm import PROJECT, PiPtySession, assert_cells, display_width

SCHEMA_PATH = PROJECT / "node_modules" / "@earendil-works" / "pi-coding-agent" / "schemas" / "theme.schema.json"
DARK_THEME_PATH = PROJECT / "themes" / "slate-dark.json"
LIGHT_THEME_PATH = PROJECT / "themes" / "slate-light.json"

CUBE = [0, 95, 135, 175, 215, 255]
XTERM_256 = [(r, g, b) for r in CUBE for g in CUBE for b in CUBE] + [(8 + i * 10,) * 3 for i in range(24)]


def hex_to_rgb(h: str) -> tuple[int, int, int]:
    h = h.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))


def srgb_to_lin(c: int) -> float:
    x = c / 255.0
    return x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4


def apca_lc(fg: tuple[int, int, int], bg: tuple[int, int, int]) -> float:
    def y_apca(rgb: tuple[int, int, int]) -> float:
        r, g, b = ((c / 255.0) ** 2.4 for c in rgb)
        y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b
        return y if y >= 0.022 else y + (0.022 - y) ** 1.414

    txt_y, bg_y = y_apca(fg), y_apca(bg)
    if abs(bg_y - txt_y) < 0.0005:
        return 0.0
    if bg_y > txt_y:
        sapc = (bg_y ** 0.56 - txt_y ** 0.57) * 1.14
        return 0.0 if sapc < 0.1 else (sapc - 0.027) * 100.0
    sapc = (bg_y ** 0.65 - txt_y ** 0.62) * 1.14
    return 0.0 if sapc > -0.1 else (sapc + 0.027) * 100.0


def quantize_256(rgb: tuple[int, int, int]) -> tuple[int, int, int]:
    return min(XTERM_256, key=lambda c: sum((a - b) ** 2 for a, b in zip(rgb, c)))


def sim_deutan(rgb: tuple[int, int, int]) -> tuple[int, int, int]:
    r, g, b = (srgb_to_lin(c) for c in rgb)

    def to_srgb(v: float) -> int:
        v = max(0.0, min(1.0, v))
        return int(round((12.92 * v if v <= 0.0031308 else 1.055 * (v ** (1 / 2.4)) - 0.055) * 255))

    return (to_srgb(0.625 * r + 0.375 * g), to_srgb(0.700 * r + 0.300 * g), to_srgb(0.300 * g + 0.700 * b))


def verify_static_theme_science():
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    required = schema["properties"]["colors"]["required"]
    allowed = set(schema["properties"]["colors"]["properties"].keys())

    configs = [
        ("slate-dark", DARK_THEME_PATH, "dark", hex_to_rgb("#121418")),
        ("slate-light", LIGHT_THEME_PATH, "light", hex_to_rgb("#FAFAF8")),
    ]
    for name, path, appearance, canvas in configs:
        data = json.loads(path.read_text(encoding="utf-8"))
        assert data["name"] == name, data
        assert data["appearance"] == appearance, data
        colors = data["colors"]
        for req in required:
            assert req in colors, f"{name} missing required token {req}"
        for k in colors:
            assert k in allowed, f"{name} unknown token {k}"

        def lc(tok: str) -> float:
            return abs(apca_lc(hex_to_rgb(colors[tok]), canvas))

        def lc256(tok: str) -> float:
            return abs(apca_lc(quantize_256(hex_to_rgb(colors[tok])), quantize_256(canvas)))

        # Tier 1 >= 75
        for tok in ("text", "userMessageText", "toolTitle"):
            assert lc(tok) >= 75.0, f"{name}.{tok} Tier 1 APCA={lc(tok):.1f} < 75"

        # Tier 2 in [49, 72] (allow slight light-mode perceptual headroom up to 72 while strictly below Tier 1)
        for tok in ("toolOutput", "thinkingText", "accent", "customMessageLabel", "success", "error", "warning"):
            val = lc(tok)
            assert 49.0 <= val <= 72.0, f"{name}.{tok} Tier 2 APCA={val:.1f} out of [49, 72]"
            assert val < lc("text") - 15.0, f"{name}.{tok} must separate cleanly from Tier 1 text"

        # Tier 3 in [30, 51] and strictly below Tier 2 toolOutput
        for tok in ("muted", "dim"):
            val = lc(tok)
            assert 30.0 <= val <= 51.0, f"{name}.{tok} Tier 3 APCA={val:.1f} out of [30, 51]"
            assert val < lc("toolOutput") - 12.0, f"{name}.{tok} must separate cleanly from Tier 2"
        assert lc("muted") > lc("dim") + 5.0, f"{name}: muted must contrast more than dim"

        # Chrome borders < 31
        for tok in ("border", "borderMuted"):
            assert lc(tok) < 31.0, f"{name}.{tok} chrome APCA={lc(tok):.1f} >= 31"

        # 256-color quantization must preserve strict monotonic ordering
        assert lc256("text") > lc256("toolOutput") > lc256("muted") > lc256("dim"), (
            f"{name} 256-color hierarchy inversion: "
            f"text={lc256('text'):.1f}, toolOutput={lc256('toolOutput'):.1f}, "
            f"muted={lc256('muted'):.1f}, dim={lc256('dim'):.1f}"
        )

        # Deuteranopia CVD diff separation >= 100
        d_add = sim_deutan(hex_to_rgb(colors["toolDiffAdded"]))
        d_rem = sim_deutan(hex_to_rgb(colors["toolDiffRemoved"]))
        dist = math.sqrt(sum((a - b) ** 2 for a, b in zip(d_add, d_rem)))
        assert dist >= 100.0, f"{name} deuteranopia diff separation {dist:.1f} < 100"
    print("PASS: static OKLCH / APCA / 256-color / CVD invariants")


def verify_live_pty_invariants(pi_bin: str):
    dark = json.loads(DARK_THEME_PATH.read_text(encoding="utf-8"))["colors"]
    light = json.loads(LIGHT_THEME_PATH.read_text(encoding="utf-8"))["colors"]

    # 1. Fullscreen breakpoints + native background inheritance + chrome height budget + statusline degradation
    with PiPtySession(pi_bin, cols=100, rows=40) as p:
        p.wait("welcome", lambda t: "Resume session" in t.text() and "PTY Model" in t.text())

        # Native terminal background must be inherited (no forced fullscreen bg paint)
        empty_cells = [c for row in p.term.grid for c in row if c[0] == " " and c[2] is not None]
        assert not empty_cells, f"Expected inherited terminal bg (None), found painted bg cells: {empty_cells[:5]}"

        # Run a multi-tool turn (Read, Silent Bash, Bash, Codemode) -> settles with quiet 1-line tools
        p.send(b"PTY exercise \xe7\x95\x8c\xe4\xb8\xad\xe8\xaa\x9e\r")
        p.wait("settled turn", lambda t: "PTY fixture finished" in t.text() and "Worked for" in t.text())

        # Also run a turn with Edit + Bash error (Tier 1 error must stay expanded on bold ┃ rail)
        p.send(b"PTY exercise edit and error\r")
        p.wait("error turn", lambda t: "Heading One" in t.text() and "Command exited with code 2" in t.text() and "Worked for" in t.text())

        # Verify unified left alignment & attention tiers at 100x40
        lines = p.term.lines()
        for row_idx, line in enumerate(lines):
            assert display_width(line) <= 100, f"row {row_idx} width overflow: {line!r}"

        # Completed non-error Edit tool folds to 1 quiet muted row on │ rail
        r_edit, c_edit, edit_cells = p.term.find_span("│ ✓ Edit sample.txt")
        assert c_edit == 2, f"Edit rail expected at col 2, got {c_edit}: {lines[r_edit]!r}"
        assert_cells(edit_cells[2:3], fg=dark["success"], label="edit checkmark")
        assert_cells(edit_cells[4:], fg=dark["muted"], label="folded edit text")

        # Failed Bash stays expanded with bold ┃ error rail and error color
        r_err, c_err, err_cells = p.term.find_span("┃ ✗ Ran Fail fixture command")
        assert c_err == 2, f"Bash error rail expected at col 2, got {c_err}"
        assert_cells(err_cells[0:1], fg=dark["error"], label="error rail ┃")
        assert_cells(err_cells[2:3], fg=dark["error"], label="error glyph ✗")
        assert "oops" in p.term.text(), "Failed Bash stderr must remain visible without expanding"

        # Fixed chrome budget at 40 rows: 0 topbar + 3 editor + 2 statusline = 5 rows max
        editor_top = max(i for i, l in enumerate(lines) if "────" in l and i < len(lines) - 3)
        chrome_rows = len(lines) - editor_top
        assert chrome_rows <= 5, f"Fixed chrome used {chrome_rows} rows at 40h (budget <= 5):\n" + "\n".join(lines[-8:])

        # Sweep all width/height breakpoints cleanly via resize
        for cols, rows in [(120, 40), (80, 40), (60, 24), (38, 24), (38, 14)]:
            p.resize(cols, rows)
            p.wait(
                f"resize {cols}x{rows}",
                lambda t, c=cols, r=rows: t.rows == r and t.cols == c and "PTY Model" in "\n".join(t.lines()[-2:]) and any("────" in l for l in t.lines()),
            )
            time.sleep(0.15)
            p.wait("stable frame", lambda t: any("────" in l for l in t.lines()))
            cur_lines = p.term.lines()
            assert len(cur_lines) == rows
            for idx, l in enumerate(cur_lines):
                assert display_width(l) <= cols, f"{cols}x{rows} row {idx} overflow: {l!r}"
            # Verify statusline at bottom row(s)
            bottom_text = "\n".join(cur_lines[-2:])
            assert "PTY Model" in bottom_text, f"Model missing from statusline at {cols}x{rows}:\n{bottom_text}"
            if rows < 18:
                # At 14 rows, hints row collapses so editor (3) + statusline (1) <= 4 rows
                assert "Ctrl+O tools" not in cur_lines[-1], f"14-row viewport should collapse hints row: {cur_lines[-2:]}"

        # Switch to Light theme and verify Tier 1 / Tier 3 colors live
        p.resize(100, 40)
        time.sleep(0.15)
        p.send(b"/ui-theme light\r")
        p.wait("light theme applied", lambda t: t.find_span("Heading One")[2][0][1] == light["mdHeading"])
        _, _, light_edit = p.term.find_span("│ ✓ Edit sample.txt")
        assert_cells(light_edit[4:], fg=light["muted"], label="light folded edit")

        # Switch to system fallback theme
        p.send(b"/ui-theme auto\r")
        p.wait("system theme applied", lambda t: "Heading One" in t.text())

    # 2. Regular mode smoke invariant
    with PiPtySession(pi_bin, cols=80, rows=24, mode="regular") as reg:
        reg.wait("regular start", lambda t: "Pi " in t.text() and "PTY Model" in t.text())
        for idx, l in enumerate(reg.term.lines()):
            assert display_width(l) <= 80, f"regular row {idx} overflow"

    print("PASS: live PTY layout, native bg, chrome budget, statusline breakpoints, and dark/light invariants")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--static-only", action="store_true")
    args = parser.parse_args()

    verify_static_theme_science()
    if args.static_only:
        return
    pi_bin = os.environ.get("PI_BIN") or shutil.which("pi")
    if not pi_bin:
        raise SystemExit("Pi binary not found in PATH (or set PI_BIN)")
    verify_live_pty_invariants(pi_bin)


if __name__ == "__main__":
    main()
