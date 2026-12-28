"""Three real nodes go from 2.10.0 to 2.10.1 one at a time while records arrive on all of them. Test keys, one machine.
usage: rolling.py <folder made by prepare.sh> <new|ours> <postgres|sqlite> [round at which the new commit rule starts]
Postgres is read from PGHOST, PGPORT, PGUSER and PGPASSWORD. It makes the databases tip_roll1 to tip_roll3 anew."""
import json, os, re, signal, subprocess, sys, threading, time, urllib.error, urllib.parse, urllib.request
W, WHICH, DB = os.path.abspath(sys.argv[1]), sys.argv[2], sys.argv[3]; RULE = sys.argv[4] if len(sys.argv) > 4 else None
OLD, NEW, PG = f"{W}/old", f"{W}/{WHICH}", DB == "postgres"; RUN = f"{W}/run-{WHICH}-{DB}-{int(time.time())}"; PORTS = {1: 4000, 2: 4100, 3: 4200}
HERE = os.path.dirname(os.path.abspath(__file__)); T0 = time.time(); checks, sent, unsent = [], [], []; procs = {}; up = {1, 2, 3}; stop = threading.Event()
ENV_FILE = {1: ".env", 2: "node2-env/node-2.env", 3: "node3-env/node-3.env"}
PGE = {k: os.environ.get(k, v) for k, v in {"PGHOST": "127.0.0.1", "PGPORT": "5432", "PGUSER": "tip", "PGPASSWORD": "local-test-only"}.items()}

def say(*a): print(f"[{time.time()-T0:6.1f}s]", *a, flush=True)
def check(name, ok, detail=""): checks.append((name, bool(ok))); say("PASS" if ok else "FAIL", name, "" if ok else str(detail)[:400])
def sql(q, db="postgres"): return subprocess.run(["psql", "-d", db, "-tAc", q], capture_output=True, text=True, env={**os.environ, **PGE})

# Nodes
def start(n, tree):
    d = f"{RUN}/n{n}"; os.makedirs(d, exist_ok=True); t = open(f"{tree}/{ENV_FILE[n]}").read().replace("/ip4/172.30.0.10/", "/ip4/127.0.0.1/")
    v = {"TIP_PUBLIC_IP": "127.0.0.1", "HOST": "127.0.0.1", "TIP_ENABLE_MDNS": "false", "TIP_DATA_DIR": d, "TIP_DB_PATH": f"{d}/tip.db", "TIP_MEDIA_FS_PATH": f"{d}/media", "TIP_LOG_DIR": f"{d}/logs",
         "TIP_LOG_LEVEL": "info", "TIP_CONSOLE_LEVEL": "info", "TIP_RATE_LIMIT_MAX": "1000000", "TIP_CRYPTO_POOL_SIZE": "1", "DB_DRIVER": "sqlite"}
    if PG: v.update(DB_DRIVER="postgres", DB_HOST=PGE["PGHOST"], DB_PORT=PGE["PGPORT"], DB_NAME=f"tip_roll{n}", DB_USER=PGE["PGUSER"], DB_PASSWORD=PGE["PGPASSWORD"])
    if RULE: v["TIP_DETERMINISTIC_COMMIT_ACTIVATION_ROUND"] = RULE
    for k, x in v.items(): t = re.sub(rf"^{k}=.*$", lambda _: f"{k}={x}", t, flags=re.M) if re.search(rf"^{k}=", t, flags=re.M) else f"{t}\n{k}={x}\n"
    f = f"{RUN}/node{n}.env"; open(f, "w").write(t); log = open(f"{RUN}/node{n}.log", "ab")
    env = {k: x for k, x in os.environ.items() if not k.startswith(("TIP_", "DB_", "PG")) and "proxy" not in k.lower()}
    procs[n] = subprocess.Popen(["node", "--max-old-space-size=1200", "node/src/index.js"], cwd=tree, env={**env, "DOTENV_PATH": f}, stdout=log, stderr=log, start_new_session=True)
def halt(n, sig=signal.SIGTERM):
    procs[n].send_signal(sig)
    try: procs[n].wait(90)
    except subprocess.TimeoutExpired: procs[n].kill(); procs[n].wait()
