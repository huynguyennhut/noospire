# NoosPire scanner runner

A self-hosted worker that pulls L1 scan jobs from the NoosPire Dash control plane
(`/api/runner/v1/*`, see `apps/dash/docs/PLATFORM_API.md` S3), runs them inside a
locked-down container, and posts back `noospire.engine-result/v1` results
(`apps/dash/docs/ENGINE_CONTRACT.md`).

| Engine | Tool | What it does |
| --- | --- | --- |
| `tls_scan` | native Python `ssl` (+ optional testssl.sh 3.2.1, job config `deep: true`) | cert expiry and chain, self-signed and hostname mismatch, TLS 1.0/1.1 accepted, TLS 1.3 missing, weak and static-RSA cipher suites |
| `zap_baseline` | OWASP ZAP 2.16.1 `zap-baseline.py` | time-boxed spider and passive rules only. Never `-j` (AJAX spider) or `-a`, and no active scan |
| `nuclei_safe` | Nuclei 3.4.10 with nuclei-templates 10.5.4 | only these tags can be selected: `tech`, `misconfig`, `exposure`, `ssl` and `headers`. `intrusive`, `dos`, `fuzz`, brute-force, injection, OAST, `cve` and similar tags are always excluded. Only `http`/`ssl` templates run, with `-rl`, `-dr` and `-ni`. Templates come from a **curated, target-only subset** built into the image (see below) |

The runner reuses the platform's safety code by import: `backend/app/core/ssrf.py`
(address classification and URL syntax), `backend/app/core/process_safety.py`
(process groups, rlimits, tree kill), `backend/app/engines/tls_health.py` (certificate rules)
and `backend/app/integrations/dash_push.py` (`redact`).

## Setup on a VPS

1. Use Docker Engine ≥ 24 with Compose v2 and 2 vCPU / 4–6 GB RAM (ZAP needs about 2 GB).
   The host needs outbound HTTPS only. Do not open any inbound port.
2. **Register a runner token.** In the admin console, go to **Runners → Create runner**
   (this needs a step-up). Copy the `nrn_<prefix>_<secret>` token. It is shown once and
   stored hashed.
3. On the VPS:
   ```sh
   git clone <repo> noospire && cd noospire
   install -d -m 700 runner/secrets
   install -m 400 -o 1000 -g 1000 /dev/stdin runner/secrets/runner_token   # paste the token, Ctrl-D
   export NOOSPIRE_CONTROL_URL=https://<your-dash-host>
   docker compose -f runner/docker-compose.yml up -d --build
   docker compose -f runner/docker-compose.yml logs -f runner
   ```
   The admin **Runners** page should show the heartbeat and the advertised engines.
   For a smaller host, set `target: core` in the compose file. That image (about 460 MB instead
   of about 3.9 GB) runs `tls_scan` and `nuclei_safe` only. The runner advertises only engines
   whose tools are actually installed.

Environment (all optional except the first two):

| Variable | Meaning |
| --- | --- |
| `NOOSPIRE_CONTROL_URL` | Must be `https://`. Plain `http://` is accepted only for localhost. |
| `NOOSPIRE_RUNNER_TOKEN_FILE` / `NOOSPIRE_RUNNER_TOKEN` | Set exactly one. The file must not be world-readable. The token is never logged; log lines are filtered for `nrn_…`. |
| `NOOSPIRE_RUNNER_MAX_JOBS` | 1–4 concurrent jobs (default 1). |
| `NOOSPIRE_RUNNER_ENGINES` | A subset of `tls_scan,zap_baseline,nuclei_safe`. |
| `NOOSPIRE_RUNNER_POLL_S`, `NOOSPIRE_RUNNER_HEARTBEAT_S` | Lease poll interval (jittered ±20%) and heartbeat interval. |
| `NOOSPIRE_CONTROL_CA_FILE` | An extra CA bundle for the control plane. TLS verification is never disabled. |
| `NOOSPIRE_RUNNER_LAB=1` + `NOOSPIRE_RUNNER_LAB_CIDRS` | **Local lab only.** Allows the listed private CIDRs (at most /16, inside RFC1918/ULA/loopback space). Never set this in production. |

## Egress policy

There are two independent layers.

1. **In process (always on).** Before every engine run, every tool invocation and every
   redirect, the runner checks the following:
   - The URL host must be *exactly* one of the job's `allow_hosts`. There are no wildcards and
     no parent-domain matches.
   - Every resolved address is classified with `SSRFProtector`. Metadata, link-local, multicast
     and unspecified addresses are always refused. RFC1918, loopback, CGNAT, ULA, NAT64, 6to4,
     documentation and other non-global ranges are refused unless lab mode is on.
   - The host is resolved once and **pinned**. Before each later step it is resolved again; if
     any address is now refused (DNS rebinding), the job fails with
     `egress_denied:dns_changed`.
   - Pinned addresses are passed to tools where they support it: native TLS probes connect to
     the pinned IP, and testssl uses `--ip <pinned> --nodns min`. Nuclei has no host-mapping
     flag, so it runs with `-lna` (its dialer refuses private addresses after every lookup) and
     `-dr`. ZAP caches the first DNS answer (`dnsTtlSuccessfulQueries=-1`).
   - After a run, any result whose location is outside `allow_hosts` is dropped and counted in
     `summary.out_of_scope_dropped`.
   - **Nuclei template curation** (`engines/nuclei_curate.py`, run at image build). Tags alone
     are not a scope guarantee: in the lab, some `exposure` templates were found to request
     fixed third-party hosts (for example `https://login.microsoftonline.com/<target>/…`). The
     image therefore keeps only templates that meet all of these conditions:
     - every request is `{{BaseURL}}`/`{{RootURL}}` or a relative raw request with
       `Host: {{Hostname}}`;
     - no OAST, payload lists or attack modes;
     - no code, JavaScript, headless, DNS, network or flow blocks.

     This leaves 2380 templates of 10.5.4, plus 352 read-only single-CVE checks that run only after approval. The engine refuses to run unless the
     template directory carries the curation marker.
