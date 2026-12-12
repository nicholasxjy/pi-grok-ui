#!/usr/bin/env python3
"""Minimal ANSI terminal cell emulator and isolated PTY Pi harness."""

import codecs
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time
import unicodedata
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[1]
EXTENSION = Path(os.environ.get("SLATE_EXTENSION", PROJECT / "src" / "index.ts")).resolve()
PROVIDER = HERE / "provider.mjs"


def display_width(text: str) -> int:
    w = 0
    for ch in text:
        if unicodedata.combining(ch):
            continue
        w += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return w


class MiniTerm:
    def __init__(self, cols: int = 100, rows: int = 40):
        self.cols = cols
        self.rows = rows
        self.grid: list[list[tuple[str, str | None, str | None, frozenset[str]]]] = [
            [(" ", None, None, frozenset()) for _ in range(cols)] for _ in range(rows)
        ]
        self.r = 0
        self.c = 0
        self.fg: str | None = None
        self.bg: str | None = None
        self.attrs: set[str] = set()
        self.utf8 = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self.pending = ""

    def resize(self, cols: int, rows: int):
        self.cols = cols
        self.rows = rows
        self.grid = [[(" ", None, None, frozenset()) for _ in range(cols)] for _ in range(rows)]
        self.r = min(self.r, max(0, rows - 1))
        self.c = min(self.c, max(0, cols - 1))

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

    def handle_csi(self, params: str, cmd: str):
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
        cols: int = 100,
        rows: int = 40,
        reasoning: bool = False,
        argv: tuple[str, ...] = (),
        prompt_template: str | None = None,
        tools: str = "read,bash,edit,codemode",
        editor_padding_x: int = 0,
        light_terminal: bool = False,
        mode: str = "fullscreen",
    ):
        self.tmp = tempfile.TemporaryDirectory(prefix="slate-pty-", dir=Path("/tmp").resolve())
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
        wsz = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, wsz)
        fcntl.ioctl(slave, termios.TIOCSWINSZ, wsz)
        env = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.root),
            "LC_ALL": "en_US.UTF-8",
            "SHELL": "/bin/sh",
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
            "COLUMNS": str(cols),
            "LINES": str(rows),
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
        self.term = MiniTerm(cols, rows)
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

    def resize(self, cols: int, rows: int):
        wsz = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, wsz)
        self.term.resize(cols, rows)
        os.killpg(os.getpgid(self.proc.pid), signal.SIGWINCH)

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
