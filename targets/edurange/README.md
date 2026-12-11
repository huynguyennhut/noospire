# EduRange — intentionally vulnerable training target

> ⚠️ **TRAINING / TEST TARGET ONLY.** EduRange is a deliberately insecure
> e-learning web app. It exists so the **Noospire** platform can run safe,
> authorized security scans against a system we fully own and control.
>
> - **Do not** deploy it on a public network or any shared host.
> - **Do not** store real user data, real credentials, or production secrets in it.
> - **Do not** reuse any code here in a real application.
> - Bind to `127.0.0.1` only (the default).
>
> It is the moral equivalent of OWASP Juice Shop / DVWA: a lab, not a product.

EduRange is a fictional platform. Users, courses and data are synthetic; any
resemblance to a real organization or person is coincidental. It does **not**
represent Empire or any other real customer.

## Stack

- FastAPI + Uvicorn
- SQLite (seeded on first run, file at `data/edurange.db`)
- Jinja2 server-rendered templates
- Hand-rolled JWT (deliberately weak)

No external services, no outbound network calls.

## Run

```bash
cd targets/edurange
python -m venv .venv && . .venv/bin/activate      # or reuse the repo .venv
pip install -r requirements.txt
./run.sh                                           # uvicorn on 127.0.0.1:8000
```

Then open http://127.0.0.1:8000.

Reseed the database from scratch:

```bash
python -m app.db        # from targets/edurange, with deps installed
```

## Demo accounts

| Username      | Password    | Role       |
| ------------- | ----------- | ---------- |
| `admin`       | `admin123`  | admin      |
| `prof.linh`   | `teacher!`  | instructor |
| `student.an`  | `password1` | student    |

## Planted vulnerabilities

See [VULNERABILITIES.md](VULNERABILITIES.md) for the full catalog, mapped to
the OWASP Top 10 and to the exact file/route, plus a scanner-coverage checklist.

## Scope for Noospire

When registering EduRange as an asset in Noospire, use origin
`http://127.0.0.1:8000` and the local/synthetic evidence label — this is a
local synthetic test target, **not** real production assessment evidence.
