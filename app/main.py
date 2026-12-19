"""Tannenbaumaktion – Karten-Webservice für Sammeltrupps und Fahrer."""

import hashlib
import hmac
import io
import logging
import os
import re
import secrets
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from itsdangerous import BadSignature, URLSafeTimedSerializer
from PIL import Image, ImageOps
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool
from pydantic import BaseModel, Field

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("tba")


# --------------------------------------------------------------------------- Konfiguration


def env_bool(name: str, default: bool) -> bool:
    val = os.environ.get(name)
    if val is None or val == "":
        return default
    return val.strip().lower() in ("1", "true", "yes", "on", "ja")


DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://tba:tba@db:5432/tba")
SECRET_KEY = os.environ.get("SECRET_KEY", "")
if not SECRET_KEY:
    SECRET_KEY = secrets.token_urlsafe(32)
    log.warning("SECRET_KEY ist nicht gesetzt – Anmeldungen gehen bei jedem Neustart verloren.")

# Erster Orga-Zugang – wird nur angelegt, solange es keinen aktiven Orga-Benutzer gibt
ADMIN_USERNAME = os.environ.get("ADMIN_USERNAME", "orga").strip()
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "")

ROLES = ("crew", "driver", "admin")
ROLE_LABELS = {"crew": "Sammeltrupp", "driver": "Fahrer", "admin": "Orga"}

COOKIE_NAME = "tba_session"
COOKIE_SECURE = env_bool("COOKIE_SECURE", True)
SESSION_MAX_AGE = int(os.environ.get("SESSION_DAYS", "30")) * 24 * 3600

DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
PHOTO_DIR = DATA_DIR / "photos"
MAX_UPLOAD_BYTES = int(float(os.environ.get("MAX_UPLOAD_MB", "25")) * 1024 * 1024)
STATIC_DIR = Path(__file__).parent / "static"

PUBLIC_CONFIG = {
    "title": os.environ.get("APP_TITLE", "Tannenbaumaktion"),
    "center": [
        # Standard: Besselweg 6, Münster-Gievenbeck (Pfarrzentrum St. Michael)
        float(os.environ.get("MAP_CENTER_LAT", "51.96825")),
        float(os.environ.get("MAP_CENTER_LNG", "7.58081")),
    ],
    "zoom": int(os.environ.get("MAP_ZOOM", "15")),
    "tileUrl": os.environ.get("TILE_URL", "https://tile.openstreetmap.org/{z}/{x}/{y}.png"),
    "tileAttribution": os.environ.get(
        "TILE_ATTRIBUTION",
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>-Mitwirkende',
    ),
    "pollSeconds": int(os.environ.get("POLL_SECONDS", "15")),
}

serializer = URLSafeTimedSerializer(SECRET_KEY, salt="tba-session")
pool = ConnectionPool(DATABASE_URL, min_size=1, max_size=10, kwargs={"row_factory": dict_row}, open=False)

SCHEMA = """
CREATE TABLE IF NOT EXISTS piles (
    id            SERIAL PRIMARY KEY,
    lat           DOUBLE PRECISION NOT NULL,
    lng           DOUBLE PRECISION NOT NULL,
    status        TEXT NOT NULL DEFAULT 'not_ready'
                  CHECK (status IN ('not_ready', 'ready', 'collected')),
    note          TEXT NOT NULL DEFAULT '',
    photo         TEXT,
    created_by    TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    ready_at      TIMESTAMPTZ,
    collected_by  TEXT,
    collected_at  TIMESTAMPTZ,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS piles_status_idx ON piles (status);

CREATE TABLE IF NOT EXISTS users (
    id               SERIAL PRIMARY KEY,
    username         TEXT NOT NULL,
    display_name     TEXT NOT NULL,
    role             TEXT NOT NULL CHECK (role IN ('crew', 'driver', 'admin')),
    password_hash    TEXT NOT NULL,
    active           BOOLEAN NOT NULL DEFAULT true,
    session_version  INTEGER NOT NULL DEFAULT 1,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at    TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_idx ON users (lower(username));

-- Zuweisung eines Tannenbaumhaufens an einen Fahrer (nachträglich hinzugefügt)
ALTER TABLE piles ADD COLUMN IF NOT EXISTS assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL;
"""


