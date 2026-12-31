#!/usr/bin/env python3
"""PreToolUse hook (matcher: browser MCP tools) — production browser guard.

When the project declares production domains in AGENTS.md (section "Zones",
a line that says "prod"/"production" and carries a URL or a backticked host),
browser actions that can change something there — navigation, click, typing,
form filling, key presses, drag, file upload, dialog handling, page
JavaScript — ask the human first (`permissionDecision: "ask"`). Read-only
tools (screenshot, snapshot, read_page, find, console/network reads) pass.

Decision (product, 2026-10-02): ASK, not block. Production is often where the
human wants the agent to look; acting there is the human's call, per action.

Covered MCP servers (bare tool names, any server key):
- Claude in Chrome: navigate, computer (clicks, type, key, drag), form_input,
  javascript_tool, file_upload, upload_image, shortcuts_execute,
  browser_batch (each item checked);
- Playwright MCP: browser_navigate, browser_click, browser_type,
  browser_fill_form, browser_select_option, browser_press_key, browser_drag,
  browser_file_upload, browser_evaluate, browser_handle_dialog,
  browser_run_code, browser_navigate_back, browser_mouse_*;
- Chrome DevTools MCP: navigate_page, new_page, click, fill, fill_form, drag,
  press_key, upload_file, handle_dialog, evaluate_script;
- Puppeteer MCP: puppeteer_navigate, puppeteer_click, puppeteer_fill,
  puppeteer_select, puppeteer_evaluate.

Which page a click lands on: a click carries no URL. The hook records the
host of each navigation (per tab id when the tool has one, else "current")
in a per-session file under the temp dir, and checks clicks against it. A
tab the agent did not navigate itself (opened by the human, or switched to
with a tab tool) is unknown: the action passes (LIMITS.md).

Contract (Claude Code hooks): stdin JSON event; exit 0 always; an "ask" is
a JSON hookSpecificOutput on stdout. Fail-open on internal errors.
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
import sys
import time
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

BROWSER_SERVER = re.compile(r"chrome|playwright|puppeteer|browser", re.IGNORECASE)

NAVIGATE = {"navigate", "browser_navigate", "navigate_page", "new_page", "puppeteer_navigate"}
MUTATING = {
    # Claude in Chrome
    "form_input", "javascript_tool", "file_upload", "upload_image", "shortcuts_execute",
    # Playwright MCP
    "browser_click", "browser_type", "browser_fill_form", "browser_select_option",
    "browser_press_key", "browser_drag", "browser_file_upload", "browser_evaluate",
    "browser_handle_dialog", "browser_run_code", "browser_navigate_back",
    "browser_navigate_forward", "browser_mouse_click_xy", "browser_mouse_drag_xy",
    # Chrome DevTools MCP
    "click", "fill", "fill_form", "drag", "press_key", "upload_file",
    "handle_dialog", "evaluate_script",
    # Puppeteer MCP
    "puppeteer_click", "puppeteer_fill", "puppeteer_select", "puppeteer_evaluate",
}
# `computer` (Claude in Chrome): these actions only look.
COMPUTER_READ_ONLY = {"screenshot", "wait", "scroll", "scroll_to", "zoom", "hover", "mouse_move"}

FILE_EXTS = {"md", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "json", "yml", "yaml",
             "toml", "sh", "txt", "lock", "css", "scss", "html", "sql", "go", "rs", "rb",
             "java", "kt", "swift", "env", "ini", "cfg", "conf", "xml", "csv", "log"}
HOST = re.compile(r"^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$")


# .aly.json: the former name (aly, up to 0.3.x). A project not yet migrated by
# `mamori update` stays guarded.
STATE_FILES = (".mamori.json", ".aly.json")


def _toml_strings(body: str) -> list:
    """The quoted strings of a TOML array body, up to its closing ] outside quotes."""
    out, i = [], 0
    while i < len(body):
        ch = body[i]
        if ch == "]":
            break
        if ch in "\"'":
            j = body.find(ch, i + 1)
            if j < 0:
                break
            out.append(body[i + 1:j])
            i = j + 1
            continue
        if ch == "#":
            nl = body.find("\n", i)
            i = len(body) if nl < 0 else nl
            continue
        i += 1
    return out


def workspace_repos(folder: Path) -> list:
    """The repos a product folder declares as one working zone (0.5.2): `repos` in the [files]
    section of <folder>/.mamori/zones.toml, plus the repos its .mamori.json records as linked (a
    link keeps its perimeter, and the zone guard its recorded files, when the zones file is gone).
    Paths or globs, relative to the folder. Both files are the human's (the guards refuse the agent)."""
    state = None
    for n in STATE_FILES:
        if (folder / n).is_file():
            try:
                state = json.loads((folder / n).read_text())
            except (OSError, ValueError):
                state = {}
            break
    if state is None:
        return []
    out = []
    links = state.get("links") if isinstance(state, dict) else None
    if isinstance(links, list):
        out += [x["repo"] for x in links if isinstance(x, dict) and isinstance(x.get("repo"), str)]
    try:
        text = (folder / ".mamori" / "zones.toml").read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return out
    try:
        import tomllib
        repos = (tomllib.loads(text).get("files") or {}).get("repos")
        if isinstance(repos, list):
            out += [r for r in repos if isinstance(r, str)]
        return out
    except ImportError:
        pass
    except Exception:  # malformed: the subset below, never wider than what is written
        pass
    sec = re.search(r"(?ms)^\s*\[\s*files\s*\]\s*(?:#.*)?$(.*?)(?=^\s*\[|\Z)", text)
    arr = re.search(r"(?m)^\s*repos\s*=\s*\[", sec.group(1)) if sec else None
    return out + (_toml_strings(sec.group(1)[arr.end():]) if arr else [])


