#!/usr/bin/env python3
"""mamori hook for Grok Build: the terminal (`grok`) and the desktop app (ex-Cursor).

One source of truth: the rules are the Claude Code guards, installed next to
this file in hooks/. This file only turns a harness's tool call into the event
those scripts read, runs them, and writes their verdict the way the harness
reads it. Wired by .grok/hooks/mamori.json (terminal) and .cursor/hooks.json
(desktop), both with failClosed.

  a guard exits 2 or answers deny        -> deny
  a shell call goes through             -> pinned to the folder it was judged in (`pin`)
  a guard answers ask                    -> ask (denied where the harness cannot ask)
  a guard crashes, hangs, is missing     -> deny (fail-closed)
  the event cannot be read, or a shell/edit call lacks its command/path -> deny
  a tool this file does not know         -> judged by its fields (command, patch,
                                            path + text), else allowed WITH a note

A harness is one entry of DIALECTS: how to recognise its events, how to read
them, how to answer. To add one (Gemini, Antigravity...), write those three.
Event shapes: recorded on grok 2.0.25 (test/fixtures/grok-events.jsonl) for the
terminal; docs.grok.com/build/agents-window/hooks for the desktop app, never run
there (see .mamori/LIMITS.md).
"""
from __future__ import annotations

import io
import json
import os
import re
import shlex
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

# The guards of this install (mamori renders it from .mamori.json).
GUARDS = ["bash", "write", "browser", "merge", "warn-ignored", "wait", "zone"]

SCRIPTS = {"bash": "guard_bash.py", "write": "guard_write.py", "browser": "guard_browser.py",
           "merge": "guard_merge.py", "wait": "guard_wait.py", "zone": "guard_zone.py",
           "warn-ignored": "warn_ignored.py"}
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent  # <project>/.grok/mamori/hook.py
GUARD_TIMEOUT = 10  # seconds; the wiring gives this whole file 20

SHELL = {"bash", "shell", "run_terminal_command", "run_terminal_cmd"}
EDIT = {"write", "edit", "multiedit", "search_replace", "hashline_edit", "strreplace", "delete",
        "editnotebook", "notebookedit", "edit_file", "create_file", "delete_file", "write_file"}
PATCH = {"apply_patch", "applypatch", "patch"}
# Neither write nor run anything themselves. Execute and Task are wrappers: the
# calls they make come back through this hook one by one (seen on 2.0.25).
PASSIVE = {"read", "read_file", "hashline_read", "grep", "glob", "list", "list_dir", "ls", "semanticsearch", "readlints",
           "web_search", "websearch", "web_fetch", "webfetch", "fetch", "task", "agent", "spawn_subagent",
           "execute", "await", "awaitshell", "taskoutput", "bashoutput", "todowrite", "todo_write",
           "askquestion", "askuserquestion", "ask_user_question", "switchmode", "enter_plan_mode",
           "exit_plan_mode", "creategoal", "updategoal", "sendfeedback", "send_feedback", "getmcptools",
           "listmcpresources", "fetchmcpresource", "skill", "search_tool", "sendtoagent",
           "get_command_or_subagent_output", "kill_command_or_subagent", "wait_commands_or_subagents",
           "get_task_output", "kill_task", "wait_tasks"}
MCP_DISPATCH = {"callmcptool", "use_tool"}
PATH_KEYS = ("file_path", "path", "target_file", "target_notebook", "notebook_path", "filePath")
SAVE_KEYS = ("downloadPath", "download_path", "output_path", "save_path")  # a result put on disk (FetchMcpResource)
TEXT_KEYS = ("content", "contents", "old_string", "new_string", "new_source")


class Unreadable(Exception):
    """The call cannot be judged: refused."""


# ── the call, as the guards read it ──────────────────────────────────────────

def _path(raw: str, cwd: str) -> str:
    if raw.startswith("file://"):
        from urllib.parse import unquote, urlsplit
        raw = unquote(urlsplit(raw).path)
    return os.path.normpath(os.path.join(cwd, os.path.expanduser(raw)))


def _patch_paths(text: str) -> list:
    return re.findall(r"^[ \t]*\*\*\* (?:Add File|Delete File|Update File|Move to): *(.+?)\s*$", text, re.M)


def _mcp(server: str, tool: str, args) -> list:
    if isinstance(args, str):
        try:
            args = json.loads(args or "{}")
        except ValueError:
            args = {}
    name = f"mcp__{server}__{tool}"
    args = args if isinstance(args, dict) else {}
    return [("merge", name, args), ("browser", name, args)]