# --------------------------------------------------------------------------- Passwörter


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return f"scrypt$16384$8$1${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt, digest = stored.split("$")
        if algo != "scrypt":
            return False
        calc = hashlib.scrypt(
            password.encode(), salt=bytes.fromhex(salt), n=int(n), r=int(r), p=int(p), dklen=len(digest) // 2
        )
        return hmac.compare_digest(calc.hex(), digest)
    except (ValueError, TypeError):
        return False


DUMMY_HASH = hash_password(secrets.token_urlsafe(16))


def bootstrap_admin(conn) -> None:
    has_admin = conn.execute("SELECT 1 FROM users WHERE role = 'admin' AND active").fetchone()
    if has_admin:
        return
    if not ADMIN_PASSWORD:
        log.warning("Es gibt keinen Orga-Benutzer und ADMIN_PASSWORD ist nicht gesetzt – niemand kann Benutzer anlegen!")
        return
    conn.execute(
        """INSERT INTO users (username, display_name, role, password_hash)
           VALUES (%s, %s, 'admin', %s)
           ON CONFLICT ((lower(username))) DO UPDATE
           SET role = 'admin', active = true, password_hash = EXCLUDED.password_hash,
               session_version = users.session_version + 1""",
        (ADMIN_USERNAME, "Orga", hash_password(ADMIN_PASSWORD)),
    )
    log.info("Orga-Benutzer '%s' aus ADMIN_PASSWORD angelegt.", ADMIN_USERNAME)


@asynccontextmanager
async def lifespan(_: FastAPI):
    PHOTO_DIR.mkdir(parents=True, exist_ok=True)
    pool.open(wait=True, timeout=90)
    with pool.connection() as conn:
        conn.execute(SCHEMA)
        bootstrap_admin(conn)
    log.info("Datenbank bereit.")
    yield
    pool.close()


app = FastAPI(title="Tannenbaumaktion", lifespan=lifespan, docs_url=None, redoc_url=None)


@app.middleware("http")
async def default_headers(request: Request, call_next):
    resp = await call_next(request)
    if not request.url.path.startswith("/api/photos/"):
        resp.headers.setdefault("Cache-Control", "no-cache")
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    # OSM-Kachelserver verlangen einen Referer (sonst 403) – nur der Origin wird übertragen
    resp.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    return resp


# --------------------------------------------------------------------------- Anmeldung


def current_user(request: Request) -> dict | None:
    token = request.cookies.get(COOKIE_NAME)
    if not token:
        return None
    try:
        data = serializer.loads(token, max_age=SESSION_MAX_AGE)
        uid, version = int(data["uid"]), int(data["v"])
    except (BadSignature, KeyError, TypeError, ValueError):
        return None
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT id, username, display_name, role, active, session_version FROM users WHERE id = %s", (uid,)
        ).fetchone()
    if not row or not row["active"] or row["session_version"] != version:
        return None
    return {"id": row["id"], "username": row["username"], "name": row["display_name"], "role": row["role"]}


def require(*roles: str):
    def dependency(request: Request) -> dict:
        user = current_user(request)
        if not user:
            raise HTTPException(401, "Nicht angemeldet")
        if roles and user["role"] not in roles:
            raise HTTPException(403, "Dafür fehlt dir die Berechtigung")
        return user

    return dependency


def me_out(user: dict) -> dict:
    return {**user, "roleLabel": ROLE_LABELS[user["role"]]}


def set_session_cookie(response: Response, uid: int, version: int) -> None:
    token = serializer.dumps({"uid": uid, "v": version})
    response.set_cookie(
        COOKIE_NAME, token, max_age=SESSION_MAX_AGE, httponly=True, secure=COOKIE_SECURE, samesite="lax"
    )


class LoginIn(BaseModel):
    username: str = Field(min_length=1, max_length=60)
    password: str = Field(max_length=200)


