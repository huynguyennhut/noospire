"""EduRange — a deliberately vulnerable e-learning web app.

================================  WARNING  ================================
TRAINING TARGET ONLY. This application contains INTENTIONAL security
vulnerabilities. It exists so the Noospire platform can run safe, authorized
scans against a system we fully own. Do NOT deploy it on a public network,
do NOT reuse any code here in production, and do NOT store real data in it.
Bind to 127.0.0.1. See VULNERABILITIES.md for the catalog of planted issues.
==========================================================================
"""
import os
import sqlite3
import traceback

from fastapi import FastAPI, Form, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from app import auth, db

BASE_DIR = os.path.dirname(__file__)
templates = Jinja2Templates(directory=os.path.join(BASE_DIR, "templates"))

app = FastAPI(title="EduRange", version="1.4.2", debug=True)
app.mount("/static", StaticFiles(directory=os.path.join(BASE_DIR, "static")), name="static")

db.init_db()


# --------------------------------------------------------------------------
# Middleware: missing security headers + over-permissive CORS + banner leak.
# --------------------------------------------------------------------------
@app.middleware("http")
async def headers_mw(request: Request, call_next):
    response = await call_next(request)
    # VULN (A05: Security Misconfiguration): reveals the stack and version.
    response.headers["Server"] = "EduRange/1.4.2 (uvicorn)"
    # VULN (A05): reflects any origin AND allows credentials.
    origin = request.headers.get("origin")
    if origin:
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Access-Control-Allow-Credentials"] = "true"
    # NOTE: CSP, HSTS, X-Frame-Options, X-Content-Type-Options are deliberately absent.
    return response


@app.exception_handler(Exception)
async def verbose_errors(request: Request, exc: Exception):
    # VULN (A05): leaks full tracebacks to the client.
    return PlainTextResponse("Internal error:\n" + "".join(traceback.format_exception(exc)), status_code=500)


def current_user(request: Request):
    payload = auth.verify_token(request.cookies.get("session"))
    return payload  # dict with sub/username/role, or None


# --------------------------------------------------------------------------
# Pages
# --------------------------------------------------------------------------
@app.get("/", response_class=HTMLResponse)
def home(request: Request):
    conn = db.get_conn()
    courses = conn.execute(
        "SELECT * FROM courses WHERE is_published = 1 ORDER BY id"
    ).fetchall()
    conn.close()
    return templates.TemplateResponse(request, 
        "home.html", {"request": request, "user": current_user(request), "courses": courses}
    )


@app.get("/search", response_class=HTMLResponse)
def search(request: Request, q: str = ""):
    conn = db.get_conn()
    # Parameterized here (the SQLi lives in /api/courses/search).
    rows = conn.execute(
        "SELECT * FROM courses WHERE is_published = 1 AND title LIKE ?", (f"%{q}%",)
    ).fetchall()
    conn.close()
    # VULN (A03: Injection / reflected XSS): `q` is rendered without escaping.
    return templates.TemplateResponse(request, 
        "search.html", {"request": request, "user": current_user(request), "q": q, "results": rows}
    )


@app.get("/signup", response_class=HTMLResponse)
def signup_form(request: Request):
    return templates.TemplateResponse(request, "signup.html", {"request": request, "user": None, "error": None})


@app.post("/signup")
def signup(request: Request, username: str = Form(...), email: str = Form(...), password: str = Form(...)):
    conn = db.get_conn()
    try:
        # VULN (A07): no password policy — any password is accepted.
        conn.execute(
            "INSERT INTO users (username, email, password_md5, role, created_at) VALUES (?,?,?,?,?)",
            (username, email, db.md5(password), "student", db._now()),
        )
        conn.commit()
    except sqlite3.IntegrityError:
        conn.close()
        return templates.TemplateResponse(request, 
            "signup.html", {"request": request, "user": None, "error": "Username already taken."}
        )
    conn.close()
    return RedirectResponse("/login", status_code=303)


@app.get("/login", response_class=HTMLResponse)
def login_form(request: Request):
    return templates.TemplateResponse(request, "login.html", {"request": request, "user": None, "error": None})


@app.post("/login")
def login(request: Request, username: str = Form(...), password: str = Form(...)):
    conn = db.get_conn()
    # VULN (A03: Injection): username is concatenated straight into SQL.
    query = (
        "SELECT * FROM users WHERE username = '%s' AND password_md5 = '%s'"
        % (username, db.md5(password))
    )
    row = conn.execute(query).fetchone()
    # VULN (A07): user enumeration — distinct messages for unknown vs wrong password,
    #             and NO rate limiting on this endpoint.
    if row is None:
        exists = conn.execute(
            "SELECT 1 FROM users WHERE username = ?", (username,)
        ).fetchone()
        conn.close()
        msg = "Wrong password." if exists else "No such user."
        return templates.TemplateResponse(request, "login.html", {"request": request, "user": None, "error": msg})
    conn.close()
    token = auth.issue_token(row["id"], row["username"], row["role"])
    resp = RedirectResponse("/dashboard", status_code=303)
    # VULN (A05): session cookie set without HttpOnly / Secure / SameSite.
    resp.set_cookie("session", token)
    return resp


@app.get("/logout")
def logout():
    resp = RedirectResponse("/", status_code=303)
    resp.delete_cookie("session")
    return resp


@app.get("/dashboard", response_class=HTMLResponse)
def dashboard(request: Request):
    user = current_user(request)
    if not user:
        return RedirectResponse("/login", status_code=303)
    conn = db.get_conn()
    rows = conn.execute(
        "SELECT c.* FROM courses c JOIN enrollments e ON e.course_id = c.id WHERE e.user_id = ?",
        (user["sub"],),
    ).fetchall()
    conn.close()
    return templates.TemplateResponse(request, 
        "dashboard.html", {"request": request, "user": user, "courses": rows}
    )