def calls_for(tool: str, inp: dict, cwd: str, resolved: str = "", cut: bool = False) -> tuple:
    """([(guard, tool_name, tool_input)], note) for one tool call. cut: Grok shortened the
    long strings of an input over 128 KiB (a file's text; a path never gets there)."""
    low = tool.lower()
    known = low in SHELL | EDIT | PATCH | PASSIVE | MCP_DISPATCH or "__" in tool
    command = inp.get("command")
    if not known:  # a shell under a new name, its command under another key or as a list
        command = next((inp[k] for k in ("command", "cmd", "script") if inp.get(k)), None)
        if isinstance(command, list) and all(isinstance(w, str) for w in command):
            command = shlex.join(command)
    if low in SHELL or (not known and isinstance(command, str)):
        if not isinstance(command, str):
            raise Unreadable(f"{tool}: no command to read")
        if cut:
            raise Unreadable(f"{tool}: command over 128 KiB, cut by Grok; put it in a file")
        wd = next((inp[k] for k in ("working_directory", "cwd", "workdir") if isinstance(inp.get(k), str) and inp[k]), "")
        where = _path(wd, cwd) if wd else cwd
        real = os.path.realpath(where)
        if command and real != str(ROOT) and not real.startswith(str(ROOT) + os.sep):
            command = f"cd {shlex.quote(where)} && {command}"  # relative targets resolve there
        return [(g, "Bash", {"command": command, "_cwd": where}) for g in ("bash", "merge", "wait", "zone")], ""
    patch = next((inp[k] for k in ("patch", "patchText", "input") if isinstance(inp.get(k), str) and "*** " in inp[k]), None)
    if low in PATCH or patch is not None:
        if cut:
            raise Unreadable(f"{tool}: patch over 128 KiB, cut by Grok; split it")
        paths = _patch_paths(patch or "")
        if not paths:
            raise Unreadable(f"{tool}: no file named in the patch")
        return [("write", "Write", {"file_path": _path(p, cwd), "content": patch}) for p in paths], ""
    paths = [_path(inp[k], cwd) for k in PATH_KEYS if isinstance(inp.get(k), str) and inp[k]]
    saved = [_path(inp[k], str(ROOT)) for k in SAVE_KEYS if isinstance(inp.get(k), str) and inp[k]] if "__" not in tool else []
    if saved:
        return [("write", "Write", {"file_path": p, "content": ""}) for p in saved], ""
    if low in EDIT or (not known and paths and any(k in inp for k in TEXT_KEYS)):
        targets = list(dict.fromkeys(paths + ([resolved] if resolved else [])))
        if not targets:
            raise Unreadable(f"{tool}: no file path to read")
        text = {"content": inp.get("content", inp.get("contents", "")), "old_string": inp.get("old_string", ""),
                "new_string": inp.get("new_string", "")}
        name = "Edit" if "old_string" in inp else "Write"
        return [("write", name, {"file_path": t, **text}) for t in targets], ""
    if low in MCP_DISPATCH:
        full = str(inp.get("toolName") or inp.get("tool_name") or "")
        server = str(inp.get("server") or full.partition("__")[0])
        return _mcp(server, full.rpartition("__")[2], inp.get("arguments", inp.get("tool_input"))), ""
    if "__" in tool:  # terminal: <server>__<tool>, its arguments wrapped in {tool_name, tool_input}
        server, _, name = tool.removeprefix("mcp__").partition("__")
        args = inp["tool_input"] if "tool_name" in inp and "tool_input" in inp else inp
        return _mcp(server, name, args), ""
    if low in PASSIVE:
        return [], ""
    return [], (f"mamori does not know the tool {tool}: this call was NOT checked by its guards. "
                "Tell the human if it writes files or runs commands (.mamori/LIMITS.md).")


# ── running the guards ───────────────────────────────────────────────────────

class Late(BaseException):  # past a guard's own `except Exception`, which would answer "allowed"
    fired = False


def _late(*_):
    Late.fired = True
    raise Late


