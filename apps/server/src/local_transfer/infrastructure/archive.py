import json
import os
import shutil
import tempfile
from datetime import date, datetime, time, timedelta
from pathlib import Path
from threading import Lock
from zoneinfo import ZoneInfo

FOLDER_NAME = "Local Transfer Library"
MEDIA_FOLDERS = {"photo": "Photos", "video": "Videos", "audio": "Audio", "document": "Documents"}


def archive_plan(pool, timezone, after, device_id=None):
    from ..modules.chat import visible

    access = (device_id, device_id) if device_id else ()
    scope = ' AND ' + visible if access else ''
    with pool.connection() as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        cursor = db.execute("SELECT coalesce(max(seq), 0) AS cursor FROM changes").fetchone()["cursor"]
        if after is None or after > cursor:
            rows = db.execute("""SELECT DISTINCT (created_at AT TIME ZONE %s)::date AS day FROM messages m
                                  WHERE deleted_at IS NULL""" + scope + ' ORDER BY day', (timezone, *access)).fetchall()
        elif after == cursor:
            rows = []
        else:
            rows = db.execute("""SELECT DISTINCT (m.created_at AT TIME ZONE %s)::date AS day
                                  FROM changes c JOIN messages m ON m.id = c.message_id
                                  WHERE c.seq > %s""" + scope + ' ORDER BY day', (timezone, after, *access)).fetchall()
    return {"cursor": cursor, "days": [row["day"].isoformat() for row in rows]}


def archive_day(pool, timezone, day, device_id=None):
    from ..modules.chat import FIELDS, visible

    access = (device_id, device_id) if device_id else ()
    scope = ' AND ' + visible if access else ''
    from ..modules.media import safe_name

    zone = ZoneInfo(timezone)
    start = datetime.combine(day, time.min, zone)
    if day == date.max:
        return []
    end = datetime.combine(day + timedelta(days=1), time.min, zone)
    with pool.connection() as db:
        rows = db.execute(FIELDS + """ WHERE m.deleted_at IS NULL AND m.created_at >= %s AND m.created_at < %s""" + scope +
                          ' ORDER BY m.created_at,m.id', (start, end, *access)).fetchall()
    messages = []
    for row in rows:
        item = {"id": str(row["id"]), "time": row["created_at"].astimezone(zone).isoformat(),
                "sender": row["device_name"], "text": row["body"], "attachment": None}
        if attachment := row["attachment"]:
            filename = Path(safe_name(attachment["filename"]))
            category = MEDIA_FOLDERS.get(attachment["kind"], "Other")
            unique = f"{filename.stem[:60]}--{attachment['id']}{filename.suffix[:15]}"
            relative = f"Media/{category}/{day:%Y/%m/%d}/{unique}"
            item["attachment"] = {"id": str(attachment["id"]), "name": attachment["filename"],
                                  "size": attachment["size"], "path": relative}
        messages.append(item)
    return messages


def atomic_write(target, writer):
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=".local-transfer-", suffix=".part", delete=False) as stream:
        temporary = Path(stream.name)
        try:
            writer(stream)
            stream.close()
            os.replace(temporary, target)
        finally:
            stream.close()
            temporary.unlink(missing_ok=True)


class LibraryArchive:
    def __init__(self, runtime, originals, timezone):
        self.default = runtime / FOLDER_NAME
        self.config = runtime / "library-archive.json"
        self.originals = originals
        self.timezone = timezone
        self.lock = Lock()
        if self.config.is_file():
            settings = json.loads(self.config.read_text(encoding="utf-8"))
            self.root = Path(settings["path"])
            self.cursor = settings.get("cursor")
        else:
            self.root, self.cursor = self.default, None
        self.state = "syncing"
        self.error = ""
        self.generation = 0

    def status(self):
        with self.lock:
            return {"path": str(self.root), "default_path": str(self.default), "state": self.state, "error": self.error}

    def set_folder(self, parent):
        if parent is None:
            root = self.default
        else:
            folder = Path(os.path.expandvars(parent.strip().strip('"'))).expanduser()
            if not folder.is_absolute() or not folder.is_dir():
                raise ValueError("Enter the full path of an existing folder on your laptop.")
            folder = folder.resolve()
            root = folder if folder.name.casefold() == FOLDER_NAME.casefold() else folder / FOLDER_NAME
        root.mkdir(parents=True, exist_ok=True)
        root = root.resolve()
        with tempfile.NamedTemporaryFile(dir=root, prefix=".local-transfer-"):
            pass
        with self.lock:
            if root == self.root:
                return
            self._save(root, None)
            self.root, self.cursor = root, None
            self.generation += 1
            self.state, self.error = "syncing", ""

    def _save(self, root, cursor):
        data = json.dumps({"path": str(root), "cursor": cursor}).encode("utf-8")
        atomic_write(self.config, lambda stream: stream.write(data))

    def sync(self, pool):
        from uuid import UUID
        from ..modules.media import original

        with self.lock:
            root, cursor, generation = self.root, self.cursor, self.generation
        try:
            if not root.is_dir():
                cursor = None
                root.mkdir(parents=True, exist_ok=True)
            plan = archive_plan(pool, self.timezone, cursor)
            if plan["days"]:
                with self.lock:
                    if generation != self.generation:
                        return
                    self.state, self.error = "syncing", ""
            for value in plan["days"]:
                if generation != self.generation:
                    return
                day = date.fromisoformat(value)
                messages = archive_day(pool, self.timezone, day)
                for item in messages:
                    if generation != self.generation:
                        return
                    if attachment := item["attachment"]:
                        target = root / attachment["path"]
                        if target.is_file() and target.stat().st_size == attachment["size"]:
                            continue
                        source = original(self.originals, UUID(attachment["id"]))
                        if not source.is_file():
                            # Preserve the chat record even if its original was removed outside the app.
                            continue
                        with source.open("rb") as file:
                            atomic_write(target, lambda stream: shutil.copyfileobj(file, stream, length=1024**2))
                data = (json.dumps(messages, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
                target = root / "Messages" / value[:4] / value[5:7] / f"{value}.json"
                atomic_write(target, lambda stream: stream.write(data))
            with self.lock:
                if generation == self.generation:
                    if cursor != plan["cursor"]:
                        self._save(root, plan["cursor"])
                    self.cursor = plan["cursor"]
                    self.state, self.error = "ready", ""
        except OSError:
            with self.lock:
                if generation == self.generation:
                    self.state, self.error = "error", "The archive folder is unavailable or its drive is full."