@app.post("/api/login")
def login(body: LoginIn, response: Response):
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE lower(username) = lower(%s)", (body.username.strip(),)
        ).fetchone()
        ok = verify_password(body.password, row["password_hash"] if row else DUMMY_HASH)
        if not row or not ok or not row["active"]:
            time.sleep(1)  # Ausbremsen von Rateversuchen
            raise HTTPException(401, "Benutzername oder Passwort falsch")
        conn.execute("UPDATE users SET last_login_at = now() WHERE id = %s", (row["id"],))
    set_session_cookie(response, row["id"], row["session_version"])
    log.info("Anmeldung: %s (%s)", row["username"], row["role"])
    return me_out({"id": row["id"], "username": row["username"], "name": row["display_name"], "role": row["role"]})


@app.post("/api/logout")
def logout(response: Response):
    response.delete_cookie(COOKIE_NAME)
    return {"ok": True}


@app.get("/api/me")
def me(user=Depends(require())):
    return me_out(user)


class PasswordChangeIn(BaseModel):
    currentPassword: str = Field(max_length=200)
    newPassword: str = Field(min_length=4, max_length=200)


@app.post("/api/me/password")
def change_own_password(body: PasswordChangeIn, response: Response, user=Depends(require())):
    with pool.connection() as conn:
        row = conn.execute("SELECT password_hash FROM users WHERE id = %s FOR UPDATE", (user["id"],)).fetchone()
        if not row or not verify_password(body.currentPassword, row["password_hash"]):
            time.sleep(1)  # Ausbremsen von Rateversuchen
            # Bewusst nicht 401 – das Frontend würde sonst abmelden
            raise HTTPException(400, "Das bisherige Passwort stimmt nicht")
        # Alle anderen Geräte abmelden, dieses Gerät bleibt mit neuem Cookie angemeldet
        row = conn.execute(
            """UPDATE users SET password_hash = %s, session_version = session_version + 1
               WHERE id = %s RETURNING session_version""",
            (hash_password(body.newPassword), user["id"]),
        ).fetchone()
    set_session_cookie(response, user["id"], row["session_version"])
    log.info("Passwort geändert von %s", user["username"])
    return {"ok": True}


@app.get("/api/config")
def config():
    return PUBLIC_CONFIG


@app.get("/healthz")
def healthz():
    with pool.connection() as conn:
        conn.execute("SELECT 1")
    return {"ok": True}


# --------------------------------------------------------------------------- Benutzerverwaltung (Orga)

USERNAME_RE = re.compile(r"^[\w.\-]{2,40}$")


def user_out(r: dict) -> dict:
    return {
        "id": r["id"],
        "username": r["username"],
        "displayName": r["display_name"],
        "role": r["role"],
        "roleLabel": ROLE_LABELS[r["role"]],
        "active": r["active"],
        "createdAt": iso(r["created_at"]),
        "lastLoginAt": iso(r["last_login_at"]),
    }


def check_username(username: str) -> str:
    username = username.strip()
    if not USERNAME_RE.match(username):
        raise HTTPException(422, "Benutzername: 2–40 Zeichen, nur Buchstaben, Ziffern, Punkt, Minus, Unterstrich")
    return username


def username_taken(conn, username: str, exclude_id: int | None = None) -> bool:
    row = conn.execute(
        "SELECT 1 FROM users WHERE lower(username) = lower(%s) AND id IS DISTINCT FROM %s", (username, exclude_id)
    ).fetchone()
    return row is not None


class UserCreate(BaseModel):
    username: str = Field(max_length=40)
    displayName: str = Field(min_length=1, max_length=60)
    role: Literal["crew", "driver", "admin"]
    password: str = Field(min_length=4, max_length=200)


class UserUpdate(BaseModel):
    username: str | None = Field(None, max_length=40)
    displayName: str | None = Field(None, min_length=1, max_length=60)
    role: Literal["crew", "driver", "admin"] | None = None
    password: str | None = Field(None, min_length=4, max_length=200)
    active: bool | None = None


@app.get("/api/users")
def list_users(_=Depends(require("admin"))):
    with pool.connection() as conn:
        rows = conn.execute("SELECT * FROM users ORDER BY active DESC, role, lower(display_name)").fetchall()
    return [user_out(r) for r in rows]