def ask(n, path, body=None, timeout=15):
    """Status and answer. `body` is an object, or text that is sent as it is."""
    b = None if body is None else (body if isinstance(body, str) else json.dumps(body)).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{PORTS[n]}{path}", b, {"content-type": "application/json"}), timeout=timeout) as r: return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except Exception: return e.code, {}
    except Exception as e: return 0, {"error": type(e).__name__}
def data(a): return a[1].get("data") or {}
def health(n): return data(ask(n, "/v1/health", timeout=5))
def narwhal(n): return (health(n).get("consensus") or {}).get("narwhal") or {}
def rnd(n): return narwhal(n).get("round", -1)
def versions(): return [health(n).get("version") for n in PORTS]
def until(test, seconds):
    t = time.time()
    while time.time() - t < seconds:
        if test(): return True
        time.sleep(.3)
    return False
def moving(seconds=120):
    ok = until(lambda: all(narwhal(n).get("joinState") == "ready" for n in PORTS), seconds); a = {n: rnd(n) for n in PORTS}
    return ok and until(lambda: all(rnd(n) >= a[n] + 4 for n in PORTS), seconds)
def move(n, tree):
    o = 1 if n != 1 else 2; r0, t = rnd(o), time.time(); up.discard(n); time.sleep(.5); halt(n); start(n, tree); until(lambda: narwhal(n).get("joinState") == "ready", 200); up.add(n)
    say(f"node {n} is back after {time.time()-t:.1f} s; the others went from round {r0} to {rnd(o)}; releases {versions()}")

# Clients
class Signer:
    def __init__(s): s.p = subprocess.Popen(["node", f"{HERE}/signer.cjs", NEW], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True); s.p.stdout.readline(); s.lock = threading.Lock()
    def __call__(s, op, **k):
        with s.lock: s.p.stdin.write(json.dumps({"op": op, **k}) + "\n"); s.p.stdin.flush(); r = json.loads(s.p.stdout.readline())
        assert "ok" in r, r; return r["ok"]
def keep(a, n, kind):
    x = data(a)
    if x.get("tx_id"): sent.append((x["tx_id"], n, kind))
    else: unsent.append((n, kind, a[0], str(a[1])[:120]))
    return x
