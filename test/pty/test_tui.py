#!/usr/bin/env python3
"""Exercise the real Pi TUI inside an isolated tmux PTY."""

import contextlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
EXTENSION = HERE.parents[1] / "src" / "index.ts"
WIDE = 100
NARROW = 38
HEIGHT = 40
PROMPT = "PTY exercise 界中語"
FINISHED = "PTY fixture finished"
SESSION_NAME = "PTY saved session"
SCRIPT_DETAIL = "pty-script-detail"
STARTUP_ERROR = re.compile(
    r"failed to load extension|error loading extension|extension (?:issues|errors?)\b"
    r"|unexpected fixture input|rendered line exceeds terminal width|max(?:imum)? call stack size",
    re.IGNORECASE,
)


class PiTerminal:
    def __init__(self, root, pi, tmux, extension, *, mode="fullscreen", package=None):
        self.root = root
        self.pi = pi
        self.tmux = [tmux, "-S", str(root / "tmux.sock"), "-f", "/dev/null"]
        self.target = "pty:0.0"
        self.extension = extension
        self.mode = mode
        self.package = package
        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": str(root / "home"),
            "LC_ALL": "en_US.UTF-8",
            "SHELL": "/bin/sh",
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
        }
        workspace = root / "workspace"
        agent = root / "agent"
        for directory in (workspace, agent, root / "home", root / "sessions"):
            directory.mkdir()
        (workspace / "sample.txt").write_text("pty-read-output\n", encoding="utf-8")
        (workspace / "nested.txt").write_text("pty-nested-output\n", encoding="utf-8")
        settings = {"quietStartup": True, "editorPaddingX": 3}
        (agent / "settings.json").write_text(json.dumps(settings), encoding="utf-8")

    def run(self, *args, check=True):
        result = subprocess.run(
            [*self.tmux, *args], env=self.env, text=True, encoding="utf-8",
            capture_output=True, timeout=5,
        )
        if check and result.returncode:
            raise AssertionError(f"tmux {' '.join(args)}: {result.stderr.strip()}")
        return result.stdout

    def start(self):
        extensions = ["-e", str(self.extension)] if self.extension else []
        if self.package:
            subprocess.run(
                [self.pi, "--agent-dir", str(self.root / "agent"), "install", str(self.package)],
                cwd=self.root / "workspace", env=self.env, check=True, capture_output=True, timeout=10,
            )
        else:
            extensions = ["-ne", *extensions]
        self.run(
            "new-session", "-d", "-s", "pty", "-x", str(WIDE), "-y", str(HEIGHT),
            "-c", str(self.root / "workspace"), ";", "set-option", "remain-on-exit", "on",
            ";", "set-option", "-s", "extended-keys", "on",
            ";", "set-option", "-s", "extended-keys-format", "csi-u",
        )
        self.run(
            "respawn-pane", "-k", "-t", self.target, "--",
            self.pi, *extensions, "-e", str(HERE / "provider.mjs"),
            "-e", "builtin:codemode", "--tools", "read,bash,codemode",
            "--model", "pty-fixture/pty-model", "--thinking", "off",
            "--agent-dir", str(self.root / "agent"), "--session-dir", str(self.root / "sessions"),
            "--name", SESSION_NAME, "--offline", "--no-approve", "--no-mcp", "--no-skills",
            "--no-prompt-templates", "--no-context-files", "--tui-mode", self.mode,
        )

    def close(self):
        self.run("kill-server", check=False)

    def screen(self, *, styled=False):
        # tmux interprets VT control sequences and returns the active grid.
        flags = "-ep" if styled else "-p"
        return self.run("capture-pane", flags, "-t", self.target)

    def key(self, *keys):
        self.run("send-keys", "-t", self.target, *keys)

    def type(self, text):
        self.run("send-keys", "-t", self.target, "-l", "--", text)

    def resize(self, width, height=HEIGHT):
        self.run("resize-window", "-t", self.target, "-x", str(width), "-y", str(height))

    def click(self, column, row):
        self.type(f"\x1b[<0;{column};{row}M\x1b[<0;{column};{row}m")

    def wait(self, description, ready, *, timeout=10):
        deadline = time.monotonic() + timeout
        while True:
            screen = self.screen()
            if error := STARTUP_ERROR.search(screen):
                raise AssertionError(f"Pi displayed {error.group()!r}\n{screen}")
            if self.run("display-message", "-p", "-t", self.target, "#{pane_dead}").strip() == "1":
                raise AssertionError(f"Pi exited while waiting for {description}\n{screen}")
            if ready(screen):
                return screen
            if time.monotonic() >= deadline:
                raise AssertionError(f"Timed out waiting for {description}\n{screen}")
            time.sleep(0.05)


