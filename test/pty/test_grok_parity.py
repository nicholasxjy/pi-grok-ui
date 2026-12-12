#!/usr/bin/env python3
"""Cell-level RGB, SGR, glyph, and column parity verifier against Grok Build 1.0.106."""

import argparse
import base64
import codecs
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time
import unicodedata
from pathlib import Path
from statistics import median

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[1]
EXTENSION = PROJECT / "src" / "index.ts"
PROVIDER = HERE / "provider.mjs"
COLS = 100
ROWS = 50

GROK_REF = {
    "night": {
        "bg_base": "#141414",
        "bg_dark": "#1C1C1C",
        "bg_light": "#242424",
        "bg_highlight": "#363636",
        "welcome_selected_bg": "#363636",
        "welcome_border": "#333333",
        "prompt_border_active": "#505058",
        "prompt_border_muted": "#323237",
        "dim": "#585858",
        "muted": "#6C6C6C",
        "accent_tool": "#787878",
        "gray_bright": "#808080",
        "gray_bright_unfocused": "#5C5C5C",
        "unfocused_chevron": "#414141",
        "unfocused_placeholder": "#4E4E4E",
        "thinking_text": "#929292",
        "thinking_rail": "#585858",
        "thinking_code": "#2F6E7E",
        "thinking_link": "#5B7A9F",
        "thinking_h2": "#5B77B3",
        "thinking_bullet": "#525252",
        "tool_output": "#B2B2B2",
        "accent": "#C8C8C8",
        "text": "#E1E1E1",
        "success": "#9ECE6A",
        "error": "#F7768E",
        "bash_mode": "#E0AF68",
        "path": "#FF9E64",
        "command": "#7AA2F7",
        "builtin": "#0DB9D7",
        "operator": "#89DDFF",
        "md_text": "#C8C8C8",
        "md_h1": "#1ABC9C",
        "md_h2": "#7AA2F7",
        "md_h3": "#9D7CD8",
        "md_hr": "#6C6C6C",
        "md_quote": "#C8C8C8",
        "md_list_bullet": "#6C6C6C",
        "diff_add_bg": "#063806",
        "diff_del_bg": "#420E14",
    },
    "day": {
        "bg_base": "#EEEEEE",
        "bg_dark": "#E4E4E4",
        "bg_light": "#DEDEDE",
        "bg_highlight": "#C6C6C6",
        "welcome_selected_bg": "#DCDCDC",
        "welcome_border": "#CDCDCD",
        "prompt_border_active": "#A5A5AF",
        "prompt_border_muted": "#C8C8CD",
        "dim": "#A5A5A5",
        "muted": "#767676",
        "accent_tool": "#626262",
        "gray_bright": "#888888",
        "gray_bright_unfocused": "#AAAAAA",
        "unfocused_chevron": "#BEBEBE",
        "unfocused_placeholder": "#9F9F9F",
        "thinking_text": "#777777",
        "thinking_rail": "#585858",
        "thinking_code": "#52A6B9",
        "thinking_link": "#688DDA",
        "thinking_h2": "#688DDA",
        "thinking_bullet": "#9A9A9A",
        "tool_output": "#444444",
        "accent": "#444444",
        "text": "#262626",
        "success": "#378E23",
        "error": "#CD3048",
        "bash_mode": "#A27612",
        "path": "#C3691E",
        "command": "#2F64D2",
        "builtin": "#0F87A2",
        "operator": "#5580A8",
        "md_text": "#444444",
        "md_h1": "#0A8E70",
        "md_h2": "#2F64D2",
        "md_h3": "#6C3EB2",
        "md_hr": "#767676",
        "md_quote": "#444444",
        "md_list_bullet": "#767676",
        "diff_add_bg": "#DAF2DC",
        "diff_del_bg": "#F5DADE",
    },
}


class MiniTerm:
    def __init__(self, cols=COLS, rows=ROWS):
        self.cols = cols
        self.rows = rows
        self.grid: list[list[tuple[str, str | None, str | None, frozenset[str]]]] = [
            [(" ", None, None, frozenset()) for _ in range(cols)] for _ in range(rows)
        ]
        self.r = 0
        self.c = 0
        self.fg = None
        self.bg = None
        self.attrs = set()
        self.utf8 = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self.pending = ""

    def clear_all(self):
        self.grid = [[(" ", None, self.bg, frozenset()) for _ in range(self.cols)] for _ in range(self.rows)]

    def feed(self, data: bytes):
        s = self.pending + self.utf8.decode(data)
        self.pending = ""
        i = 0
        n = len(s)
        while i < n:
            ch = s[i]
            if ch == "\x1b":
                if i + 1 >= n:
                    self.pending = s[i:]
                    break
                nxt = s[i + 1]
                if nxt == "[":
                    j = i + 2
                    while j < n and not (0x40 <= ord(s[j]) <= 0x7E):
                        j += 1
                    if j >= n:
                        self.pending = s[i:]
                        break
                    self.handle_csi(s[i + 2 : j], s[j])
                    i = j + 1
                    continue
                elif nxt in ("]", "_", "P"):
                    j = i + 2
                    found = False
                    while j < n:
                        if s[j] == "\x07":
                            j += 1
                            found = True
                            break
                        if s[j] == "\x1b" and j + 1 < n and s[j + 1] == "\\":
                            j += 2
                            found = True
                            break
                        j += 1
                    if not found:
                        self.pending = s[i:]
                        break
                    i = j
                    continue
                elif nxt in ("(", ")", "*", "+"):
                    if i + 2 >= n:
                        self.pending = s[i:]
                        break
                    i += 3
                    continue
                else:
                    i += 2
                    continue
            elif ch == "\r":
                self.c = 0
            elif ch == "\n":
                self.r = min(self.rows - 1, self.r + 1)
            elif ch == "\b":
                self.c = max(0, self.c - 1)
            elif ch >= " ":
                w = 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
                if 0 <= self.r < self.rows and 0 <= self.c < self.cols:
                    self.grid[self.r][self.c] = (ch, self.fg, self.bg, frozenset(self.attrs))
                    if w == 2 and self.c + 1 < self.cols:
                        self.grid[self.r][self.c + 1] = ("", self.fg, self.bg, frozenset(self.attrs))
                self.c += w
            i += 1

    def handle_csi(self, params, cmd):
        if params.startswith(("?", ">", "<", "=")):
            return
        parts = [int(p) if p.isdigit() else 0 for p in params.split(";")] if params else [0]
        if cmd in ("H", "f"):
            self.r = max(0, min(self.rows - 1, (parts[0] or 1) - 1))
            self.c = max(0, min(self.cols - 1, ((parts[1] if len(parts) > 1 else 1) or 1) - 1))
        elif cmd == "A":
            self.r = max(0, self.r - (parts[0] or 1))
        elif cmd == "B":
            self.r = min(self.rows - 1, self.r + (parts[0] or 1))
        elif cmd == "C":
            self.c = min(self.cols - 1, self.c + (parts[0] or 1))
        elif cmd == "D":
            self.c = max(0, self.c - (parts[0] or 1))
        elif cmd == "G":
            self.c = max(0, min(self.cols - 1, (parts[0] or 1) - 1))
        elif cmd == "d":
            self.r = max(0, min(self.rows - 1, (parts[0] or 1) - 1))
        elif cmd == "J":
            if parts[0] in (2, 3):
                self.clear_all()
            elif parts[0] == 0:
                for col in range(self.c, self.cols):
                    self.grid[self.r][col] = (" ", None, self.bg, frozenset())
                for row in range(self.r + 1, self.rows):
                    self.grid[row] = [(" ", None, self.bg, frozenset()) for _ in range(self.cols)]
        elif cmd == "K":
            if parts[0] == 0:
                for col in range(self.c, self.cols):
                    self.grid[self.r][col] = (" ", None, self.bg, frozenset())
            elif parts[0] == 2:
                self.grid[self.r] = [(" ", None, self.bg, frozenset()) for _ in range(self.cols)]
        elif cmd == "m":
            nums = parts if params else [0]
            k = 0
            while k < len(nums):
                c = nums[k]
                if c == 0:
                    self.fg = self.bg = None
                    self.attrs.clear()
                elif c == 1:
                    self.attrs.add("bold")
                elif c == 2:
                    self.attrs.add("dim")
                elif c == 3:
                    self.attrs.add("italic")
                elif c == 4:
                    self.attrs.add("underline")
                elif c == 7:
                    self.attrs.add("reverse")
                elif c == 22:
                    self.attrs.discard("bold")
                    self.attrs.discard("dim")
                elif c == 23:
                    self.attrs.discard("italic")
                elif c == 24:
                    self.attrs.discard("underline")
                elif c == 27:
                    self.attrs.discard("reverse")
                elif c == 39:
                    self.fg = None
                elif c == 49:
                    self.bg = None
                elif c == 38 and k + 4 < len(nums) and nums[k + 1] == 2:
                    self.fg = f"#{nums[k + 2]:02X}{nums[k + 3]:02X}{nums[k + 4]:02X}"
                    k += 4
                elif c == 48 and k + 4 < len(nums) and nums[k + 1] == 2:
                    self.bg = f"#{nums[k + 2]:02X}{nums[k + 3]:02X}{nums[k + 4]:02X}"
                    k += 4
                elif c == 38 and k + 2 < len(nums) and nums[k + 1] == 5:
                    self.fg = f"idx:{nums[k + 2]}"
                    k += 2
                elif c == 48 and k + 2 < len(nums) and nums[k + 1] == 5:
                    self.bg = f"idx:{nums[k + 2]}"
                    k += 2
                elif 30 <= c <= 37 or 90 <= c <= 97:
                    self.fg = f"ansi:{c}"
                elif 40 <= c <= 47 or 100 <= c <= 107:
                    self.bg = f"ansi:{c}"
                k += 1

    def line_text(self, r: int) -> str:
        return "".join(cell[0] for cell in self.grid[r])

    def lines(self) -> list[str]:
        return [self.line_text(r) for r in range(self.rows)]

    def text(self) -> str:
        return "\n".join(self.lines())

    def find_row(self, needle: str) -> int:
        for r in range(self.rows):
            if needle in self.line_text(r):
                return r
        raise AssertionError(f"Missing {needle!r} on screen:\n{self.text()}")

    def find_span(self, needle: str, row: int | None = None):
        rows = [row] if row is not None else range(self.rows)
        for r in rows:
            line = self.line_text(r)
            col = line.find(needle)
            if col >= 0:
                return r, col, self.grid[r][col : col + len(needle)]
        raise AssertionError(f"Missing span {needle!r} on screen:\n{self.text()}")


