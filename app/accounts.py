#!/usr/bin/env python3
"""Local accounts and training sessions.

Two kinds of account, kept on this laptop:

  trainer  creates a training session
  trainee  attends a session a trainer created

No passwords. The people using this laptop pick a name and a role.
"""
import uuid

import recordings

S = None

ROLES = ("trainer", "trainee")
ROLE_NAMES = {"trainer": "trainer", "trainee": "trainee"}
NAME_MAX = 60
TITLE_MAX = 80


def init(server_module) -> None:
    global S
    S = server_module


def err(status: int, message: str):
    return S.ApiError(status, message)


def store_path():
    return S.DATA_DIR / "accounts.json"


def blank() -> dict:
    return {"accounts": [], "sessions": []}


def pin(rid) -> str:
    """"" means the lesson open in the demo. A session stores which recording that
    is at the moment it is chosen, so switching the demo later moves no trainee."""
    return rid if isinstance(rid, str) and rid else recordings.active_id()


def load() -> dict:
    d = S.read_json(store_path(), None)
    if not isinstance(d, dict):
        return blank()
    accounts = [a for a in (d.get("accounts") or []) if isinstance(a, dict) and a.get("id")]
    sessions = [s for s in (d.get("sessions") or []) if isinstance(s, dict) and s.get("id")]
    out = {"accounts": accounts, "sessions": sessions}
    changed = False
    for s in sessions:  # pin legacy demo lessons and collapse old multi-lesson sessions
        rids = session_lessons(s)
        pinned = pin(rids[0])
        if len(rids) != 1 or rids[0] != pinned or s.get("recording_ids") != [pinned] or s.get("recording_id") != pinned:
            s["recording_ids"], s["recording_id"] = [pinned], pinned
            changed = True
    if changed:
        save(out)
    return out


def save(d: dict) -> None:
    S.write_json(store_path(), d)


def new_id(prefix: str) -> str:
    return prefix + uuid.uuid4().hex[:8]


def clean_text(value, what: str, limit: int) -> str:
    if not isinstance(value, str):
        raise err(400, f"{what} must be text")
    text = " ".join(value.split())
    if not text:
        raise err(400, f"{what} is needed")
    if len(text) > limit:
        raise err(400, f"{what} must be {limit} letters or fewer")
    return text


def account_view(a: dict) -> dict:
    return {"id": a["id"], "name": a.get("name") or "", "role": a.get("role"), "created": a.get("created")}


def find_account(d: dict, aid: str):
    return next((a for a in d["accounts"] if a.get("id") == aid), None)


def lesson_title(rid: str) -> str:
    if not rid:
        return ""
    try:
        rec = recordings.load_rec(rid)
    except S.ApiError:
        return ""
    title = (rec.get("title") or "").strip()
    if title:
        return title
    return "Demo recording" if rid == recordings.ORIGINAL else "Untitled"


def session_lessons(s) -> list:
    """The one lesson assigned to a session. "" means the lesson open in the demo.
    Older sessions may have a recording_ids list; use its first lesson."""
    if not isinstance(s, dict):
        return [""]
    rids = s.get("recording_ids")
    if isinstance(rids, list):
        out = [r for r in rids if isinstance(r, str)]
        if out:
            return out[:1]
    return [s.get("recording_id") or ""]


def session_view(s: dict) -> dict:
    people = []
    for p in s.get("attendees") or []:
        if isinstance(p, dict) and p.get("id"):
            people.append({"id": p["id"], "name": p.get("name") or "", "at": p.get("at")})
    return {
        "id": s["id"],
        "title": s.get("title") or "",
        "trainer_id": s.get("trainer_id") or "",
        "trainer_name": s.get("trainer_name") or "",
        "recording_id": s.get("recording_id") or "",
        "recording_title": lesson_title(s.get("recording_id") or ""),
        "recording_ids": session_lessons(s),
        "language": s.get("language") if s.get("language") in S.LANGS else "en",
        "lessons": [{"id": r, "title": lesson_title(r)} for r in session_lessons(s)],
        "created": s.get("created"),
        "attendees": people,
    }


def lesson_choices() -> list:
    out = []
    for rid in recordings.list_ids():
        try:
            rec = recordings.load_rec(rid)
        except S.ApiError:
            continue
        title = (rec.get("title") or "").strip()
        if not title:
            title = "Demo recording" if rid == recordings.ORIGINAL else "Untitled"
        out.append({"id": rid, "title": title, "active": rid == recordings.active_id()})
    return out


def overview() -> dict:
    with S.LOCK:
        d = load()
        return {
            "accounts": [account_view(a) for a in d["accounts"]],
            "sessions": [session_view(s) for s in d["sessions"]],
            "lessons": lesson_choices(),
        }


def add_account(body: dict) -> dict:
    role = body.get("role")
    if role not in ROLES:
        raise err(400, "Role must be trainer or trainee")
    name = clean_text(body.get("name"), "The name", NAME_MAX)
    with S.LOCK:
        d = load()
        account = {"id": new_id("a-"), "name": name, "role": role, "created": S.now_iso()}
        d["accounts"].append(account)
        save(d)
    return account_view(account)


def delete_account(body: dict) -> dict:
    aid = body.get("id")
    if not isinstance(aid, str) or not aid:
        raise err(400, "Say which account")
    with S.LOCK:
        d = load()
        account = find_account(d, aid)
        if account is None:
            raise err(404, "No such account")
        d["accounts"] = [a for a in d["accounts"] if a.get("id") != aid]
        if account.get("role") == "trainee":
            for s in d["sessions"]:
                s["attendees"] = [p for p in (s.get("attendees") or []) if p.get("id") != aid]
        save(d)
    return {"ok": True}