2. **In the kernel.** The `egress` service (`egress/apply-egress.sh`) owns the network
   namespace that the runner joins. It is the only container with `NET_ADMIN`. It installs an
   nftables `inet noospire_egress` OUTPUT table with these rules:
   - Loopback is allowed (Docker's DNS at 127.0.0.11).
   - Metadata and link-local addresses are rejected.
   - RFC1918, CGNAT, loopback, reserved and multicast ranges are rejected, as are ULA,
     link-local, NAT64 and 6to4 for IPv6.
   - The public internet is allowed.

   The runner starts only after these rules are in place (the `service_healthy` gate).

   **Optional host-level belt.** These rules also stop the bridge from reaching the host
   and the LAN:
   ```sh
   for n in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16; do
     iptables -I DOCKER-USER -i br-noosrun -d $n -j REJECT
   done
   iptables -I DOCKER-USER -i br-noosrun -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
   iptables -I INPUT -i br-noosrun -j REJECT    # the runner may not reach host services
   ```
   Persist the rules with `iptables-save` or netfilter-persistent. On cloud hosts, also block
   the metadata endpoint for the bridge, or use IMDSv2 with hop limit 1.

## Upgrade

```sh
git pull
docker compose -f runner/docker-compose.yml build --pull
docker compose -f runner/docker-compose.yml up -d
```
On SIGTERM the runner stops leasing and cancels its jobs; their leases expire and the
control plane requeues them. Tool versions and checksums are pinned in `runner/Dockerfile`
build args. To bump a tool, update the version and its sha256 together, then run the lab e2e.

## Safety guarantees

- **Target selection.** The runner never chooses a target. Target, `allow_hosts` and limits come
  from the leased job. The org and asset are bound server-side, so the runner cannot choose them.
- **Lease binding.** Progress and complete are sent only for jobs this runner leased, and a job
  is completed once (an `Idempotency-Key` makes retries safe). Jobs it did not lease are never
  run. A 404, 409 or 410 response on a job call means the lease is lost, and the result is
  discarded.
- **Limits.** Job limits are clamped to the manifest: `rps`, `max_requests` and `timeout_s`.
  Native probes count every handshake against the request budget.
- **Subprocesses.**
  - Commands are always argv lists, never `shell=True`.
  - Tools get a minimal environment; no `NOOSPIRE_*` variables and no token reach them.
  - Each tool runs in a new session with RLIMIT_AS, RLIMIT_CPU and RLIMIT_NOFILE set.
  - There is a wall-clock timeout and an output cap. A timeout, a cap overflow or a
    cancellation kills the whole process group (SIGTERM, then SIGKILL).
- **Evidence.** Evidence is redacted with `dash_push.redact` plus a drop list (cookies,
  authorization, bodies). Each item is capped at 16 KB. Query values are removed from
  locations, and Nuclei runs with `-or`, so raw requests and responses are never kept.
- **Container.** The container runs as non-root (uid 1000) with a read-only root filesystem,
  tmpfs scratch space, `cap_drop: ALL`, `no-new-privileges` and pids/memory/CPU limits.
- **Manifests.** Every manifest is validated before it is advertised. `destructive` must be
  `false`, the tier must be `L1` (with consent), and `HIGH` risk and `L2` are refused.

## Limits and known gaps

- Nuclei has no hard request cap. It is bounded by `-rl`, the time budget and the curated tags.
  ZAP's spider is bounded by its duration, depth and a single thread, but not by an exact
  request count.
- ZAP and Nuclei resolve DNS themselves. A rebind toward private space is still stopped by
  `-lna`, the post-run re-validation and the kernel firewall. A rebind to a *different public*
  host during a scan is not detected.
- On this build's OpenSSL, the native probes cannot test SSLv2 or SSLv3. Gaps are reported in
  `summary.coverage_gaps`; they are never reported as a pass. Use `deep: true` (testssl) for
  more coverage.
- Authenticated scanning (L2) is not supported.

## Tests

```sh
.venv/bin/python -m pytest runner/tests -q                     # unit tests, no network, no docker
docker build -f runner/Dockerfile --target core -t noospire-runner:0.1.0-core .
NOOSPIRE_RUNNER_E2E=1 .venv/bin/python -m pytest runner/tests/test_e2e_lab.py -q
runner/lab/e2e.sh full                                         # ZAP baseline against Juice Shop
```
The lab (`lab/docker-compose.lab.yml`) is an `internal: true` network with no internet route. It
contains a deliberately misconfigured nginx (`weak.lab.test`: TLS 1.0/1.1, `ALL:@SECLEVEL=0`,
self-signed certificate, missing headers, version banners) and OWASP Juice Shop
(`juice.lab.test:3000`). The runner talks to `lab/fake_control_plane.py` on loopback, never to
a real control plane. Lab results are local synthetic verification, not assessment evidence.