class PiPtySession:
    def __init__(
        self,
        pi_bin: str,
        *,
        reasoning: bool = False,
        argv: tuple[str, ...] = (),
        prompt_template: str | None = None,
        tools: str = "read,bash,codemode",
        editor_padding_x: int = 0,
        light_terminal: bool = False,
        mode: str = "fullscreen",
    ):
        self.tmp = tempfile.TemporaryDirectory(prefix="grok-parity-", dir=Path("/tmp").resolve())
        self.root = Path(self.tmp.name)
        ws = self.root / "workspace"
        agent = self.root / "agent"
        sessions = self.root / "sessions"
        for d in (ws, agent, sessions):
            d.mkdir()
        (ws / "sample.txt").write_text("alpha\nbeta\n", encoding="utf-8")
        (ws / "nested.txt").write_text("nested-ok\n", encoding="utf-8")
        (agent / "settings.json").write_text(json.dumps({"quietStartup": True, "editorPaddingX": editor_padding_x}), encoding="utf-8")
        if prompt_template is not None:
            prompts = agent / "prompts"
            prompts.mkdir()
            (prompts / "pty-template.md").write_text(prompt_template, encoding="utf-8")

        self.master, slave = pty.openpty()
        wsz = struct.pack("HHHH", ROWS, COLS, 0, 0)
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, wsz)
        fcntl.ioctl(slave, termios.TIOCSWINSZ, wsz)
        env = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.root),
            "LC_ALL": "en_US.UTF-8",
            "SHELL": "/bin/sh",
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
            "COLUMNS": str(COLS),
            "LINES": str(ROWS),
        }
        if light_terminal:
            env["COLORFGBG"] = "0;15"
        self.proc = subprocess.Popen(
            [
                pi_bin,
                "-ne",
                "-e", str(EXTENSION),
                "-e", str(PROVIDER),
                "-e", "builtin:codemode",
                "--tools", tools,
                "--model", "pty-fixture/pty-reasoning" if reasoning else "pty-fixture/pty-model",
                "--thinking", "low" if reasoning else "off",
                "--agent-dir", str(agent),
                "--session-dir", str(sessions),
                "--offline", "--no-approve", "--no-mcp", "--no-skills",
                *(["--no-prompt-templates"] if prompt_template is None else []),
                "--no-context-files", "--tui-mode", mode,
                *argv,
            ],
            stdin=slave, stdout=slave, stderr=slave, cwd=str(ws), env=env,
            close_fds=True, start_new_session=True,
        )
        os.close(slave)
        self.term = MiniTerm(COLS, ROWS)
        self.ws = ws

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        try:
            self.proc.terminate()
            self.proc.wait(timeout=2)
        except Exception:
            self.proc.kill()
        try:
            os.close(self.master)
        except OSError:
            pass
        self.tmp.cleanup()

    def send(self, data: bytes):
        os.write(self.master, data)

    def wait(self, desc: str, predicate, *, timeout: float = 10.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            r, _, _ = select.select([self.master], [], [], 0.05)
            if r:
                while time.monotonic() < deadline:
                    try:
                        chunk = os.read(self.master, 65536)
                        if not chunk:
                            break
                        self.term.feed(chunk)
                        r2, _, _ = select.select([self.master], [], [], 0.01)
                        if not r2:
                            break
                    except OSError:
                        break
            if predicate(self.term):
                return self.term
        raise AssertionError(f"Timed out waiting for {desc}:\n{self.term.text()}")


def assert_cells(cells, *, fg=None, bg=None, bold=None, dim=None, italic=None, underline=None, label=""):
    for idx, (ch, c_fg, c_bg, attrs) in enumerate(cells):
        if fg is not None:
            assert c_fg == fg, f"{label}[{idx}] {ch!r} fg={c_fg} != {fg}"
        if bg is not None:
            assert c_bg == bg, f"{label}[{idx}] {ch!r} bg={c_bg} != {bg}"
        if bold is not None:
            assert ("bold" in attrs) == bold, f"{label}[{idx}] {ch!r} attrs={attrs} bold!={bold}"
        if dim is not None:
            assert ("dim" in attrs) == dim, f"{label}[{idx}] {ch!r} attrs={attrs} dim!={dim}"
        if italic is not None:
            assert ("italic" in attrs) == italic, f"{label}[{idx}] {ch!r} attrs={attrs} italic!={italic}"
        if underline is not None:
            assert ("underline" in attrs) == underline, f"{label}[{idx}] {ch!r} attrs={attrs} underline!={underline}"


def assert_topbar(term: MiniTerm, theme_name: str, *, welcome=False, check_usage=False):
    ref = GROK_REF[theme_name]
    assert term.line_text(0).strip() == "", term.text()
    assert_cells(term.grid[0], bg=ref["bg_base"], label="topbar blank row 0")
    _, column, path_cells = term.find_span("/workspace", row=1)
    assert column >= 2
    row1_text = term.line_text(1).strip()
    assert "/workspace" in row1_text, term.text()
    assert sum("/workspace" in row for row in term.lines()) == 1, term.text()
    assert_cells(term.grid[1], bg=ref["bg_base"], label="topbar background")
    assert_cells(path_cells, fg=ref["dim" if welcome else "accent"], label="topbar path")
    if check_usage and not welcome:
        usage_match = re.search(r"(?:[\d.]+k?|\d+|—) / [\d.]+k?", term.line_text(1))
        assert usage_match, f"Missing usage in topbar:\n{term.line_text(1)}"
        _, _, usage_cells = term.find_span(usage_match.group(0), row=1)
        assert_cells(usage_cells, fg=ref["text"], bg=ref["bg_base"], label="topbar usage")


def assert_welcome_and_slash(term: MiniTerm, theme_name: str):
    ref = GROK_REF[theme_name]
    bg = ref["bg_base"]

    assert_topbar(term, theme_name, welcome=True)
    # Welcome card border & side-by-side 11-row structure
    r_top = term.find_row("╭───")
    r_bot = term.find_row("╰───")
    # First ╭─── is welcome card (near row 7..13), bottom composer is lower
    assert_cells(term.grid[r_top][3:4], fg=ref["welcome_border"], bg=bg, label="welcome border")
    r_resume, c_resume, resume_cells = term.find_span("Resume session")
    if "• " in "\n".join(term.lines()[r_top : r_resume]):
        assert any("Changelog" in line for line in term.lines()[r_top:r_resume]), term.text()
        _, _, ch_cells = term.find_span("Changelog")
        assert_cells(ch_cells, fg=ref["accent_tool"], bg=bg, dim=True, label="welcome changelog header")
        assert any("⣿" in line for line in term.lines()[r_top:r_resume]), term.text()
    else:
        assert "⣿" in term.line_text(r_resume), term.line_text(r_resume)
    assert_cells(resume_cells, fg=ref["text"], bg=bg, bold=True, label="welcome menu label")
    _, _, hint_cells = term.find_span("/resume", row=r_resume)
    assert_cells(hint_cells, fg=ref["accent"], bg=bg, bold=True, label="welcome menu hint")
    # Focused composer border & model label
    r_comp_top = max(r for r, line in enumerate(term.lines()) if "╭───" in line)
    r_comp_bot = max(r for r, line in enumerate(term.lines()) if "╰───" in line)
    assert_cells(term.grid[r_comp_top][2:3], fg=ref["prompt_border_active"], bg=bg, label="composer border")
    _, _, model_cells = term.find_span("PTY Model · pty-fixture", row=r_comp_bot)
    assert_cells(model_cells, fg=ref["gray_bright"], bg=bg, label="composer model label")
    # Welcome footer Pi version
    r_foot, _, foot_pi = term.find_span("Pi  ")
    assert_cells(foot_pi[:2], fg=ref["text"], bg=bg, bold=True, label="welcome footer Pi")


def verify_tools_and_slash(pi_bin: str):
    with PiPtySession(pi_bin) as s:
        s.wait("night welcome", lambda t: "Resume session" in t.text() and "PTY Model" in t.text())
        assert_welcome_and_slash(s.term, "night")

        # Test welcome menu navigation -> unfocused composer + placeholder, then Esc restores focus
        s.send(b"\x1b[B")
        s.wait("welcome menu selected", lambda t: "Type a message…" in t.text())
        r_comp_top = max(r for r, l in enumerate(s.term.lines()) if "╭───" in l)
        r_comp_bot = max(r for r, l in enumerate(s.term.lines()) if "╰───" in l)
        assert_cells(s.term.grid[r_comp_top][2:3], fg=GROK_REF["night"]["prompt_border_muted"], bg=GROK_REF["night"]["bg_base"], label="unfocused border")
        _, _, u_chev = s.term.find_span("❯", row=r_comp_top + 1)
        assert_cells(u_chev, fg=GROK_REF["night"]["unfocused_chevron"], bg=GROK_REF["night"]["bg_base"], label="unfocused chevron")
        _, _, ph_cells = s.term.find_span("Type a message…", row=r_comp_top + 1)
        assert_cells(ph_cells, fg=GROK_REF["night"]["unfocused_placeholder"], bg=GROK_REF["night"]["bg_base"], label="unfocused placeholder")
        _, _, um_cells = s.term.find_span("PTY Model · pty-fixture", row=r_comp_bot)
        assert_cells(um_cells, fg=GROK_REF["night"]["gray_bright_unfocused"], bg=GROK_REF["night"]["bg_base"], label="unfocused model")
        r_wsel, _, wsel_cells = s.term.find_span("Resume session")
        assert_cells(wsel_cells, fg=GROK_REF["night"]["text"], bg=GROK_REF["night"]["welcome_selected_bg"], bold=True, label="night welcome selected")
        s.send(b"\x1b")
        s.wait("welcome selection cleared", lambda t: "Type a message…" not in t.text())
        assert_cells(s.term.grid[r_comp_top][2:3], fg=GROK_REF["night"]["prompt_border_active"], bg=GROK_REF["night"]["bg_base"], label="refocused border")

        # Open slash menu + test filter highlight & muted ghost suffix
        s.send(b"/")
        s.wait("slash menu", lambda t: "/tree" in t.text() and "─6" not in t.text() and "╭───" in t.text())
        r_comp_top = max(r for r, l in enumerate(s.term.lines()) if "╭───" in l)
        r_slash = r_comp_top + 1
        _, _, chev_cells = s.term.find_span("❯", row=r_slash)
        _, _, cmd_slash_cells = s.term.find_span("/", row=r_slash)
        assert_cells(chev_cells, fg=GROK_REF["night"]["accent"], bg=GROK_REF["night"]["bg_base"], label="composer chevron")
        assert_cells(cmd_slash_cells, fg=GROK_REF["night"]["command"], bg=GROK_REF["night"]["bg_base"], label="slash command blue")
        r_tree, c_tree, tree_cells = s.term.find_span("/tree")
        assert_cells(tree_cells, fg=GROK_REF["night"]["text"], bg=GROK_REF["night"]["bg_light"], label="slash unselected row")
        r_sel = next(r for r, l in enumerate(s.term.lines()) if "❯ /" in l and r < r_slash)
        _, _, sel_cells = s.term.find_span("❯ /", row=r_sel)
        assert_cells(sel_cells, fg=GROK_REF["night"]["text"], bg=GROK_REF["night"]["bg_highlight"], bold=True, label="slash selected row")
        # Non-empty draft shows Enter:send in footer
        r_foot, _, foot_key = s.term.find_span("Enter:send")
        assert_cells(foot_key[:5], fg=GROK_REF["night"]["accent"], bg=GROK_REF["night"]["bg_base"], bold=True, label="draft footer key")
        assert_cells(foot_key[5:], fg=GROK_REF["night"]["muted"], bg=GROK_REF["night"]["bg_base"], label="draft footer action")
        # Filter with "tr" -> matched "tr" blue in popup + muted ghost suffix "ee", explicit text fg on /
        s.send(b"tr")
        s.wait("filtered tree", lambda t: "❯ /tr" in t.text() and "ee" in t.line_text(r_slash))
        r_sel_tr = next(r for r, l in enumerate(s.term.lines()) if "❯ /tr" in l and r < r_slash)
        _, _, tr_cells = s.term.find_span("tr", row=r_sel_tr)
        assert_cells(tr_cells, fg=GROK_REF["night"]["command"], bg=GROK_REF["night"]["bg_highlight"], bold=True, label="popup match blue")
        # Without scrollbar, selection bg reaches col COLS - 2 (no trailing 1-col bg_light gap)
        assert_cells(s.term.grid[r_sel_tr][COLS - 3 : COLS - 2], bg=GROK_REF["night"]["bg_highlight"], label="popup selection right edge")
        _, _, ghost_cells = s.term.find_span("ee", row=r_slash)
        assert_cells(ghost_cells, fg=GROK_REF["night"]["muted"], bg=GROK_REF["night"]["bg_base"], label="muted ghost suffix")
        s.send(b"\x1b")  # Escape closes slash menu
        s.wait("slash closed", lambda t: "/tree" not in t.text())
        s.send(b"\x15")  # Ctrl+U clears /tr
        s.wait("empty prompt", lambda t: "/tr" not in t.text())

        # @ file completion popup parity (2/2 -> 1/2 count, right edge, text fg on composer)
        s.send(b"@")
        s.wait("@ file menu", lambda t: "nested.txt" in t.text() and "sample.txt" in t.text() and "2/2" in t.text())
        _, _, at_cells = s.term.find_span("@", row=r_slash)
        assert_cells(at_cells, fg=GROK_REF["night"]["text"], bg=GROK_REF["night"]["bg_base"], label="composer @ text fg")
        r_file, _, file_cells = s.term.find_span("sample.txt")
        assert_cells(file_cells, fg=GROK_REF["night"]["text"], bg=GROK_REF["night"]["bg_light"], label="@ file unselected")
        s.send(b"sa")
        s.wait("@ file filtered", lambda t: "1/2" in t.text() and "❯ sample.txt" in t.text())
        s.send(b"\x1b")
        s.wait("@ menu closed", lambda t: "sample.txt" not in t.text())
        time.sleep(0.15)
        s.send(b"\x15")
        s.wait("@ text cleared", lambda t: "@" not in t.line_text(r_slash))

        # ! bash mode parity: bare ! hides Enter:send, !ls -la shows Enter:send & text fg
        s.send(b"!")
        s.wait("! bash mode", lambda t: "Run shell command" in t.text())
        assert "Enter:send" not in s.term.text(), s.term.text()
        r_comp_top = max(r for r, l in enumerate(s.term.lines()) if "╭" in l)
        r_comp_bot = max(r for r, l in enumerate(s.term.lines()) if "╰" in l)
        assert_cells(s.term.grid[r_comp_top][2:3], fg=GROK_REF["night"]["prompt_border_active"], bg=GROK_REF["night"]["bg_base"], label="! border active")
        _, col_bang, bang_cells = s.term.find_span("!", row=r_comp_top + 1)
        assert col_bang == 4, f"! col={col_bang}"
        assert_cells(bang_cells, fg=GROK_REF["night"]["bash_mode"], bg=GROK_REF["night"]["bg_base"], label="! amber")
        _, _, run_cells = s.term.find_span("Run shell command", row=r_comp_bot)
        assert_cells(run_cells, fg=GROK_REF["night"]["gray_bright"], bg=GROK_REF["night"]["bg_base"], label="Run shell command label")
        s.send(b"ls -la")
        s.wait("! command footer", lambda t: "ls -la" in t.text() and "Enter:send" in t.text())
        _, _, bang_cmd_cells = s.term.find_span("ls -la", row=r_comp_top + 1)
        assert_cells(bang_cmd_cells, fg=GROK_REF["night"]["text"], bg=GROK_REF["night"]["bg_base"], label="! command text fg")
        s.send(b"\x15")
        s.wait("! cleared", lambda t: "Run shell command" not in t.text())

        # Run full tool prompt
        s.send("PTY exercise 界中語".encode("utf-8"))
        s.wait("prompt typed", lambda t: "PTY exercise 界中語" in t.text())
        s.send(b"\r")
        s.wait("completed tools", lambda t: "PTY fixture finished" in t.text() and "Code Mode · Read the nested fixture · 1 call" in t.text())

        def check_folded_transcript(theme_name: str):
            ref = GROK_REF[theme_name]
            bg = ref["bg_base"]
            assert_topbar(s.term, theme_name, check_usage=True)
            # User message band (2-col bg_base margin + bg_light band + accent chevron)
            r_user, c_user, u_chev = s.term.find_span("❯ PTY exercise")
            assert c_user == 5, f"user chevron col={c_user}"
            assert_cells(s.term.grid[r_user][:2], bg=bg, label=f"{theme_name} user outer margin")
            assert_cells(s.term.grid[r_user][2:5], bg=ref["bg_light"], label=f"{theme_name} user inner pad")
            assert_cells(u_chev[:1], fg=ref["accent"], bg=ref["bg_light"], label=f"{theme_name} user chevron")
            assert_cells(u_chev[2:], fg=ref["text"], bg=ref["bg_light"], label=f"{theme_name} user text")
            # Folded Read, Bash, and Codemode: col 5, muted, no rail, no output
            for label, needle in (
                ("read", "◆ Read sample.txt"),
                ("bash", "◆ Ran Print the fixture output"),
                ("codemode", "◆ Code Mode · Read the nested fixture · 1 call"),
            ):
                _, col, cells = s.term.find_span(needle)
                assert col == 5, f"{label} col={col}"
                assert_cells(cells, fg=ref["muted"], bg=bg, label=f"{theme_name} collapsed {label}")
            assert "pty-bash-output" not in s.term.text() and "$ printf" not in s.term.text(), s.term.text()
            # Footer shortcuts (empty composer hides Enter:send)
            assert "Enter:send" not in s.term.text(), s.term.text()
            r_foot, _, foot_key = s.term.find_span("Ctrl+O:tools")
            assert_cells(foot_key[:6], fg=ref["accent"], bg=bg, bold=True, label=f"{theme_name} footer key")
            assert_cells(foot_key[6:], fg=ref["muted"], bg=bg, label=f"{theme_name} footer action")

        def check_expanded_transcript(theme_name: str):
            ref = GROK_REF[theme_name]
            bg = ref["bg_base"]
            if "◆ Read sample.txt" not in s.term.text():
                s.send(b"\x1b[<0;11;5M\x1b[<0;11;5m")
                s.wait("expanded read header visible", lambda t: "◆ Read sample.txt" in t.text())
            _, c_read_exp, read_exp = s.term.find_span("◆ Read sample.txt")
            assert c_read_exp == 5
            assert_cells(read_exp[:1], fg=ref["accent_tool"], bg=bg, label=f"{theme_name} exp read diamond")
            assert_cells(read_exp[2:6], fg=ref["text"], bg=bg, bold=True, label=f"{theme_name} exp read verb")
            assert_cells(read_exp[7:], fg=ref["path"], bg=bg, label=f"{theme_name} exp read path")
            _, _, num_cells = s.term.find_span("1  alpha")
            assert_cells(num_cells[:3], fg=ref["dim"], bg=ref["bg_dark"], label=f"{theme_name} read lineno")
            assert_cells(num_cells[3:], fg=ref["tool_output"], bg=ref["bg_dark"], label=f"{theme_name} read text")
            # Bash rail + builtin + quote + output panel
            _, c_bash, bash_rail = s.term.find_span("┃  ◆ Ran Print the fixture output")
            assert c_bash == 2, f"bash rail col={c_bash}"
            assert_cells(bash_rail[:1], fg=ref["success"], bg=bg, label=f"{theme_name} bash rail")
            assert_cells(bash_rail[3:4], fg=ref["success"], bg=bg, label=f"{theme_name} bash diamond")
            assert_cells(bash_rail[5:8], fg=ref["text"], bg=bg, bold=True, label=f"{theme_name} bash Ran bold")
            r_cmd_hdr, _, dollar_cells = s.term.find_span("$ # Summary: Print the fixture output")
            assert_cells(dollar_cells[:1], fg=ref["dim"], bg=bg, label=f"{theme_name} bash $")
            r_cmd, _, cmd_cells = s.term.find_span("printf '%s%s", row=r_cmd_hdr + 1)
            assert_cells(cmd_cells[:6], fg=ref["builtin"], bg=bg, label=f"{theme_name} bash printf builtin")
            _, _, q_cells = s.term.find_span("'pty-bash-'", row=r_cmd)
            assert_cells(q_cells[:1], fg=ref["operator"], bg=bg, label=f"{theme_name} bash quote delimiter")
            assert_cells(q_cells[1:-1], fg=ref["success"], bg=bg, label=f"{theme_name} bash string")
            r_out, _, out_cells = s.term.find_span("pty-bash-output")
            assert_cells(out_cells, fg=ref["text"], bg=ref["bg_dark"], label=f"{theme_name} bash output")
            assert s.term.grid[r_out][COLS - 5][2] == ref["bg_dark"] and s.term.grid[r_out][COLS - 4][2] == bg, f"{theme_name} bash panel right margin"

        check_folded_transcript("night")

        # Expand tools with Ctrl+O -> verify expanded Read and Bash parity
        s.send(b"\x0f")
        s.wait("expanded read and bash", lambda t: "1  alpha" in t.text() and "pty-bash-output" in t.text())
        check_expanded_transcript("night")

        # Collapse back with Ctrl+O, switch to grokday via alias, check day parity!
        s.send(b"\x0f")
        s.wait("collapsed read", lambda t: "1  alpha" not in t.text() and "pty-bash-output" not in t.text())
        s.send(b"/grok-theme grokday")
        s.wait("day command typed", lambda t: "/grok-theme grokday" in t.text())
        s.send(b"\r")
        s.wait("day theme applied", lambda t: t.grid[0][0][2] == GROK_REF["day"]["bg_base"])
        check_folded_transcript("day")
        s.send(b"\x0f")
        s.wait("day expanded tools", lambda t: "1  alpha" in t.text() and "pty-bash-output" in t.text())
        check_expanded_transcript("day")
        s.send(b"\x0f")
        s.wait("day collapsed tools", lambda t: "1  alpha" not in t.text() and "pty-bash-output" not in t.text())

        # Verify /new shows day welcome with exact GrokDay colors and #DCDCDC selection / #9F9F9F placeholder
        s.send(b"/new")
        s.wait("new typed", lambda t: "❯" in t.text() and "/new" in t.text())
        s.send(b"\r")
        s.wait("day welcome", lambda t: "Resume session" in t.text() and t.grid[0][0][2] == GROK_REF["day"]["bg_base"])
        assert_welcome_and_slash(s.term, "day")
        s.send(b"\x1b[B")
        s.wait("day welcome selected", lambda t: "Type a message…" in t.text())
        r_day_sel, _, day_sel_cells = s.term.find_span("Resume session")
        assert_cells(day_sel_cells, fg=GROK_REF["day"]["text"], bg=GROK_REF["day"]["welcome_selected_bg"], bold=True, label="day welcome selected")
        _, _, day_ph_cells = s.term.find_span("Type a message…")
        assert_cells(day_ph_cells, fg=GROK_REF["day"]["unfocused_placeholder"], bg=GROK_REF["day"]["bg_base"], label="day unfocused placeholder")
        r_day_bot = max(r for r, l in enumerate(s.term.lines()) if "╰───" in l)
        _, _, day_um_cells = s.term.find_span("PTY Model · pty-fixture", row=r_day_bot)
        assert_cells(day_um_cells, fg=GROK_REF["day"]["gray_bright_unfocused"], bg=GROK_REF["day"]["bg_base"], label="day unfocused model")


def verify_reasoning(pi_bin: str):
    with PiPtySession(pi_bin, reasoning=True) as s:
        s.wait("reasoning welcome", lambda t: "Resume session" in t.text())
        r_bot = max(r for r, l in enumerate(s.term.lines()) if "╰───" in l)
        _, _, reason_label = s.term.find_span("PTY Reasoning · pty-fixture (low)", row=r_bot)
        assert_cells(reason_label, fg=GROK_REF["night"]["gray_bright"], bg=GROK_REF["night"]["bg_base"], label="reasoning model label")
        s.send(b"PTY exercise reasoning\r")
        s.wait("thinking started", lambda t: "◆ Thinking…" in t.text())
        (s.ws / "start-preview").touch()
        s.wait("first thinking delta", lambda t: "reasoning-begin" in t.text())
        (s.ws / "continue-preview").touch()
        s.wait("middle thinking delta", lambda t: "reasoning-mid" in t.text())
        (s.ws / "finish-preview").touch()
        s.wait("live thinking preview", lambda t: "reasoning-tail" in t.text())
        ellipsis_row, ellipsis_rail_col, ellipsis_span = s.term.find_span("┃  …")
        assert ellipsis_row > s.term.find_row("◆ Thinking…") and ellipsis_rail_col == 2, s.term.text()
        assert_cells(ellipsis_span[-1:], fg=GROK_REF["night"]["muted"], bg=GROK_REF["night"]["bg_base"], label="live preview ellipsis")
        (s.ws / "finish-thinking").touch()
        s.wait("collapsed thought before the answer", lambda t: "◆ Thought for" in t.text())
        (s.ws / "start-answer").touch()
        s.wait("first answer delta", lambda t: "reasoning-answer-start" in t.text())
        (s.ws / "finish-answer").touch()
        s.wait("settled reasoning", lambda t: "Worked for" in t.text() and "PTY fixture finished" not in t.text() and "reasoning-answer-finished" in t.text())

        # Collapsed Thought at col 5 in muted
        collapsed_row, c_th, th_cells = s.term.find_span("◆ Thought for")
        assert c_th == 5, f"collapsed thought col={c_th}"
        assert_cells(th_cells[:1], fg=GROK_REF["night"]["muted"], bg=GROK_REF["night"]["bg_base"], label="collapsed thought diamond")
        assert_cells(th_cells[2:], fg=GROK_REF["night"]["muted"], bg=GROK_REF["night"]["bg_base"], label="collapsed thought label")

        # Expand with Ctrl+E -> settled┃ dim, ◆ accent_tool, bold Thought muted, body thinking_text
        s.send(b"\x05")
        s.wait("expanded thought", lambda t: "reasoning-second" in t.text())
        _, c_rail, exp_th = s.term.find_span("┃  ◆ Thought for")
        assert c_rail == 2
        assert_cells(exp_th[:1], fg=GROK_REF["night"]["thinking_rail"], bg=GROK_REF["night"]["bg_base"], label="expanded thought rail")
        assert_cells(exp_th[3:4], fg=GROK_REF["night"]["accent_tool"], bg=GROK_REF["night"]["bg_base"], label="expanded thought diamond")
        assert_cells(exp_th[5:12], fg=GROK_REF["night"]["muted"], bg=GROK_REF["night"]["bg_base"], bold=True, label="expanded thought label")
        _, _, body_cells = s.term.find_span("reasoning-second")
        assert_cells(body_cells, fg=GROK_REF["night"]["thinking_text"], bg=GROK_REF["night"]["bg_base"], label="expanded thought body")

        # Worked for at col 5 in muted
        _, c_wk, wk_cells = s.term.find_span("Worked for")
        assert c_wk == 5
        assert_cells(wk_cells, fg=GROK_REF["night"]["muted"], bg=GROK_REF["night"]["bg_base"], label="worked for")

        s.send(b"\x05")
        s.wait("second thought collapsed", lambda t: "reasoning-second" not in t.text())
        s.send(f"\x1b[<0;{c_th + 1};{collapsed_row + 1}M\x1b[<0;{c_th + 1};{collapsed_row + 1}m".encode())
        s.wait("first thought expands with Markdown", lambda t: "plain-after." in t.text() and "Thought heading" in t.text())

        selected_row, _, title = s.term.find_span("Thought for", row=collapsed_row)
        assert_cells(title[:7], fg=GROK_REF["night"]["text"], bold=True, label="selected thought title")
        assert_cells(title[8:], fg=GROK_REF["night"]["muted"], bold=False, label="selected thought duration")
        assert s.term.line_text(selected_row - 1).strip() == "┌" + " " * (COLS - 4) + "┐"
        assert_cells(s.term.grid[selected_row][1:2], fg="#3C3C41", label="selected thought border")

        def check_thought_markdown(theme_name):
            ref = GROK_REF[theme_name]
            spans = (
                ("Thought prose", "thinking_text", False, False, False),
                ("strong-word", "thinking_text", True, False, False),
                ("emphasis-word", "thinking_text", False, True, False),
                ("inline-code", "thinking_code", True, False, False),
                ("link-word", "thinking_link", False, False, True),
                ("plain-after.", "thinking_text", False, False, False),
                ("Thought heading", "thinking_h2", True, False, False),
                ("•", "thinking_bullet", False, False, False),
                ("Thought item", "thinking_text", False, False, False),
            )
            list_row = s.term.find_row("• Thought item")
            for marker, color, bold, italic, underline in spans:
                _, _, cells = s.term.find_span(marker, row=list_row if marker == "•" else None)
                assert_cells(cells, fg=ref[color], bg=ref["bg_base"], bold=bold, italic=italic,
                             underline=underline, label=f"{theme_name} {marker}")
            prose_row, prose_col, _ = s.term.find_span("Thought prose")
            _, rail_col, rail = s.term.find_span("┃", row=prose_row)
            assert (rail_col, prose_col) == (2, 5)
            assert_cells(rail, fg=ref["thinking_rail"], bg=ref["bg_base"], label=f"{theme_name} thought rail")
            line = "w" * (COLS - 5 - 4)
            wrap_row, wrap_col, _ = s.term.find_span(line)
            if theme_name == "night":
                assert s.term.line_text(wrap_row)[-4:] == "  │ "
                assert s.term.line_text(wrap_row + 1)[2:-2].rstrip() == "┃  x"
            else:
                assert s.term.line_text(wrap_row)[-4:] == " " * 4
                assert s.term.line_text(wrap_row + 1).rstrip() == "  ┃  x"
            assert wrap_col == 5

        check_thought_markdown("night")
        s.send(b"/grok-theme grokday\r")
        s.wait("day theme with thought expanded", lambda t: (
            t.grid[0][0][2] == GROK_REF["day"]["bg_base"] and "Thought prose" in t.text()
        ))
        check_thought_markdown("day")


def verify_sticky_prompt(pi_bin: str):
    with PiPtySession(pi_bin) as s:
        s.wait("sticky welcome", lambda t: "Resume session" in t.text())

        # A long reply pins the sticky band below the fixed topbar.
        s.send(b"PTY sticky one\r")
        s.wait("sticky one finished", lambda t: "sticky-one-line-55" in t.text())

        def assert_sticky_band(theme_name: str, prompt: str, *, continuation: str | None = None, suffix: str | None = None):
            ref = GROK_REF[theme_name]
            bg = ref["bg_base"]
            band_bg = ref["bg_light"]
            assert_topbar(s.term, theme_name)
            assert s.term.line_text(2).strip() == "", s.term.text()
            assert_cells(s.term.grid[2][:2], bg=bg, label=f"{theme_name} topbar bottom margin")
            assert_cells(s.term.grid[3][:2], bg=bg, label=f"{theme_name} sticky top margin")
            assert_cells(s.term.grid[3][2:98], bg=band_bg, label=f"{theme_name} sticky top padding")
            _, col, prompt_cells = s.term.find_span(f"❯ {prompt}", row=4)
            assert col == 5, f"sticky prompt col={col}"
            assert_cells(s.term.grid[4][:2], bg=bg, label=f"{theme_name} sticky outer margin")
            assert_cells(s.term.grid[4][2:5], bg=band_bg, label=f"{theme_name} sticky inner padding")
            assert_cells(prompt_cells[:1], fg=ref["accent"], bg=band_bg, label=f"{theme_name} sticky chevron")
            assert_cells(prompt_cells[2:], fg=ref["text"], bg=band_bg, label=f"{theme_name} sticky text")
            bottom = 5
            if continuation is not None:
                _, col, cells = s.term.find_span(continuation, row=5)
                assert col == 7, f"sticky continuation col={col}"
                assert_cells(cells, fg=ref["text"], bg=band_bg, label=f"{theme_name} sticky continuation")
                if suffix is not None:
                    _, _, cells = s.term.find_span(suffix, row=5)
                    assert_cells(cells, fg=ref["muted"], bg=band_bg, label=f"{theme_name} sticky suffix")
                bottom += 1
            assert_cells(s.term.grid[bottom][:2], bg=bg, label=f"{theme_name} sticky bottom margin")
            assert_cells(s.term.grid[bottom][2:98], bg=band_bg, label=f"{theme_name} sticky bottom padding")
            arrow_row = bottom + 1
            _, arrow_col, arrow_cells = s.term.find_span("▲", row=arrow_row)
            assert arrow_col == COLS // 2, f"arrow col={arrow_col}"
            assert_cells(arrow_cells, fg=ref["muted"], bg=bg, label=f"{theme_name} sticky arrow")

        assert_sticky_band("night", "PTY sticky one")

        arrow_row, arrow_col, _ = s.term.find_span("▲")
        s.send(f"\x1b[<0;{arrow_col + 1};{arrow_row + 1}M\x1b[<0;{arrow_col + 1};{arrow_row + 1}m".encode("ascii"))
        s.wait("jumped to prompt one", lambda t: "sticky-one-line-01" in t.text() and "sticky-one-line-55" not in t.text())
        assert_topbar(s.term, "night")

        # Prompt 1 must appear once without sticky duplication
        prompt_rows = [r for r, line in enumerate(s.term.lines()) if "❯ PTY sticky one" in line]
        assert len(prompt_rows) == 1, f"Expected single prompt row after jump, got {prompt_rows}:\n{s.term.text()}"

        # Click native "Jump to latest message" indicator -> restores follow-end and pins prompt 1 again
        r_jump, c_jump, _ = s.term.find_span("Jump to latest message")
        s.send(f"\x1b[<0;{c_jump + 1};{r_jump + 1}M\x1b[<0;{c_jump + 1};{r_jump + 1}m".encode("ascii"))
        s.wait("returned to bottom", lambda t: "sticky-one-line-55" in t.text())
        assert_sticky_band("night", "PTY sticky one")

        # Turn 2: prompt 2 becomes active sticky header
        s.send(b"PTY sticky two")
        s.wait("sticky two typed", lambda t: "PTY sticky two" in t.text())
        s.send(b"\r")
        s.wait("sticky two finished", lambda t: "sticky-two-line-55" in t.text())
        assert_sticky_band("night", "PTY sticky two")

        # Switch to Day theme while scrolled down -> sticky header updates to Grok Day colors
        s.send(b"/grok-theme grokday")
        s.wait("day typed for sticky", lambda t: "/grok-theme grokday" in t.text())
        s.send(b"\r")
        s.wait("day applied for sticky", lambda t: t.grid[0][0][2] == GROK_REF["day"]["bg_base"])
        assert_sticky_band("day", "PTY sticky two")

        # Turn 3: 4-line prompt collapses to 2 lines with (+2 lines) suffix in muted on bg_light
        s.send(b"PTY sticky multi  \x0aline-two  \x0aline-three  \x0aline-four")
        s.wait("multiline sticky typed", lambda t: "line-four" in t.text())
        s.send(b"\r")
        s.wait("sticky multi finished", lambda t: "sticky-multi-line-55" in t.text())
        assert_sticky_band("day", "PTY sticky multi", continuation="line-two", suffix="(+2 lines)")


def prompt_bands(term: MiniTerm):
    """Return submitted user bands with their cell rows and visible text."""
    background = GROK_REF["night"]["bg_light"]
    for row in range(term.rows):
        if term.grid[row][2][2] != background or term.line_text(row)[5:7] != "❯ ":
            continue
        lines = [re.sub(r"  +\d{1,2}:\d{2} [AP]M$", "", term.line_text(row)[7:].rstrip())]
        for tail in range(row + 1, term.rows):
            if term.grid[tail][2][2] != background:
                break
            lines.append(term.line_text(tail)[7:].rstrip())
        if len(lines) > 1 and lines[-1] == "":
            lines.pop()  # The bottom padding row is part of the band.
        yield row, tuple(lines)


def assert_prompts(term: MiniTerm, *expected: tuple[str, ...]) -> list[int]:
    bands = list(prompt_bands(term))
    assert tuple(lines for _, lines in bands) == expected, (
        f"Expected user prompts {expected!r}; found {bands!r}\n{term.text()}"
    )
    return [row for row, _ in bands]


def text_block(text: str):
    return {"type": "text", "text": text}


def assert_model_inputs(session: PiPtySession, *expected):
    capture = session.ws / "prompt-input.jsonl"
    actual = [json.loads(line) for line in capture.read_text(encoding="utf-8").splitlines()] if capture.exists() else []
    assert actual == list(expected), f"Model inputs: {actual!r} != {expected!r}\n{session.term.text()}"


def verify_prompt_templates(pi_bin: str):
    template = "pty-prompt-template-${1:-empty}\nexpanded template body: <$2>"
    with PiPtySession(pi_bin, prompt_template=template) as s:
        s.wait("template welcome", lambda t: "Resume session" in t.text())
        with_args = '/pty-template alpha "two words"'
        no_args = "/pty-template"
        s.send(with_args.encode() + b"\r")
        s.wait("model receives populated template", lambda t: "PTY prompt received template-alpha" in t.text())
        assert_prompts(s.term, (with_args,))
        s.send(no_args.encode() + b"\r")
        s.wait("model receives template without arguments", lambda t: "PTY prompt received template-empty" in t.text())
        assert_prompts(s.term, (with_args,), (no_args,))
        inputs = (
            [text_block("pty-prompt-template-alpha\nexpanded template body: <two words>")],
            [text_block("pty-prompt-template-empty\nexpanded template body: <>")],
        )
        assert_model_inputs(s, *inputs)
        s.send(b"/reload\r")
        s.wait("reloaded templates", lambda t: "Reloaded keybindings" in t.text())
        assert_prompts(s.term, (with_args,), (no_args,))
        assert_model_inputs(s, *inputs)


def verify_startup_file_prompt(pi_bin: str):
    prompt = 'pty-prompt-file <file name="ordinary.txt">keep-inline-xml</file>'
    with PiPtySession(pi_bin, argv=("@sample.txt", prompt)) as s:
        s.wait("model receives startup file prompt", lambda t: "PTY prompt received file" in t.text())
        row, = assert_prompts(s.term, ("@sample.txt", prompt))
        ref = GROK_REF["night"]
        assert_cells(s.term.find_span("@sample.txt", row)[2], fg=ref["text"], bg=ref["bg_light"], label="startup file reference")
        expanded = f'<file name="{s.ws / "sample.txt"}">\nalpha\nbeta\n\n</file>\n{prompt}'
        assert_model_inputs(s, [text_block(expanded)])
        s.send(b"/reload\r")
        s.wait("reloaded startup file reference", lambda t: "Reloaded keybindings" in t.text())
        assert_prompts(s.term, ("@sample.txt", prompt))
        assert_model_inputs(s, [text_block(expanded)])


def verify_literal_prompt(pi_bin: str):
    lines = (
        "pty-prompt-literal **literal bold markers** @sample.txt",
        '<file name="ordinary.txt">',
        "ordinary XML body",
        "</file>",
        "last prompt line",
    )
    collapsed = (*lines[:2], lines[2] + " …")
    with PiPtySession(pi_bin) as s:
        s.wait("literal prompt welcome", lambda t: "Resume session" in t.text())
        prompt = "\n".join(lines)
        s.send(b"\x1b[200~" + prompt.encode() + b"\x1b[201~\r")
        s.wait("model receives literal prompt", lambda t: "PTY prompt received literal" in t.text())
        row, = assert_prompts(s.term, collapsed)
        ref = GROK_REF["night"]
        for token in ("**literal bold markers**", "@sample.txt"):
            assert_cells(s.term.find_span(token, row)[2], fg=ref["text"], bg=ref["bg_light"], bold=False, label=token)
        assert_model_inputs(s, [text_block(prompt)])
        s.send(b"\x1b[C")
        s.wait("Right expands the user band", lambda t: any(band == lines for _, band in prompt_bands(t)))
        assert_prompts(s.term, lines)
        s.send(b"\x1b[D")
        s.wait("Left collapses the user band", lambda t: any(band == collapsed for _, band in prompt_bands(t)))
        assert_prompts(s.term, collapsed)


def verify_image_prompts(pi_bin: str):
    png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
    image = {"type": "image", "mimeType": "image/png", "data": png}
    mixed = "pty-prompt-image-mixed"
    with PiPtySession(pi_bin) as s:
        (s.ws / "prompt.png").write_bytes(base64.b64decode(png))
        s.wait("image prompt welcome", lambda t: "Resume session" in t.text())
        s.send(b"/pty-image mixed\r")
        s.wait("model receives text with images", lambda t: "PTY prompt received image-mixed" in t.text())
        s.send(b"/pty-image only\r")
        s.wait("model receives image-only prompt", lambda t: "PTY prompt received image-only" in t.text())

        def check_images():
            ref = GROK_REF["night"]
            assert_model_inputs(s, [text_block(mixed), image, image], [text_block(""), image])
            mixed_row, only_row = assert_prompts(s.term, (mixed + " [Image #1] [Image #2]",), ("[Image #1]",))
            for row, labels in ((mixed_row, ("[Image #1]", "[Image #2]")), (only_row, ("[Image #1]",))):
                for label in labels:
                    _, _, cells = s.term.find_span(label, row)
                    assert_cells(cells[1:-1], fg=ref["success"], bg=ref["bg_light"], label=label)
                    assert_cells([cells[0], cells[-1]], fg=ref["muted"], bg=ref["bg_light"], label=f"{label} brackets")

        check_images()
        s.send(b"/reload\r")
        s.wait("reloaded image prompts", lambda t: "Reloaded keybindings" in t.text())
        check_images()
        s.send(b"/new\r")
        s.wait("new session before resuming image prompts", lambda t: "Resume session" in t.text())
        s.send(b"/resume\r")
        s.wait("resume selector for image prompts", lambda t: "Resume Session" in t.text())
        s.send(b"\r")
        s.wait("resumed image prompts", lambda t: "Resumed session" in t.text() and "PTY prompt received image-only" in t.text())
        check_images()


def verify_grok_106_transcript(pi_bin: str):
    with PiPtySession(pi_bin, tools="read,edit,bash,codemode") as s:
        s.wait("106 welcome", lambda t: "Resume session" in t.text())
        s.send(b"!echo direct-shell\r")
        s.wait("direct bang exec", lambda t: "Ran (user) echo direct-shell" in t.text() and "direct-shell" in t.text())
        s.send(b"PTY grok 106 parity\r")
        s.wait("106 transcript settled", lambda t: "◇ ts" in t.text() and "Command exited with code 2" in t.text())

        def check_106(theme_name: str):
            ref = GROK_REF[theme_name]
            bg = ref["bg_base"]
            assert_topbar(s.term, theme_name, check_usage=True)
            # Direct ! shell execution: ┃  ◆ Ran (user) echo direct-shell, text fg on bg_dark ending at COLS - 4
            if "Ran (user) echo direct-shell" in s.term.text():
                r_bang, c_bang, bang_hdr = s.term.find_span("┃  ◆ Ran (user) echo direct-shell")
                assert c_bang == 2
                assert_cells(bang_hdr[:1], fg=ref["success"], bg=bg, label=f"{theme_name} bang rail")
                assert_cells(bang_hdr[3:4], fg=ref["success"], bg=bg, label=f"{theme_name} bang diamond")
                assert_cells(bang_hdr[5:8], fg=ref["text"], bg=bg, bold=True, label=f"{theme_name} bang Ran bold")
                assert_cells(bang_hdr[9:15], fg=ref["muted"], bg=bg, bold=False, label=f"{theme_name} bang (user)")
                r_bout, _, bout_cells = s.term.find_span("direct-shell", row=r_bang + 3)
                assert_cells(bout_cells, fg=ref["text"], bg=ref["bg_dark"], label=f"{theme_name} bang output")
                assert s.term.grid[r_bout][COLS - 5][2] == ref["bg_dark"] and s.term.grid[r_bout][COLS - 4][2] == bg
            # Folded Edit with inline +N -M counts
            r_edit, c_edit, edit_hdr = s.term.find_span("◆ Edit sample.txt")
            assert c_edit == 5, f"edit header col={c_edit} (no rail)"
            assert_cells(edit_hdr, fg=ref["muted"], bg=bg, label=f"{theme_name} collapsed edit")
            _, _, plus_cells = s.term.find_span("+2", row=r_edit)
            assert_cells(plus_cells, fg=ref["success"], bg=bg, label=f"{theme_name} edit +2")
            _, _, minus_cells = s.term.find_span("-1", row=r_edit)
            assert_cells(minus_cells, fg=ref["error"], bg=bg, label=f"{theme_name} edit -1")
            assert "beta-edited" not in s.term.text(), s.term.text()
            # Bash error keeps text fg on bg_dark output ending at COLS - 4 and separates red exit status
            r_exit, _, exit_cells = s.term.find_span("Command exited with code 2")
            assert_cells(exit_cells, fg=ref["error"], bg=bg, label=f"{theme_name} bash exit status")
            r_oops = next(r for r in range(r_edit + 1, r_exit) if "oops" in s.term.line_text(r) and "$" not in s.term.line_text(r))
            _, _, oops_cells = s.term.find_span("oops", row=r_oops)
            assert_cells(oops_cells, fg=ref["text"], bg=ref["bg_dark"], label=f"{theme_name} bash err output")
            assert s.term.grid[r_oops][COLS - 5][2] == ref["bg_dark"] and s.term.grid[r_oops][COLS - 4][2] == bg
            # Assistant Markdown: H1/H2/H3 without ###, non-italic quote + ◇ quote, bullet, short hr, ◇ ts code block
            r_h1, c_h1, h1_cells = s.term.find_span("Heading One")
            assert_cells(h1_cells, fg=ref["md_h1"], bg=bg, bold=True, label=f"{theme_name} H1")
            clock_match = re.search(r"\d{1,2}:\d{2} [AP]M", s.term.line_text(r_h1))
            assert clock_match, s.term.line_text(r_h1)
            _, _, clock_cells = s.term.find_span(clock_match.group(0), row=r_h1)
            assert_cells(clock_cells, fg=ref["muted"], bg=bg, bold=False, label=f"{theme_name} H1 timestamp non-bold")
            _, _, h2_cells = s.term.find_span("Heading Two")
            assert_cells(h2_cells, fg=ref["md_h2"], bg=bg, bold=True, label=f"{theme_name} H2")
            r_h3, _, h3_cells = s.term.find_span("Heading Three")
            assert "###" not in s.term.line_text(r_h3), s.term.line_text(r_h3)
            assert_cells(h3_cells, fg=ref["md_h3"], bg=bg, bold=True, label=f"{theme_name} H3")
            _, _, q_cells = s.term.find_span("Quote text")
            assert all("italic" not in c[3] for c in q_cells), "blockquote body must not be italic"
            assert_cells(q_cells, fg=ref["md_quote"], bg=bg, label=f"{theme_name} quote body")
            _, _, qf_cells = s.term.find_span("◇ quote")
            assert_cells(qf_cells, fg=ref["dim"], bg=bg, label=f"{theme_name} ◇ quote footer")
            _, _, b_cells = s.term.find_span("• Bullet item")
            assert_cells(b_cells[:1], fg=ref["md_list_bullet"], bg=bg, label=f"{theme_name} bullet")
            _, _, hr_cells = s.term.find_span("───")
            assert_cells(hr_cells, fg=ref["md_hr"], bg=bg, label=f"{theme_name} hr")
            assert "```" not in s.term.text(), s.term.text()
            _, _, code_cells = s.term.find_span("const x = 1;")
            assert_cells(code_cells, bg=ref["bg_dark"], label=f"{theme_name} code block bg")
            _, _, lang_cells = s.term.find_span("◇ ts")
            assert_cells(lang_cells, fg=ref["dim"], bg=bg, label=f"{theme_name} code footer ◇ ts")

        def check_106_expanded_edit(theme_name: str):
            ref = GROK_REF[theme_name]
            bg = ref["bg_base"]
            s.send(b"\x0f")
            s.wait("expanded edit diff", lambda t: "beta-edited" in t.text())
            r_edit, c_edit, edit_hdr = s.term.find_span("◆ Edit sample.txt")
            assert c_edit == 5, f"edit header col={c_edit} (no rail)"
            assert_cells(edit_hdr[:1], fg=ref["accent_tool"], bg=bg, label=f"{theme_name} edit diamond")
            assert_cells(edit_hdr[2:6], fg=ref["text"], bg=bg, bold=True, label=f"{theme_name} edit verb")
            assert_cells(edit_hdr[7:], fg=ref["path"], bg=bg, label=f"{theme_name} edit path")
            r_add, c_add, add_cells = s.term.find_span("beta-edited")
            assert c_add == 10, f"edit code col={c_add}"
            assert_cells(add_cells, fg=ref["tool_output"], bg=ref["diff_add_bg"], label=f"{theme_name} edit add bg")
            assert s.term.grid[r_add][COLS - 5][2] == ref["diff_add_bg"] and s.term.grid[r_add][COLS - 4][2] == bg
            r_del, _, del_cells = s.term.find_span("beta", row=r_edit + 3)
            assert_cells(del_cells, fg=ref["tool_output"], bg=ref["diff_del_bg"], label=f"{theme_name} edit del bg")
            assert s.term.grid[r_del][COLS - 5][2] == ref["diff_del_bg"] and s.term.grid[r_del][COLS - 4][2] == bg
            s.send(b"\x0f")
            s.wait("collapsed edit diff", lambda t: "beta-edited" not in t.text())

        check_106("night")
        check_106_expanded_edit("night")
        s.send(b"/grok-theme grokday\r")
        s.wait("day 106 applied", lambda t: t.grid[0][0][2] == GROK_REF["day"]["bg_base"])
        check_106("day")
        check_106_expanded_edit("day")


def shell_wave_rows(term: MiniTerm, command: str, marker: str) -> range:
    output_row = term.find_row(f"{marker} first line")
    title_row = output_row - 3
    assert title_row >= 0, term.text()
    assert term.line_text(title_row + 1)[5:].strip() == f"$ {command}", term.text()
    assert term.line_text(title_row + 2).strip() == "┃", term.text()
    assert term.line_text(output_row + 1)[5:].strip() == f"{marker} second line", term.text()
    return range(title_row, output_row + 2)


def assert_shell_call_background(term: MiniTerm, title: str, command: str, row: int, background: str | None):
    for text, at in ((title, row), (f"$ {command}", row + 1)):
        _, _, cells = term.find_span(text, row=at)
        actual = {cell[2] for cell in cells}
        assert actual == {background}, f"{text!r} backgrounds {actual} != {{{background!r}}}"


def shell_wave_colors(term: MiniTerm, rows: range, *, settled_background: str | None = None) -> tuple[str | None, ...]:
    rail = [term.grid[row][2] for row in rows]
    diamond = term.grid[rows.start][5]
    assert all(cell[0] == "┃" for cell in rail) and diamond[0] == "◆", term.text()
    if settled_background is not None:
        assert_cells(rail + [diamond], bg=settled_background, label="settled shell rail and diamond")
    assert rail[0][1] == diamond[1], f"Shell title rail and diamond differ: {rail[0]} vs {diamond}"
    return tuple(cell[1] for cell in rail)


def assert_shell_wave(samples, background: str, peak: str):
    base = bytes.fromhex(background[1:])
    amplitudes = [bright - dark for dark, bright in zip(base, bytes.fromhex(peak[1:]))]
    channel = max(range(3), key=lambda i: abs(amplitudes[i]))

    def blend_fraction(color):
        assert color and re.fullmatch(r"#[0-9A-F]{6}", color), f"Expected RGB shell rail, got {color}"
        rgb = bytes.fromhex(color[1:])
        fraction = (rgb[channel] - base[channel]) / amplitudes[channel]
        assert -0.02 <= fraction <= 1.02 and all(
            abs(value - (low + fraction * delta)) <= 4
            for value, low, delta in zip(rgb, base, amplitudes)
        ), f"{color} is outside the blend from {background} to {peak}"
        return fraction

    times, frames = zip(*samples)
    traces = tuple(zip(*(tuple(map(blend_fraction, colors)) for colors in frames)))
    period_ref = 0.74
    phases = []
    for label, trace in zip(("title", "command", "separator", "first output", "second output"), traces):
        assert min(trace) < 0.08 and max(trace) > 0.92, (
            f"{label} rail blend only reached {min(trace):.2f}–{max(trace):.2f}"
        )
        # Compare rising midpoint crossings so the period estimate tolerates skipped frames.
        crossings = []
        for i, (before, after) in enumerate(zip(trace, trace[1:])):
            if before < 0.5 <= after:
                weight = (0.5 - before) / (after - before)
                crossings.append(times[i] + weight * (times[i + 1] - times[i]))
        periods = [end - start for start, end in zip(crossings, crossings[1:])]
        assert periods and all(abs(period - period_ref) < 0.16 for period in periods), (
            f"{label} rail periods {periods} differ from the ~{period_ref} s reference"
        )
        phases.append(crossings)
    # Wrap neighboring crossing differences to compare the phases even across a cycle boundary.
    half_cycle = period_ref / 2
    offsets = [
        median((b - a + half_cycle) % period_ref - half_cycle for a, b in zip(upper, lower))
        for upper, lower in zip(phases, phases[1:])
    ]
    assert all(offset > 0.015 for offset in offsets) or all(offset < -0.015 for offset in offsets), (
        f"Shell rail phases do not progress along the rows: offsets {offsets} s"
    )


def verify_shell_wave(pi_bin: str, theme_name: str, mode: str = "fullscreen"):
    ref = GROK_REF[theme_name]
    bg = ref["bg_base"]
    day = theme_name == "day"
    fullscreen = mode == "fullscreen"
    peak = "#7D4BC6" if day else "#BB9AF7"
    with PiPtySession(pi_bin, light_terminal=day, mode=mode) as s:
        (s.ws / "pty-shell-wave.sh").write_text(
            "wait_for_file() {\n"
            "    attempt=0\n"
            "    while [ \"$attempt\" -lt 200 ]; do\n"
            "        if [ -f \"$1\" ]; then return 0; fi\n"
            "        sleep 0.05\n"
            "        attempt=$((attempt + 1))\n"
            "    done\n"
            "    return 124\n"
            "}\n"
            "wait_for_file \"$1.output\" || exit 124\n"
            "printf '%s first line\\n%s second line\\n' \"$1\" \"$1\"\n"
            "wait_for_file \"$1.release\" || exit 124\n"
            "exit \"$2\"\n",
            encoding="utf-8",
        )
        s.wait(f"{theme_name} {mode} cold startup", lambda t: (
            ("Resume session" in t.text() and t.grid[0][0][2] == bg)
            if fullscreen else "PTY Model · pty-fixture" in t.text()
        ))
        output_pad = 1  # Pi defaults to one transcript padding cell in regular mode.
        for entry, exit_code in (("model", 7 if day else 0), ("user", 0 if day else 7)):
            outcome = "error" if exit_code else "ok"
            marker = f"{entry}-{outcome}"
            command = f"sh pty-shell-wave.sh {marker} {exit_code}"
            subject = f"{'(user) ' if entry == 'user' else ''}{command}"
            running_title = f"Running {subject}"
            settled_title = f"Ran {subject}"
            label = f"{theme_name} {mode} {entry} shell"
            s.send((f"PTY shell wave {outcome}" if entry == "model" else f"!{command}").encode() + b"\r")
            samples = []
            rail_backgrounds = set()
            start: float

            def sample(term):
                row, _, _ = term.find_span(f"◆ {running_title}")
                assert_shell_call_background(term, running_title, command, row, ref["bg_dark"])
                if fullscreen:
                    rows = shell_wave_rows(term, command, marker)
                    assert rows.start == row, term.text()
                    colors = shell_wave_colors(term, rows)
                    rail_backgrounds.update(term.grid[r][2][2] for r in rows)
                else:
                    _, column, rail = term.find_span("│ ◆", row=row)
                    assert column == output_pad, f"{label} running rail col={column}, expected {output_pad}"
                    colors = (rail[0][1],)
                    rail_backgrounds.add(rail[0][2])
                now = time.monotonic() - start
                if not samples or samples[-1][1] != colors:
                    samples.append((now, colors))
                return now >= (2.1 if fullscreen else 0.85)

            output_gate = s.ws / f"{marker}.output"
            try:
                s.wait(f"{label} running before output", lambda t: f"◆ {running_title}" in t.text(), timeout=5)
                row = s.term.find_row(f"◆ {running_title}")
                assert_shell_call_background(s.term, running_title, command, row, ref["bg_dark"])
                output_gate.touch()
                # The shell emits no new output while the release gate is closed.
                s.wait(f"{label} live output", lambda t: f"{marker} second line" in t.text(), timeout=5)
                start = time.monotonic()
                s.wait(f"{label} animation samples", sample, timeout=4)
                if fullscreen:
                    assert_shell_wave(samples, bg, peak)
                else:
                    colors = {frame[0] for _, frame in samples}
                    assert len(colors) >= 3, f"Regular shell rail foreground does not animate: {colors}"
                expected_rail_bg = bg if fullscreen else None
                assert rail_backgrounds == {expected_rail_bg}, (
                    f"Shell rail background should stay {expected_rail_bg!r}, got {rail_backgrounds}"
                )
            except AssertionError as error:
                raise AssertionError(f"{label}: {error}") from error
            finally:
                output_gate.touch()
                (s.ws / f"{marker}.release").touch()

            folded_success = entry == "model" and exit_code == 0
            title = f"◆ {settled_title}" if folded_success else f"{'┃  ' if fullscreen else ''}◆ {settled_title}"
            exit_status = "exit code 7" if entry == "user" else "Command exited with code 7"
            s.wait(f"{label} settled", lambda t: (
                title in t.text()
                and (not exit_code or exit_status in t.text())
                and (entry == "user" or "PTY fixture finished" in t.text())
            ), timeout=5)
            settled_since = time.monotonic()
            settled_color = ref["error" if exit_code else "success"]

            def settled(term):
                row, column, title_cells = term.find_span(f"◆ {settled_title}")
                if folded_success:
                    expected_col = 5 if fullscreen else output_pad
                    assert column == expected_col, f"{label} folded col={column}, expected {expected_col}"
                    assert_cells(title_cells, fg=ref["muted"], bg=bg if fullscreen else None, label=f"{label} folded header")
                    assert f"{marker} first line" not in term.text(), term.text()
                    assert f"$ {command}" not in term.text(), term.text()
                    if fullscreen:
                        assert term.grid[row][2][0] != "┃", term.text()
                    else:
                        assert term.grid[row][output_pad][0] != "│", term.text()
                    return time.monotonic() - settled_since >= 0.8
                assert_shell_call_background(term, settled_title, command, row, bg if fullscreen else None)
                if not fullscreen:
                    assert column == output_pad, f"{label} settled diamond col={column}, expected {output_pad}"
                    assert_cells(title_cells[:1], fg=settled_color, label=f"{label} settled diamond")
                    if entry == "model":
                        rail = term.grid[row + 1][output_pad]
                        assert rail[:3] == ("│", settled_color, None), f"{label} settled command rail: {rail}"
                    return time.monotonic() - settled_since >= 0.8

                rows = shell_wave_rows(term, command, marker)
                if exit_code:
                    status_row, _, status_cells = term.find_span(exit_status)
                    assert status_row >= rows.stop, term.text()
                    rows = range(rows.start, status_row + 1)
                    assert_cells(status_cells, fg=settled_color, bg=bg, label=f"{label} exit status")
                colors = shell_wave_colors(term, rows, settled_background=bg)
                assert all(color == settled_color for color in colors), (
                    f"{label} settled rail colors: {colors} != {settled_color}"
                )
                return time.monotonic() - settled_since >= 0.8

            s.wait(f"{label} steady after exit", settled, timeout=2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--shell-wave", choices=("night", "day", "both"), help="Run only the Shell animation cases")
    parser.add_argument("--shell-mode", choices=("fullscreen", "regular", "both"), default="both",
                        help="Select terminal modes for --shell-wave (default: both)")
    args = parser.parse_args()
    pi_bin = os.path.abspath(shutil.which(os.environ.get("PI_BIN", "pi")) or str(PROJECT / "node_modules/.bin/pi"))
    if args.shell_wave:
        themes = ("night", "day") if args.shell_wave == "both" else (args.shell_wave,)
        modes = ("fullscreen", "regular") if args.shell_mode == "both" else (args.shell_mode,)
        for theme_name in themes:
            for mode in modes:
                verify_shell_wave(pi_bin, theme_name, mode)
                print(f"PASS {theme_name} {mode} model Bash and direct Shell animation and pending fill")
        return
    verify_tools_and_slash(pi_bin)
    verify_grok_106_transcript(pi_bin)
    for theme_name in ("night", "day"):
        for mode in ("fullscreen", "regular"):
            verify_shell_wave(pi_bin, theme_name, mode)
    verify_reasoning(pi_bin)
    verify_sticky_prompt(pi_bin)
    verify_prompt_templates(pi_bin)
    verify_startup_file_prompt(pi_bin)
    verify_literal_prompt(pi_bin)
    verify_image_prompts(pi_bin)
    print("PASS grok 1.0.106 cell-level RGB/SGR/column parity for groknight and grokday and Pi user prompts")


if __name__ == "__main__":
    main()
