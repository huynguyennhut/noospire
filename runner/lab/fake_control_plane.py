"""Tiny fake of /api/runner/v1 for the local lab end-to-end test. NOT the real control plane.

Enforces the contract essentials: bearer token, lease ownership (only leased jobs can be
progressed/completed; a second complete is 409), engine filtering on lease. Writes the
heartbeat manifests and every completion to ``$OUT/results.json``.

Usage: python fake_control_plane.py <port> <jobs.json> <out_dir>
"""

import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT, JOBS, OUT = int(sys.argv[1]), sys.argv[2], sys.argv[3]
TOKEN = os.environ["NOOSPIRE_RUNNER_TOKEN"]
LOCK = threading.Lock()
STATE = {"queue": json.load(open(JOBS)), "leased": {}, "completed": {}, "heartbeats": [], "progress": {},
         "rejected": []}


def save():
    tmp = os.path.join(OUT, "results.json.tmp")
    with open(tmp, "w") as fh:
        json.dump({k: v for k, v in STATE.items() if k != "queue"} | {"queued": [j["id"] for j in STATE["queue"]]},
                  fh, indent=2)
    os.replace(tmp, os.path.join(OUT, "results.json"))


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.headers.get("Authorization") != f"Bearer {TOKEN}":
            return self.reply(401, {"error": "invalid_token"})
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        p = self.path
        with LOCK:
            if p == "/api/runner/v1/heartbeat":
                STATE["heartbeats"].append({"version": body.get("version"), "lab_mode": body.get("lab_mode"),
                                            "engines": [m["id"] for m in body.get("engines", [])]})
                save()
                return self.reply(200, {"ok": True})
            if p == "/api/runner/v1/lease":
                adv = set(body.get("engines", []))
                out = [j for j in STATE["queue"] if j["engine_id"] in adv][: int(body.get("max", 1))]
                for j in out:
                    STATE["queue"].remove(j)
                    STATE["leased"][j["id"]] = j
                save()
                return self.reply(200, {"jobs": out})
            parts = p.strip("/").split("/")
            if len(parts) == 6 and parts[3] == "jobs":
                jid, action = parts[4], parts[5]
                if jid not in STATE["leased"]:
                    STATE["rejected"].append({"job": jid, "action": action})
                    save()
                    return self.reply(409 if jid in STATE["completed"] else 404, {"error": "not_leased"})
                if action == "progress":
                    STATE["progress"].setdefault(jid, []).append(body.get("message"))
                    return self.reply(200, {"ok": True})
                if action == "complete":
                    STATE["completed"][jid] = body
                    del STATE["leased"][jid]
                    save()
                    return self.reply(200, {"ok": True})
        return self.reply(404, {"error": "not_found"})


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    save()
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