def add_session(body: dict) -> dict:
    title = clean_text(body.get("title"), "The session name", TITLE_MAX)
    trainer_id = body.get("trainer_id")
    recording_id = body.get("recording_id") or ""
    if not isinstance(recording_id, str):
        raise err(400, "The lesson must be chosen from the list")
    recording_id = pin(recording_id)
    if recording_id and not recordings.ID_RE.match(recording_id):
        raise err(400, "No such lesson")
    with S.LOCK:
        d = load()
        trainer = find_account(d, trainer_id) if isinstance(trainer_id, str) else None
        if trainer is None or trainer.get("role") != "trainer":
            raise err(403, "Only a trainer can create a session")
        if recording_id:
            try:
                recordings.load_rec(recording_id)
            except S.ApiError:
                raise err(400, "No such lesson")
        session = {
            "id": new_id("s-"),
            "title": title,
            "trainer_id": trainer["id"],
            "trainer_name": trainer.get("name") or "",
            "recording_id": recording_id,
            "recording_ids": [recording_id],
            "created": S.now_iso(),
            "attendees": [],
        }
        d["sessions"].append(session)
        save(d)
        return session_view(session)


def rename_session(body: dict) -> dict:
    title = clean_text(body.get("title"), "The session name", TITLE_MAX)
    recording_id = body.get("recording_id") or ""
    trainer_id = body.get("trainer_id")
    if not isinstance(recording_id, str) or not recording_id:
        raise err(400, "Say which lesson")
    with S.LOCK:
        d = load()
        trainer = find_account(d, trainer_id) if isinstance(trainer_id, str) else None
        if trainer is None or trainer.get("role") != "trainer":
            raise err(403, "Only the trainer who created it can rename it")
        session = next((s for s in d["sessions"]
                        if s.get("recording_id") == recording_id and s.get("trainer_id") == trainer["id"]), None)
        if session is None:
            raise err(404, "No such session")
        session["title"] = title
        save(d)
        return session_view(session)


def set_session_language(body: dict) -> dict:
    sid, language = body.get("session_id"), body.get("language")
    trainer_id = body.get("trainer_id")
    if not isinstance(sid, str) or not sid:
        raise err(400, "Say which session")
    if language not in S.LANGS:
        raise err(400, "Pick a language from the list")
    with S.LOCK:
        d = load()
        trainer = find_account(d, trainer_id) if isinstance(trainer_id, str) else None
        if trainer is None or trainer.get("role") != "trainer":
            raise err(403, "Only the trainer who created it can change the language")
        session = next((s for s in d["sessions"] if s.get("id") == sid), None)
        if session is None:
            raise err(404, "No such session")
        if session.get("trainer_id") != trainer["id"]:
            raise err(403, "Only the trainer who created it can change the language")
        session["language"] = language
        save(d)
        return session_view(session)


def delete_session(body: dict) -> dict:
    sid = body.get("id")
    trainer_id = body.get("trainer_id")
    if not isinstance(sid, str) or not sid:
        raise err(400, "Say which session")
    with S.LOCK:
        d = load()
        trainer = find_account(d, trainer_id) if isinstance(trainer_id, str) else None
        if trainer is None or trainer.get("role") != "trainer":
            raise err(403, "Only the trainer who created it can remove it")
        session = next((s for s in d["sessions"] if s.get("id") == sid), None)
        if session is None:
            raise err(404, "No such session")
        if session.get("trainer_id") != trainer["id"]:
            raise err(403, "Only the trainer who created it can remove it")
        d["sessions"] = [s for s in d["sessions"] if s.get("id") != sid]
        save(d)
    return {"ok": True}


def attend(body: dict) -> dict:
    sid = body.get("session_id")
    trainee_id = body.get("trainee_id")
    if not isinstance(sid, str) or not sid:
        raise err(400, "Say which session")
    with S.LOCK:
        d = load()
        trainee = find_account(d, trainee_id) if isinstance(trainee_id, str) else None
        if trainee is None or trainee.get("role") != "trainee":
            raise err(403, "Only a trainee can attend a session")
        session = next((s for s in d["sessions"] if s.get("id") == sid), None)
        if session is None:
            raise err(404, "No such session")
        people = [p for p in (session.get("attendees") or []) if isinstance(p, dict)]
        now = S.now_iso()
        found = next((p for p in people if p.get("id") == trainee["id"]), None)
        if found:
            found["name"] = trainee.get("name") or ""
            found["at"] = now
        else:
            people.append({"id": trainee["id"], "name": trainee.get("name") or "", "at": now})
        session["attendees"] = people
        for other in d["sessions"]:  # a trainee is in one session at a time
            if other is not session and other.get("attendees"):
                other["attendees"] = [p for p in other["attendees"]
                                      if not (isinstance(p, dict) and p.get("id") == trainee["id"])]
        save(d)
        return session_view(session)


def route(method: str, path: str, body: dict) -> dict:
    if method == "GET" and path == "/api/accounts":
        return overview()
    if method != "POST":
        raise err(404, "Not found")
    if path == "/api/accounts":
        return add_account(body)
    if path == "/api/accounts/delete":
        return delete_account(body)
    if path == "/api/sessions":
        return add_session(body)
    if path == "/api/sessions/title":
        return rename_session(body)
    if path == "/api/sessions/language":
        return set_session_language(body)
    if path == "/api/sessions/delete":
        return delete_session(body)
    if path == "/api/sessions/attend":
        return attend(body)
    raise err(404, "Not found")