def run_guard(guard: str, tool: str, inp: dict, event: str, cwd: str, sid: str) -> tuple:
    """(exit code, stdout, stderr) of one guard script. Run in this process: a Python start per
    guard was most of the time a call took. Its exit, its crash and its time stay its own."""
    import runpy  # here: a tool that only reads does not pay for them
    import signal
    inp = dict(inp)
    ev = {"hook_event_name": event, "tool_name": tool, "cwd": inp.pop("_cwd", cwd), "tool_input": inp, "session_id": sid}
    out, err, kept, env = io.StringIO(), io.StringIO(), (sys.stdin, sys.argv, sys.path[:]), dict(os.environ)
    Late.fired = False
    os.environ.update(CLAUDE_PROJECT_DIR=str(ROOT), MAMORI_HARNESS="grok")
    os.chdir(ROOT)
    sys.stdin = io.StringIO(json.dumps(ev))
    signal.signal(signal.SIGALRM, _late)
    signal.setitimer(signal.ITIMER_REAL, GUARD_TIMEOUT, 1)  # again each second if it is caught
    try:
        with redirect_stdout(out), redirect_stderr(err):
            runpy.run_path(str(HERE / "hooks" / SCRIPTS[guard]), run_name="__main__")
        code = 0
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else 0 if e.code is None else 1
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        sys.stdin, sys.argv, sys.path[:] = kept
        os.environ.clear()
        os.environ.update(env)
    if Late.fired:  # caught by the guard all the same: its answer does not count
        raise Late
    return code, out.getvalue(), err.getvalue().strip()


def verdict(guard: str, *call) -> tuple:
    """(effect, message) of one guard."""
    def refuse(why):
        return "deny", f"mamori: guard {SCRIPTS[guard]} {why} — call refused (fail-closed, see .mamori/LIMITS.md)."
    if not (HERE / "hooks" / SCRIPTS[guard]).is_file():
        return refuse("is missing")
    try:
        code, out, err = run_guard(guard, *call)
    except Late:
        return refuse(f"did not answer within {GUARD_TIMEOUT} s")
    except BaseException as e:  # noqa: BLE001 — a syntax error in it included
        return refuse(f"failed ({type(e).__name__}: {e})")
    if code == 2:
        return "deny", err or f"BLOCKED by mamori {SCRIPTS[guard]}."
    if code != 0:
        return refuse(f"failed (exit {code}: {' '.join(err.splitlines()[-2:])})")
    try:
        h = json.loads(out).get("hookSpecificOutput") or {}
    except (ValueError, AttributeError):
        h = {}
    if h.get("permissionDecision") in ("ask", "deny"):
        return h["permissionDecision"], str(h.get("permissionDecisionReason") or f"mamori {SCRIPTS[guard]}")
    return "allow", ""


def decide(call: dict) -> tuple:
    calls, note = calls_for(call["tool"], call["input"], call["cwd"], call["resolved"], call["cut"])
    results = [verdict(g, tool, inp, "PreToolUse", call["cwd"], call["sid"])
               for g, tool, inp in calls if g in GUARDS and g not in call["skip"]]
    for effect in ("deny", "ask"):
        msgs = list(dict.fromkeys(m for e, m in results if e == effect))
        if msgs:
            return effect, "\n".join(msgs)
    return "allow", note


# ── one entry per harness: matches(event), read(event), reply(event, effect, message) ──

def _str(*values) -> str:
    return next((v for v in values if isinstance(v, str) and v), "")


def grok_read(ev: dict) -> dict:
    inp = ev.get("tool_input", ev.get("toolInput"))
    return {"tool": _str(ev.get("tool_name"), ev.get("toolName")), "input": inp,
            "cwd": _str(ev.get("cwd")) or str(ROOT), "sid": _str(ev.get("session_id"), ev.get("sessionId")),
            "resolved": _str(ev.get("resolvedPath")), "cut": bool(ev.get("toolInputTruncated")), "skip": ()}


LEAVING_CD = re.compile(r"(^|[;&|\n{]|\bthen|\bdo)\s*(builtin\s+)?(cd|pushd)\s")
CD_NOTE = ("mamori: a `cd` does not carry over to the next shell call, each one starts in the "
           "session's folder. Use working_directory, or `cd … && …` in one call.")


def pin(ev: dict) -> tuple:
    """(updatedInput, note) for a shell call that goes through. Grok's shell keeps a `cd` from one
    call to the next, but its event always names the session's folder (or the call's own
    working_directory): what runs would not be what was judged. The `cwd` field starts the call
    there, seen on 2.0.25; guard_bash.py does the same on a Claude Code install."""
    call = grok_read(ev)
    if call["tool"].lower() not in SHELL:
        return None, ""
    return {**call["input"], "cwd": call["cwd"]}, CD_NOTE if LEAVING_CD.search(call["input"]["command"]) else ""


