"""EduRange — SQLite layer and seed data.

TRAINING TARGET: this module intentionally stores passwords as unsalted MD5
and keeps some queries string-formatted so the platform scanner has real
findings to detect. Do NOT copy these patterns into production code.
"""
import hashlib
import os
import sqlite3
from datetime import datetime, timezone

DB_PATH = os.path.join(os.path.dirname(os.path.dirname(__file__)), "data", "edurange.db")


def md5(password: str) -> str:
    # VULN (A02: Cryptographic Failures): unsalted MD5 password hashing.
    return hashlib.md5(password.encode()).hexdigest()


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


SCHEMA = """
CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    email TEXT NOT NULL,
    password_md5 TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'student',
    full_name TEXT,
    phone TEXT,
    address TEXT,
    bio TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);
CREATE TABLE courses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,
    instructor_id INTEGER,
    price REAL NOT NULL DEFAULT 0,
    is_published INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE lessons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    course_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT,
    order_idx INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE enrollments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    course_id INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    course_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    rating INTEGER NOT NULL DEFAULT 5,
    comment TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL,
    recipient_id INTEGER NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
);
"""

# Synthetic users only. Any resemblance to real people is coincidental.
_USERS = [
    # username, email, password, role, full_name, phone, address, bio
    ("admin", "admin@edurange.test", "admin123", "admin", "Site Administrator",
     "+84-900-000-001", "HQ, District 1, HCMC", "Platform owner."),
    ("prof.linh", "linh@edurange.test", "teacher!", "instructor", "Linh Tran",
     "+84-900-000-010", "Go Vap, HCMC", "Teaches secure coding."),
    ("prof.minh", "minh@edurange.test", "P@ssw0rd", "instructor", "Minh Pham",
     "+84-900-000-011", "Thu Duc, HCMC", "Teaches data structures."),
    ("student.an", "an@edurange.test", "password1", "student", "An Nguyen",
     "+84-900-000-100", "Binh Thanh, HCMC", "First-year student."),
    ("student.bao", "bao@edurange.test", "qwerty", "student", "Bao Le",
     "+84-900-000-101", "District 3, HCMC", "Loves web dev."),
    ("student.chi", "chi@edurange.test", "sunshine", "student", "Chi Vo",
     "+84-900-000-102", "District 7, HCMC", "Design student."),
]

_COURSES = [
    ("Introduction to Web Security", "Foundations of OWASP Top 10.", 2, 0, 1),
    ("Python for Beginners", "Learn Python from scratch.", 2, 19.0, 1),
    ("Data Structures & Algorithms", "Core CS concepts.", 3, 29.0, 1),
    ("Internal: Platform Runbook", "Staff-only operational notes.", 1, 0, 0),
]

_LESSONS = [
    (1, "What is an attack surface?", "Lesson content for module 1.", 1),
    (1, "Injection 101", "Lesson content for module 2.", 2),
    (2, "Variables and types", "Lesson content for module 1.", 1),
    (3, "Big-O notation", "Lesson content for module 1.", 1),
    (4, "Deploy keys and secrets", "INTERNAL: do not share. API_KEY=er_live_8f3a...", 1),
]


def init_db(force: bool = False) -> None:
    if os.path.exists(DB_PATH):
        if not force:
            return
        os.remove(DB_PATH)
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = get_conn()
    try:
        conn.executescript(SCHEMA)
        for u in _USERS:
            conn.execute(
                "INSERT INTO users (username, email, password_md5, role, full_name, phone, address, bio, created_at)"
                " VALUES (?,?,?,?,?,?,?,?,?)",
                (u[0], u[1], md5(u[2]), u[3], u[4], u[5], u[6], u[7], _now()),
            )
        for c in _COURSES:
            conn.execute(
                "INSERT INTO courses (title, description, instructor_id, price, is_published) VALUES (?,?,?,?,?)",
                c,
            )
        for ls in _LESSONS:
            conn.execute(
                "INSERT INTO lessons (course_id, title, content, order_idx) VALUES (?,?,?,?)",
                ls,
            )
        # Enrollments: students 4,5,6 into a few courses
        for uid, cid in [(4, 1), (4, 2), (5, 1), (5, 3), (6, 2)]:
            conn.execute(
                "INSERT INTO enrollments (user_id, course_id, created_at) VALUES (?,?,?)",
                (uid, cid, _now()),
            )
        conn.execute(
            "INSERT INTO reviews (course_id, user_id, rating, comment, created_at) VALUES (?,?,?,?,?)",
            (1, 4, 5, "Great intro to security!", _now()),
        )
        # Private messages (used to demonstrate broken object-level access control)
        for s, r, body in [
            (1, 2, "Please rotate the deploy key before Friday."),
            (2, 4, "Your assignment grade has been posted."),
            (1, 1, "Reminder: admin backup stored at /backup/edurange_backup.sql"),
        ]:
            conn.execute(
                "INSERT INTO messages (sender_id, recipient_id, body, created_at) VALUES (?,?,?,?)",
                (s, r, body, _now()),
            )
        conn.commit()
    finally:
        conn.close()


if __name__ == "__main__":
    init_db(force=True)
    print(f"Seeded {DB_PATH}")