def person(n): s = os.urandom(32).hex(); return s, keep(ask(n, "/v1/identity/register", sign("identity", seed=s)), n, "identity").get("tip_id")
def traffic():
    i, people = 0, []
    while not stop.is_set():
        i += 1; n = i % 3 + 1
        if n not in up: time.sleep(.05); continue
        if i % 4 or len(people) < 8:
            p = person(n)
            if p[1]: people.append(p)
        else: s, tip = people[len(people) // 2]; keep(ask(n, "/v1/content/register", sign("content", tip_id=tip, seed=s, content=f"note {i} {os.urandom(4).hex()}")), n, "content")
        time.sleep(.25)
def committed(tx, n): return data(ask(n, f"/v1/dag/tx/{tx}/outcome")).get("status") == "committed"
def same(stage):
    left = list(sent); total = len(left)
    def done(): left[:] = [x for x in left if not all(committed(x[0], n) for n in PORTS)]; return not left
    until(done, 90); check(f"{stage}: all {total} accepted records are committed on all three nodes", total and not left, left[:5])
    r = subprocess.run(["node", f"{NEW}/node/scripts/compare-history.js", *[f"http://127.0.0.1:{p}" for p in PORTS.values()]], capture_output=True, text=True, timeout=90)
    last = ((r.stdout + r.stderr).strip().splitlines() or [""])[-1]; check(f"{stage}: the history is the same on all three nodes", r.returncode == 0 and "SAME" in last, last); say(" ", last[:180])
def odd_rows(): return {n: int(sql("select count(*) from odd_rows", f"tip_roll{n}").stdout or -1) for n in PORTS}

os.makedirs(RUN)
if PG:
    for n in PORTS: sql(f"drop database if exists tip_roll{n} with (force)"); r = sql(f"create database tip_roll{n}"); assert r.returncode == 0, r.stderr
sign = Signer()
try:
    for n in PORTS: start(n, OLD); time.sleep(2)
    assert moving(), "the network did not start"; say("start on", versions(), DB, f"new commit rule from round {RULE}" if RULE else "")
    writer = threading.Thread(target=traffic, daemon=True); writer.start(); time.sleep(12)
    for n in (3, 1, 2): move(n, NEW); check(f"node {n} is on 2.10.1 and the network goes on", moving() and health(n).get("version") == "2.10.1"); time.sleep(10)
    same("after the update")
    move(3, OLD); check("node 3 back on 2.10.0, the network goes on", moving() and health(3).get("version") == "2.10.0"); time.sleep(10)
    move(3, NEW); check("node 3 forward again, the network goes on", moving() and health(3).get("version") == "2.10.1"); same("after going back and forward")
    # Requests that no record may be made from
    body = sign("identity", seed=os.urandom(32).hex()); text = json.dumps(body)[:-1]; nest = lambda k: f'{text}, "x": {"[" * k}{"]" * k}}}'
    code = lambda a: (a[0], (a[1].get("error") or {}).get("code") if isinstance(a[1].get("error"), dict) else a[1])
    a = code(ask(2, "/v1/identity/register", nest(55))); check("a body with 56 levels is not refused for its shape", a[0] and a[1] != "body_shape_invalid", a)
    for what, b in (("57 levels", nest(56)), ("20,000 levels", nest(20000)), ("a number too large to hold", f'{text}, "x": 1e400}}')):
        a = code(ask(2, "/v1/identity/register", b)); check(f"a body with {what} is answered with 400 body_shape_invalid", a == (400, "body_shape_invalid"), a)
    for what, name in (("a zero character", "a\u0000b"), ("half a character", "a\ud83d")):
        a = code(ask(1, "/v1/identity/register", {**body, "creator_name": name})); check(f"a name with {what} is answered with 400 creator_name_invalid", a == (400, "creator_name_invalid"), a)
    # A key change and a revocation
    s, tip = person(1); s2, tip2 = person(3); where = lambda t: "/v1/identity/" + urllib.parse.quote(t, safe=""); until(lambda: all(ask(n, where(t))[0] == 200 for n in PORTS for t in (tip, tip2)), 60)
    keep(ask(2, where(tip) + "/keys/rotate", sign("rotation", tip_id=tip, seed=s, new_seed=os.urandom(32).hex(), effective_at=int(time.time() * 1000) + 1500)), 2, "key change")
    keep(ask(2, "/v1/revocations", sign("revocation", tip_id=tip2)), 2, "revocation"); check("a key change and a revocation are accepted", {"key change", "revocation"} <= {x[2] for x in sent}, unsent[-2:])
    check("the revocation is shown on all three nodes", until(lambda: all(data(ask(n, where(tip2))).get("status") == "revoked" for n in PORTS), 60))
    stop.set(); writer.join(30); same("after the refused requests")
    if PG: o = odd_rows(); check("ordinary records stay in their own tables: odd_rows is empty", not any(o.values()), o)
    for n in PORTS: halt(n, signal.SIGKILL)
    for n in PORTS: start(n, NEW)
    check("all three nodes come back after being killed at once", moving(180)); same("after the restart")
    logs = {n: re.sub(r"\x1b\[[0-9;]*m", "", open(f"{RUN}/node{n}.log", errors="replace").read()) for n in PORTS}
    bad = {n: [l[:200] for l in x.splitlines() if "[ERROR" in l or "fail-stop" in l][:3] for n, x in logs.items()}; check("no error line in any node's log", not any(bad.values()), bad)
    if RULE: check("the new commit rule started during the run", rnd(1) > int(RULE) + 10, rnd(1))
    say("requests not accepted while a node was moving:", len(unsent), unsent[:3])
finally:
    stop.set(); sign.p.kill()
    for p in procs.values():
        if p.poll() is None: p.kill()
good = sum(ok for _, ok in checks); say(f"RESULT: {good} of {len(checks)} checks passed, {len(sent)} records, {'Postgres' if PG else 'SQLite'}")
if os.environ.get("GITHUB_STEP_SUMMARY"):
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f: f.write(f"### {good} of {len(checks)} checks passed, {len(sent)} records accepted\n\n" + "\n".join(f"- {'pass' if ok else '**FAIL**'}: {n}" for n, ok in checks) + "\n")
sys.exit(good != len(checks))