@app.post("/api/users", status_code=201)
def create_user(body: UserCreate, admin=Depends(require("admin"))):
    username = check_username(body.username)
    display_name = body.displayName.strip()
    if not display_name:
        raise HTTPException(422, "Bitte einen Anzeigenamen angeben")
    with pool.connection() as conn:
        if username_taken(conn, username):
            raise HTTPException(409, "Diesen Benutzernamen gibt es schon")
        row = conn.execute(
            """INSERT INTO users (username, display_name, role, password_hash)
               VALUES (%s, %s, %s, %s) RETURNING *""",
            (username, display_name, body.role, hash_password(body.password)),
        ).fetchone()
    log.info("Benutzer '%s' (%s) angelegt von %s", username, body.role, admin["username"])
    return user_out(row)


@app.patch("/api/users/{user_id}")
def update_user(user_id: int, body: UserUpdate, admin=Depends(require("admin"))):
    is_self = user_id == admin["id"]
    with pool.connection() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = %s FOR UPDATE", (user_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Benutzer nicht gefunden")
        sets: list[str] = []
        params: list = []
        logout_user = False
        if body.username is not None and body.username.strip() != row["username"]:
            username = check_username(body.username)
            if username_taken(conn, username, exclude_id=user_id):
                raise HTTPException(409, "Diesen Benutzernamen gibt es schon")
            sets.append("username = %s")
            params.append(username)
        if body.displayName is not None and body.displayName.strip():
            sets.append("display_name = %s")
            params.append(body.displayName.strip())
        if body.role is not None and body.role != row["role"]:
            if is_self:
                raise HTTPException(400, "Die eigene Rolle kann man nicht ändern")
            sets.append("role = %s")
            params.append(body.role)
            if row["role"] == "driver":
                # Wer kein Fahrer mehr ist, behält keine offenen Zuweisungen
                conn.execute(
                    "UPDATE piles SET assigned_to = NULL, updated_at = now() "
                    "WHERE assigned_to = %s AND status <> 'collected'",
                    (user_id,),
                )
        if body.active is not None and body.active != row["active"]:
            if is_self:
                raise HTTPException(400, "Man kann sich nicht selbst sperren")
            sets.append("active = %s")
            params.append(body.active)
            logout_user = True
        if body.password:
            sets.append("password_hash = %s")
            params.append(hash_password(body.password))
            logout_user = not is_self  # eigenes Passwort ändern soll einen selbst nicht abmelden
        if logout_user:
            sets.append("session_version = session_version + 1")
        if sets:
            row = conn.execute(
                f"UPDATE users SET {', '.join(sets)} WHERE id = %s RETURNING *", (*params, user_id)
            ).fetchone()
            log.info("Benutzer '%s' geändert von %s", row["username"], admin["username"])
    return user_out(row)