@app.get("/profile", response_class=HTMLResponse)
def profile(request: Request):
    user = current_user(request)
    if not user:
        return RedirectResponse("/login", status_code=303)
    conn = db.get_conn()
    row = conn.execute("SELECT * FROM users WHERE id = ?", (user["sub"],)).fetchone()
    conn.close()
    return templates.TemplateResponse(request, "profile.html", {"request": request, "user": user, "profile": row})


@app.get("/courses/{course_id}", response_class=HTMLResponse)
def course_detail(request: Request, course_id: int):
    conn = db.get_conn()
    course = conn.execute("SELECT * FROM courses WHERE id = ?", (course_id,)).fetchone()
    if course is None:
        conn.close()
        return HTMLResponse("Course not found", status_code=404)
    lessons = conn.execute(
        "SELECT * FROM lessons WHERE course_id = ? ORDER BY order_idx", (course_id,)
    ).fetchall()
    reviews = conn.execute(
        "SELECT r.*, u.username FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.course_id = ?",
        (course_id,),
    ).fetchall()
    conn.close()
    return templates.TemplateResponse(request, 
        "course.html",
        {"request": request, "user": current_user(request), "course": course,
         "lessons": lessons, "reviews": reviews},
    )


@app.post("/courses/{course_id}/review")
def add_review(request: Request, course_id: int, rating: int = Form(5), comment: str = Form("")):
    user = current_user(request)
    if not user:
        return RedirectResponse("/login", status_code=303)
    conn = db.get_conn()
    # VULN (A03: stored XSS): comment is stored as-is and later rendered unescaped.
    conn.execute(
        "INSERT INTO reviews (course_id, user_id, rating, comment, created_at) VALUES (?,?,?,?,?)",
        (course_id, user["sub"], rating, comment, db._now()),
    )
    conn.commit()
    conn.close()
    return RedirectResponse(f"/courses/{course_id}", status_code=303)


@app.get("/go")
def go(next: str = "/"):
    # VULN (A01: open redirect): redirects to an attacker-controlled URL.
    return RedirectResponse(next, status_code=307)


# --------------------------------------------------------------------------
# JSON API
# --------------------------------------------------------------------------
@app.get("/api/users/{user_id}")
def api_user(user_id: int):
    # VULN (A01: BOLA / IDOR): returns any user's PII with no authorization check.
    conn = db.get_conn()
    row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    conn.close()
    if row is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    return dict(row)  # includes email, phone, address, password_md5


@app.get("/api/messages/{message_id}")
def api_message(message_id: int):
    # VULN (A01: BOLA / IDOR): any private message readable by id, unauthenticated.
    conn = db.get_conn()
    row = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
    conn.close()
    if row is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    return dict(row)


@app.get("/api/courses/search")
def api_course_search(q: str = ""):
    # VULN (A03: SQL injection): `q` concatenated into SQL; errors surface to client.
    conn = db.get_conn()
    query = "SELECT id, title, description, price FROM courses WHERE title LIKE '%%%s%%'" % q
    rows = conn.execute(query).fetchall()
    conn.close()
    return [dict(r) for r in rows]


@app.get("/api/admin/users")
def api_admin_users(request: Request):
    user = current_user(request)
    # VULN (A01: BFLA): role is read from the (forgeable, weak-signed) token, and
    #                   an absent/none token is not rejected server-side elsewhere.
    if not user or user.get("role") != "admin":
        return JSONResponse({"error": "forbidden"}, status_code=403)
    conn = db.get_conn()
    rows = conn.execute("SELECT * FROM users").fetchall()
    conn.close()
    return [dict(r) for r in rows]  # leaks password hashes to any "admin"


@app.get("/api/debug/config")
def api_debug_config():
    # VULN (A05: Security Misconfiguration): debug endpoint leaks secrets.
    return {
        "jwt_secret": auth.JWT_SECRET,
        "db_path": db.DB_PATH,
        "debug": True,
        "version": "1.4.2",
    }


# --------------------------------------------------------------------------
# Static "accidental" exposures (classic info-disclosure findings)
# --------------------------------------------------------------------------
@app.get("/.env", response_class=PlainTextResponse)
def dotenv():
    # VULN (A05): environment file exposed over HTTP.
    return (
        "APP_ENV=production\n"
        "JWT_SECRET=secret\n"
        "DB_URL=sqlite:///data/edurange.db\n"
        "SMTP_PASSWORD=er_smtp_7Hk2\n"
    )


@app.get("/backup/edurange_backup.sql", response_class=PlainTextResponse)
def backup():
    # VULN (A05): database backup left in a web-reachable path.
    conn = db.get_conn()
    users = conn.execute("SELECT id, username, email, password_md5, role FROM users").fetchall()
    conn.close()
    lines = ["-- EduRange backup (DO NOT EXPOSE)"]
    for u in users:
        lines.append(
            "INSERT INTO users VALUES (%s,'%s','%s','%s','%s');"
            % (u["id"], u["username"], u["email"], u["password_md5"], u["role"])
        )
    return "\n".join(lines)


@app.get("/robots.txt", response_class=PlainTextResponse)
def robots():
    # Leaks sensitive paths that would otherwise be hard to find.
    return "User-agent: *\nDisallow: /backup/\nDisallow: /api/debug/\nDisallow: /.env\n"


@app.get("/healthz")
def healthz():
    return {"status": "ok", "app": "edurange", "version": "1.4.2"}