def mamori_root(start: Path) -> Path:
    """The directory holding .mamori.json (or the former .aly.json), searched upward from `start`.

    $CLAUDE_PROJECT_DIR is the directory the session was LAUNCHED from (for
    plugin hooks too — measured 2026-09-30), not the repo root: a session
    started in a subdirectory would otherwise never see its state file. The
    walk stops at the repo boundary (.git) and never climbs to $HOME or the
    filesystem root — except into the product folder that declares this repo
    in its working zone (`repos` in .mamori/zones.toml, 0.5.2): a session
    started inside one repo of a product then guards the whole product.
    Not found: `start` unchanged.
    """
    home = Path.home()
    for d in [start, *start.parents]:
        if d == home or d == Path(d.anchor):
            break
        if any((d / n).is_file() for n in STATE_FILES):
            return d
        if (d / ".git").exists():
            for a in d.parents:
                if a == home or a == Path(a.anchor):
                    break
                if any((a / n).is_file() for n in STATE_FILES):
                    rel = d.relative_to(a).as_posix()
                    if any(fnmatch.fnmatchcase(rel, (p[2:] if p.startswith("./") else p).strip("/")) for p in workspace_repos(a)):
                        return a
                    break
            break
    return start


def prod_domains(agents_md: str) -> list[str]:
    """Hosts declared production in the "Zones" section of AGENTS.md."""
    out: list[str] = []
    in_zones = False
    for line in agents_md.splitlines():
        if line.startswith("## "):
            in_zones = line[3:].strip().lower().startswith("zones")
            continue
        if not in_zones or not re.search(r"\bprod(uction)?\b", line, re.IGNORECASE):
            continue
        candidates = [urlsplit(u).hostname or "" for u in re.findall(r"https?://[^\s`'\")<>]+", line)]
        candidates += [t for t in re.findall(r"`([^`\s]+)`", line) if "://" not in t]
        for c in candidates:
            c = c.lower().strip().rstrip(".")
            if not c or "<" in c or not HOST.match(c):
                continue
            c = c.split(":")[0]
            if c.rsplit(".", 1)[-1] in FILE_EXTS:
                continue
            out.append(c[2:] if c.startswith("*.") else c)
    return sorted(set(out))


def host_of(url: str) -> str | None:
    if not isinstance(url, str) or not url or url in ("back", "forward"):
        return None
    if "://" not in url:
        url = "https://" + url
    try:
        return (urlsplit(url).hostname or "").lower() or None
    except ValueError:
        return None


def is_prod(host: str | None, domains: list[str]) -> str | None:
    if not host:
        return None
    return next((d for d in domains if host == d or host.endswith("." + d)), None)


