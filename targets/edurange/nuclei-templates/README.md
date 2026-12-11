# EduRange custom nuclei templates

16 templates mapping 1:1 to the planted issues in `../VULNERABILITIES.md`.
Written because this sandbox cannot fetch the public nuclei-templates corpus;
in a networked environment the full corpus catches many of these too.

Run (from repo root), with EduRange up on 127.0.0.1:8001:

```bash
storage/tools/nuclei/3.11.1/nuclei \
  -u http://127.0.0.1:8001 \
  -t targets/edurange/nuclei-templates/ \
  -dr -ni -timeout 3 -retries 0 -disable-update-check -jsonl -o findings.jsonl
```

`-dr` (disable redirects) is required: without it nuclei follows the
open-redirect 307 to an external host and hangs.