@app.delete("/api/users/{user_id}")
def delete_user(user_id: int, admin=Depends(require("admin"))):
    if user_id == admin["id"]:
        raise HTTPException(400, "Man kann sich nicht selbst löschen")
    with pool.connection() as conn:
        row = conn.execute("DELETE FROM users WHERE id = %s RETURNING username", (user_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Benutzer nicht gefunden")
    log.info("Benutzer '%s' gelöscht von %s", row["username"], admin["username"])
    return {"ok": True}


# --------------------------------------------------------------------------- Fotos

PHOTO_RE = re.compile(r"^[0-9a-f]{32}(_t)?\.jpg$")


def save_photo(upload: UploadFile) -> str:
    data = upload.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "Das Foto ist zu groß")
    if not data:
        raise HTTPException(400, "Das Foto ist leer")
    try:
        img = Image.open(io.BytesIO(data))
        img = ImageOps.exif_transpose(img).convert("RGB")
        name = uuid.uuid4().hex
        full = img.copy()
        full.thumbnail((1600, 1600))
        full.save(PHOTO_DIR / f"{name}.jpg", "JPEG", quality=82, optimize=True)
        thumb = img.copy()
        thumb.thumbnail((480, 480))
        thumb.save(PHOTO_DIR / f"{name}_t.jpg", "JPEG", quality=75, optimize=True)
    except Exception as exc:  # noqa: BLE001 – jedes kaputte Bild soll sauber abgelehnt werden
        log.info("Foto abgelehnt: %s", exc)
        raise HTTPException(400, "Das Foto konnte nicht gelesen werden") from exc
    return name


def remove_photo(name: str | None) -> None:
    if not name:
        return
    for suffix in ("", "_t"):
        (PHOTO_DIR / f"{name}{suffix}.jpg").unlink(missing_ok=True)


@app.get("/api/photos/{name}")
def get_photo(name: str, user=Depends(require())):
    path = PHOTO_DIR / name
    if not PHOTO_RE.match(name) or not path.is_file():
        raise HTTPException(404, "Foto nicht gefunden")
    if user["role"] == "driver":
        # Fahrer sehen nur Fotos ihrer eigenen Tannenbaumhaufen
        with pool.connection() as conn:
            own = conn.execute(
                "SELECT 1 FROM piles WHERE photo = %s AND assigned_to = %s", (name[:32], user["id"])
            ).fetchone()
        if not own:
            raise HTTPException(404, "Foto nicht gefunden")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=31536000, immutable"})


# --------------------------------------------------------------------------- Tannenbaumhaufen


def iso(value):
    return value.isoformat() if value else None


def pile_out(r: dict) -> dict:
    return {
        "id": r["id"],
        "lat": r["lat"],
        "lng": r["lng"],
        "status": r["status"],
        "note": r["note"],
        "photo": f"/api/photos/{r['photo']}.jpg" if r["photo"] else None,
        "thumb": f"/api/photos/{r['photo']}_t.jpg" if r["photo"] else None,
        "createdBy": r["created_by"],
        "createdAt": iso(r["created_at"]),
        "readyAt": iso(r["ready_at"]),
        "collectedBy": r["collected_by"],
        "collectedAt": iso(r["collected_at"]),
        "updatedAt": iso(r["updated_at"]),
        "assignedTo": r["assigned_to"],
        "assignedName": r["assigned_name"],
    }


PILE_SELECT = """SELECT p.*, u.display_name AS assigned_name
                 FROM piles p LEFT JOIN users u ON u.id = p.assigned_to"""


def get_pile(conn, pile_id: int) -> dict:
    return conn.execute(f"{PILE_SELECT} WHERE p.id = %s", (pile_id,)).fetchone()


@app.get("/api/piles")
def list_piles(user=Depends(require())):
    with pool.connection() as conn:
        if user["role"] == "driver":
            # Fahrer sehen nur die ihnen zugewiesenen Tannenbaumhaufen
            rows = conn.execute(f"{PILE_SELECT} WHERE p.assigned_to = %s ORDER BY p.id", (user["id"],)).fetchall()
        else:
            rows = conn.execute(f"{PILE_SELECT} ORDER BY p.id").fetchall()
    return [pile_out(r) for r in rows]


@app.post("/api/piles", status_code=201)
def create_pile(
    lat: float = Form(..., ge=-90, le=90),
    lng: float = Form(..., ge=-180, le=180),
    ready: bool = Form(False),
    note: str = Form("", max_length=500),
    photo: UploadFile | None = File(None),
    user=Depends(require("crew", "admin")),
):
    photo_name = save_photo(photo) if photo is not None and photo.filename else None
    try:
        with pool.connection() as conn:
            row = conn.execute(
                """INSERT INTO piles (lat, lng, status, note, photo, created_by, ready_at)
                   VALUES (%s, %s, %s, %s, %s, %s, CASE WHEN %s THEN now() END)
                   RETURNING *""",
                (lat, lng, "ready" if ready else "not_ready", note.strip(), photo_name, user["name"], ready),
            ).fetchone()
    except Exception:
        remove_photo(photo_name)
        raise
    log.info("Tannenbaumhaufen #%s angelegt von %s (%s)", row["id"], user["username"], row["status"])
    return pile_out({**row, "assigned_name": None})


class PileUpdate(BaseModel):
    status: Literal["not_ready", "ready", "collected"] | None = None
    note: str | None = Field(None, max_length=500)
    # Fahrer-ID; ausdrücklich null = Zuweisung aufheben, weglassen = unverändert
    assignedTo: int | None = None


@app.patch("/api/piles/{pile_id}")
def update_pile(pile_id: int, body: PileUpdate, user=Depends(require())):
    role = user["role"]
    with pool.connection() as conn:
        row = conn.execute("SELECT * FROM piles WHERE id = %s FOR UPDATE", (pile_id,)).fetchone()
        # Fremde Tannenbaumhaufen gibt es für Fahrer nicht
        if not row or (role == "driver" and row["assigned_to"] != user["id"]):
            raise HTTPException(404, "Tannenbaumhaufen nicht gefunden")
        sets: list[str] = []
        params: list = []
        if body.note is not None and body.note.strip() != row["note"]:
            if role not in ("crew", "admin"):
                raise HTTPException(403, "Nur Sammeltrupps können die Notiz ändern")
            sets.append("note = %s")
            params.append(body.note.strip())
        if body.status is not None and body.status != row["status"]:
            new, old = body.status, row["status"]
            if new == "collected" or old == "collected":
                if role not in ("driver", "admin"):
                    raise HTTPException(403, "Nur Fahrer können Tannenbaumhaufen als abgeholt markieren")
            elif role not in ("crew", "admin"):
                raise HTTPException(403, "Nur Sammeltrupps können die Bereitschaft ändern")
            if new == "ready":
                sets += ["status = 'ready'", "ready_at = COALESCE(ready_at, now())",
                         "collected_at = NULL", "collected_by = NULL"]
            elif new == "not_ready":
                sets += ["status = 'not_ready'", "ready_at = NULL", "collected_at = NULL", "collected_by = NULL"]
            else:
                sets += ["status = 'collected'", "collected_at = now()", "collected_by = %s"]
                params.append(user["name"])
        if "assignedTo" in body.model_fields_set and body.assignedTo != row["assigned_to"]:
            if role != "admin":
                raise HTTPException(403, "Nur die Orga kann Fahrer zuweisen")
            if body.assignedTo is not None:
                driver = conn.execute(
                    "SELECT 1 FROM users WHERE id = %s AND role = 'driver' AND active", (body.assignedTo,)
                ).fetchone()
                if not driver:
                    raise HTTPException(422, "Diesen Fahrer gibt es nicht (mehr)")
            sets.append("assigned_to = %s")
            params.append(body.assignedTo)
        if sets:
            sets.append("updated_at = now()")
            conn.execute(f"UPDATE piles SET {', '.join(sets)} WHERE id = %s", (*params, pile_id))
            log.info("Tannenbaumhaufen #%s geändert von %s", pile_id, user["username"])
        row = get_pile(conn, pile_id)
    return pile_out(row)


@app.post("/api/piles/{pile_id}/photo")
def replace_photo(pile_id: int, photo: UploadFile = File(...), user=Depends(require("crew", "admin"))):
    new_name = save_photo(photo)
    try:
        with pool.connection() as conn:
            old = conn.execute("SELECT photo FROM piles WHERE id = %s FOR UPDATE", (pile_id,)).fetchone()
            if not old:
                raise HTTPException(404, "Tannenbaumhaufen nicht gefunden")
            conn.execute("UPDATE piles SET photo = %s, updated_at = now() WHERE id = %s", (new_name, pile_id))
            row = get_pile(conn, pile_id)
    except Exception:
        remove_photo(new_name)
        raise
    remove_photo(old["photo"])
    return pile_out(row)


@app.delete("/api/piles/{pile_id}")
def delete_pile(pile_id: int, user=Depends(require("crew", "admin"))):
    with pool.connection() as conn:
        row = conn.execute("SELECT * FROM piles WHERE id = %s FOR UPDATE", (pile_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Tannenbaumhaufen nicht gefunden")
        if row["status"] == "collected" and user["role"] != "admin":
            raise HTTPException(403, "Abgeholte Tannenbaumhaufen kann nur die Orga löschen")
        conn.execute("DELETE FROM piles WHERE id = %s", (pile_id,))
    remove_photo(row["photo"])
    log.info("Tannenbaumhaufen #%s gelöscht von %s", pile_id, user["username"])
    return {"ok": True}


# Frontend (muss zuletzt eingehängt werden, damit /api Vorrang hat)
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