def state_path(session: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", session or "default")[:80]
    return Path(tempfile.gettempdir()) / "mamori-browser" / f"{safe}.json"


def load_state(p: Path) -> dict:
    try:
        st = json.loads(p.read_text())
        return st if isinstance(st, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(p: Path, st: dict) -> None:
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(st))
    except OSError:
        pass


def check(tool: str, inp: dict, st: dict, domains: list[str]) -> str | None:
    """Reason to ask for one browser call, updating the navigation state."""
    tabs = st.setdefault("tabs", {})
    tab = str(inp.get("tabId", inp.get("pageIdx", "current")))
    if tool in NAVIGATE:
        host = host_of(inp.get("url", ""))
        if host:
            tabs[tab] = host
            st["last"] = host
            hit = is_prod(host, domains)
            if hit:
                return f"navigation to {host} (production: {hit})"
            return None
        tool = "browser_navigate_back"  # back/forward: an action on the current page
    if tool == "computer" and inp.get("action") in COMPUTER_READ_ONLY:
        return None
    if tool == "computer" or tool in MUTATING:
        host = tabs.get(tab) or st.get("last")
        hit = is_prod(host, domains)
        if hit:
            what = inp.get("action") if tool == "computer" else tool
            return f"{what} on {host} (production: {hit})"
    return None


# --- the same lines in each guard (test/refusals.test.mjs compares them) ---
def journal(rule: str) -> None:
    """One line in the local git folder, for `mamori report`: when, which agent, which rule. Never the
    command, never a path. Whatever happens here, the decision stands."""
    try:
        d = Path(os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()).resolve()
        g = next((p / ".git" for p in (d, *d.parents) if (p / ".git").exists()), None)
        if g and g.is_file():  # a worktree or a submodule: `gitdir: <path>`
            g = (g.parent / g.read_text().partition(":")[2].strip()).resolve()
            if (g / "commondir").is_file():
                g = (g / (g / "commondir").read_text().strip()).resolve()
        if not g or not (g / "HEAD").is_file():
            return
        f = g / "mamori-refusals.tsv"
        if f.is_symlink() or f.exists() and not f.is_file():
            return
        agent = os.environ.get("MAMORI_HARNESS") or ("grok" if os.environ.get("GROK_SESSION_ID") else "claude")
        with open(f, "a", encoding="utf-8") as fh:
            fh.write(f"{int(time.time())}\t{agent}\t{rule}\n")
        if f.stat().st_size > 200_000:  # about 6,000 refusals: keep the newer half
            tmp = f.with_name(f"{f.name}.{os.getpid()}")
            tmp.write_bytes(b"".join(f.read_bytes().splitlines(True)[-3000:]))
            os.replace(tmp, f)
    except Exception:  # noqa: BLE001
        pass


# --- end of the shared lines ---


def main() -> int:
    try:
        event = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        return 0
    name = event.get("tool_name") or ""
    parts = name.split("__")
    if len(parts) == 2:
        parts.insert(0, "mcp")  # Grok Build's terminal: <server>__<tool>
    if len(parts) < 3 or parts[0] != "mcp":
        return 0
    server, tool = parts[1], parts[-1]
    if not (BROWSER_SERVER.search(server) or tool.startswith(("browser_", "puppeteer_"))):
        return 0

    root_str = os.environ.get("CLAUDE_PROJECT_DIR") or event.get("cwd") or ""
    if not root_str:
        return 0
    try:
        root = mamori_root(Path(root_str).resolve())
        domains = prod_domains((root / "AGENTS.md").read_text(encoding="utf-8"))
    except (OSError, RuntimeError, UnicodeDecodeError):
        return 0
    if not domains:
        return 0

    inp = event.get("tool_input") or {}
    if inp.get("tool_name") == name and isinstance(inp.get("tool_input"), dict):
        inp = inp["tool_input"]  # Grok Build wraps an MCP call's arguments
    calls = [(tool, inp)]
    if tool == "browser_batch":
        calls = [(str(a.get("name", "")).split("__")[-1], a.get("input") or {})
                 for a in inp.get("actions") or [] if isinstance(a, dict)]

    p = state_path(str(event.get("session_id") or "default"))
    st = load_state(p)
    reasons = [r for r in (check(t, i if isinstance(i, dict) else {}, st, domains) for t, i in calls) if r]
    save_state(p, st)
    if not reasons:
        return 0

    journal("ask-browser")
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "ask",
        "permissionDecisionReason": (
            "mamori: browser action on a production domain declared in AGENTS.md "
            f"(Zones): {'; '.join(reasons)}. The human confirms each one."
        ),
    }}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:  # fail-open on the guard's own bug
        sys.exit(0)