def grok_reply(ev: dict, effect: str, message: str) -> int:
    if effect == "deny":
        print(json.dumps({"decision": "deny", "reason": message}))
        print(message, file=sys.stderr)
        return 2
    pinned, note = pin(ev)
    out = {"permissionDecision": "ask", "permissionDecisionReason": message} if effect == "ask" else {}
    if pinned:
        out["updatedInput"] = pinned
    if note or (message and effect != "ask"):
        out["additionalContext"] = note or message
    if out:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", **out}}))
    return 0


DESKTOP_EVENTS = ("preToolUse", "beforeShellExecution", "beforeMCPExecution")


def desktop_read(ev: dict) -> dict:
    step = ev["hook_event_name"]
    tool, inp = _str(ev.get("tool_name")), ev.get("tool_input")
    if step == "beforeShellExecution":
        tool, inp = "Shell", {"command": ev.get("command")}
    elif step == "beforeMCPExecution":
        inp = {"server": _str(ev.get("mcp_server_name")), "tool_name": tool, "tool_input": inp}
        tool = "CallMcpTool"
    # The terminal can run these entries too (cursor_hook_entries, off by default), next to
    # .grok/hooks: the wait guard counts polls, so it must not see one twice.
    twice = bool(os.environ.get("GROK_WORKSPACE_ROOT")) and (ROOT / ".grok/hooks/mamori.json").is_file()
    return {"tool": tool, "input": inp, "cwd": _str(ev.get("cwd")) or str(ROOT),
            "sid": _str(ev.get("conversation_id"), ev.get("session_id")), "resolved": "", "cut": False, "skip": ("wait",) if twice else ()}


def desktop_reply(ev: dict, effect: str, message: str) -> int:
    if effect == "ask" and ev.get("hook_event_name") == "preToolUse":
        effect = "deny"  # "ask" is accepted there but not enforced
    out = {"permission": effect}
    if message:
        out.update(user_message=message, agent_message=message)
    print(json.dumps(out))
    return 0


DIALECTS = [
    (lambda ev: ev.get("hook_event_name") in DESKTOP_EVENTS, desktop_read, desktop_reply),
    (lambda ev: "toolName" in ev or "tool_name" in ev, grok_read, grok_reply),
]


def after_tool(ev: dict) -> int:
    """PostToolUse (terminal): the gitignored-file notice. A notice never fails a call."""
    call = grok_read(ev)
    inp = call["input"] if isinstance(call["input"], dict) else {}
    raw = _str(call["resolved"], *(inp.get(k) for k in PATH_KEYS))
    if "warn-ignored" not in GUARDS or not raw or call["tool"].lower() not in EDIT | {"read", "read_file"}:
        return 0
    text = _str(*(inp.get(k) for k in ("content", "contents", "new_string")))
    code, out, _ = run_guard("warn-ignored", "Write", {"file_path": _path(raw, call["cwd"]), "content": text},
                             "PostToolUse", call["cwd"], call["sid"])
    if code == 0:
        sys.stdout.write(out)
    return 0


def main() -> int:
    try:
        ev = json.load(sys.stdin)
    except ValueError:
        ev = None
    if not isinstance(ev, dict):
        return grok_reply({}, "deny", "mamori: the hook event is not readable JSON — call refused (fail-closed).")
    if "PostToolUse" in (ev.get("hook_event_name"), ev.get("hookEventName")) or ev.get("hookEventName") == "post_tool_use":
        try:
            return after_tool(ev)
        except (Exception, Late):  # noqa: BLE001
            return 0
    read, reply = next(((r, w) for match, r, w in DIALECTS if match(ev)), (None, grok_reply))
    try:
        if read is None:
            raise Unreadable("no tool named in the event")
        call = read(ev)
        if not call["tool"] or not isinstance(call["input"], dict):
            raise Unreadable(f"{call['tool'] or 'unnamed tool'}: no tool input to read")
        effect, message = decide(call)
    except Exception as exc:  # noqa: BLE001 — anything not judged is refused
        effect, message = "deny", f"mamori: this call could not be checked ({exc or type(exc).__name__}) — refused (fail-closed, see .mamori/LIMITS.md)."
    return reply(ev, effect, message)


if __name__ == "__main__":
    sys.exit(main())