@contextlib.contextmanager
def terminal(pi, tmux, extension, **options):
    with tempfile.TemporaryDirectory(prefix="grok-pty-") as tmp:
        term = PiTerminal(Path(tmp), pi, tmux, extension, **options)
        try:
            term.start()
            yield term
        finally:
            term.close()


def composer(screen, width):
    lines = screen.splitlines()
    for index, line in enumerate(lines):
        top = re.search(r"╭─+╮", line)
        if top and top.end() >= width - 3 and top.start() <= 2:
            for bottom in range(index + 2, len(lines)):
                if "╰" in lines[bottom] and "╯" in lines[bottom]:
                    body = lines[index + 1:bottom]
                    if any(re.search(r"^\s*│?\s*❯", row) for row in body):
                        return body, lines[bottom]
    return None


def has_prompt(screen, width, text):
    frame = composer(screen, width)
    return frame and any(re.search(rf"❯\s+{re.escape(text)}", row) for row in frame[0])


def verify(term):
    screen = term.wait("Grok UI and the wide prompt frame", lambda screen: "Grok UI" in screen and composer(screen, WIDE))
    frame = composer(screen, WIDE)
    assert frame is not None, screen
    _, lower_border = frame
    assert " pty-fixture/PTY Model " in lower_border, screen
    assert re.search(r"(?m)^.*ctrl\+o tools.*0 / 16\.4k$", screen), screen

    term.type("/re")
    term.wait("native slash completion choices", lambda screen: (
        re.search(r"(?m)^\s*→\s+resume\b", screen) and "Reload keybindings" in screen
    ))
    term.key("Down")
    term.wait("Down selects the next command", lambda screen: re.search(r"(?m)^\s*→\s+reload\b", screen))
    term.key("Up")
    term.wait("Up selects the previous command", lambda screen: re.search(r"(?m)^\s*→\s+resume\b", screen))
    term.key("Escape")
    term.wait("Escape to close native completion and keep the input", lambda screen: (
        has_prompt(screen, WIDE, "/re") and "Reload keybindings" not in screen
    ))
    term.key("C-u")
    term.type("/mod")
    term.wait("model slash completion", lambda screen: re.search(r"(?m)^\s*→\s+model\b", screen))
    term.key("Tab")
    term.wait("Tab inserts the native command", lambda screen: has_prompt(screen, WIDE, "/model"))
    term.key("Enter")
    term.wait("Enter opens Pi's model selector", lambda screen: "pty-model [pty-fixture]" in screen)
    term.key("Escape")
    term.wait("Escape returns to the wide composer", lambda screen: (
        composer(screen, WIDE) and "pty-model [pty-fixture]" not in screen
    ))
    print("PASS startup and native slash completion")

    term.resize(NARROW)
    screen = term.wait("38-column prompt frame", lambda screen: composer(screen, NARROW))
    assert "ctrl+o tools" in screen, screen
    term.type("PTY exercise 界語")
    term.wait("CJK input at 38 columns", lambda screen: has_prompt(screen, NARROW, "PTY exercise 界語"))
    term.key("Left")
    term.type("中")
    term.wait("editing between CJK characters", lambda screen: has_prompt(screen, NARROW, PROMPT))
    term.resize(WIDE)
    term.wait("100-column prompt frame retains the draft", lambda screen: has_prompt(screen, WIDE, PROMPT))
    term.key("Enter")
    screen = term.wait("completed fixture turn", lambda screen: FINISHED in screen and composer(screen, WIDE))
    assert any(re.search(rf"^\s*❯\s+{PROMPT}$", row.rstrip()) for row in screen.splitlines()), screen
    print("PASS resize, CJK editing and transcript prompt")

    read = re.search(r"\bRead\b", screen)
    bash = re.search(r"\bRan\b", screen)
    code = re.search(r"\bCode Mode\b", screen)
    assert read and bash and code and read.start() < bash.start() < code.start(), screen
    assert "sample.txt" in screen[read.start():bash.start()], screen
    bash_preview = screen[bash.start():code.start()]
    assert "│ $ printf" in bash_preview and "│ pty-bash-output" in bash_preview, screen
    code_preview = screen[code.start():]
    nested = next((line for line in code_preview.splitlines() if "nested.txt" in line), "")
    assert re.search(r"✓\s+read\b", nested) and "pty-code-output" in code_preview, screen
    assert SCRIPT_DETAIL not in screen, screen
    term.key("C-o")
    term.wait("Ctrl+O exposes the code script and read content", lambda screen: (
        SCRIPT_DETAIL in screen and "pty-read-output" in screen
    ))
    term.key("C-o")
    term.wait("Ctrl+O hides the script again", lambda screen: (
        "Code Mode" in screen and SCRIPT_DETAIL not in screen and FINISHED in screen
    ))
    term.resize(NARROW)
    term.wait("38-column transcript and prompt frame", lambda screen: (
        composer(screen, NARROW) and "✓ read" in screen and FINISHED in screen
    ))
    term.resize(WIDE)
    term.wait("100-column transcript and prompt frame", lambda screen: (
        composer(screen, WIDE) and "pty-bash-output" in screen and FINISHED in screen
    ))
    print("PASS rendered read, bash and nested codemode status with Ctrl+O")

    term.type("/new")
    term.key("Enter")
    term.wait("/new opens a blank session", lambda screen: composer(screen, WIDE) and FINISHED not in screen)
    term.type("/resume")
    term.key("Enter")
    term.wait("/resume shows the saved session", lambda screen: "Resume Session" in screen and SESSION_NAME in screen)
    term.key("Enter")
    term.wait("resuming restores the rendered transcript", lambda screen: (
        composer(screen, WIDE) and FINISHED in screen and "Resumed session" in screen
        and "sample.txt" in screen and "Code Mode" in screen
    ))
    term.wait("restored turn duration", lambda screen: "Worked for" in screen)
    print("PASS /new and /resume restore the saved transcript")


def verify_clipped_editor(term):
    def visible_tree(row):
        return re.search(r"^\s*(?:→\s+)?tree\s{2,}", row)

    screen = term.wait("composer before clipped menu test", lambda screen: composer(screen, WIDE))
    assert screen.splitlines()[0].strip() == str(term.root.resolve() / "workspace"), screen
    term.type("/")
    term.wait("wide tree completion", lambda screen: any(visible_tree(row) for row in screen.splitlines()))
    term.resize(WIDE, 8)
    screen = term.wait("clipped tree completion", lambda screen: (
        len(screen.splitlines()) == 8 and any(visible_tree(row) for row in screen.splitlines())
    ))
    row, line = next((index, line) for index, line in enumerate(screen.splitlines(), 1) if visible_tree(line))
    term.click(line.index("tree") + 1, row)
    term.wait("mouse selects the visible tree completion", lambda screen: re.search(r"❯\s+/tree", screen))
    term.resize(WIDE)
    term.wait("wide composer after clipped completion", lambda screen: has_prompt(screen, WIDE, "/tree"))
    term.key("Escape", "C-u")
    term.type("स्त्र")
    term.wait("wide grapheme draft", lambda screen: has_prompt(screen, WIDE, "स्त्र"))
    term.resize(14)
    term.wait("14-column editor retains the draft", lambda screen: "स्त्र" in screen)
    term.resize(WIDE)
    term.wait("wide frame restores the same grapheme", lambda screen: has_prompt(screen, WIDE, "स्त्र"))
    term.key("C-u")
    print("PASS mouse after vertical clipping and draft after a 14-column resize")


def verify_palette(term):
    night = "38;2;160;160;160m"
    day = "38;2;84;84;94m"
    term.wait("default night palette", lambda _screen: night in term.screen(styled=True))
    (term.root / "agent" / "keybindings.json").write_text(
        json.dumps({"app.tools.expand": ["ctrl+e"]}), encoding="utf-8",
    )
    term.type("/reload")
    term.key("Enter")
    term.wait("reload completed with night palette and updated shortcut hint", lambda screen: (
        "Reloaded keybindings" in screen and "ctrl+e tools" in screen and night in term.screen(styled=True)
    ))
    term.type("/grok-theme day")
    term.key("Enter")
    term.wait("day palette", lambda _screen: day in term.screen(styled=True))
    term.type("/new")
    term.key("Enter")
    term.wait("new session retains day palette", lambda screen: (
        "Reloaded keybindings" not in screen and composer(screen, WIDE) and day in term.screen(styled=True)
    ))
    print("PASS default palette after /reload and selected palette after /new")


def verify_regular(term):
    term.wait("installed extension in regular mode", lambda screen: "Grok UI" in screen and composer(screen, WIDE))
    term.type(PROMPT)
    term.key("Enter")
    term.wait("regular-mode tool output", lambda screen: (
        FINISHED in screen and composer(screen, WIDE) and "Code Mode" in screen and "pty-bash-output" in screen
    ))
    print("PASS installed package discovery and regular-mode tool output")


def executable(name):
    path = shutil.which(name)
    if path is None:
        raise SystemExit(f"Missing executable: {name}")
    return os.path.abspath(path)


def main():
    pi = executable(os.environ.get("PI_BIN", "pi"))
    tmux = executable("tmux")
    version = subprocess.check_output([pi, "--version"], text=True, timeout=10).strip()
    if version != "1.8.0":
        raise SystemExit(f"These tests require Pi 1.8.0, found {version}")
    if not EXTENSION.is_file():
        raise SystemExit(f"Extension entrypoint is missing: {EXTENSION}")
    with terminal(pi, tmux, EXTENSION) as term:
        verify_clipped_editor(term)
        verify(term)
        verify_palette(term)
    with terminal(pi, tmux, None, mode="regular", package=EXTENSION.parents[1]) as term:
        verify_regular(term)


if __name__ == "__main__":
    main()
