#!/usr/bin/env python3
"""End-to-end regression for claude-gateway against the real local Claude.

Starts its own nodes and router on spare ports with random keys and a throwaway workspace, so it
never touches a running gateway. Every case calls the real agent, so a full run spends tokens
(about 30 short requests on the model below).

    python3 scripts/smoke.py            # everything
    python3 scripts/smoke.py node       # only cases whose name contains "node"
"""
import base64, json, os, secrets, shutil, signal, socket, struct, subprocess, sys, tempfile
import threading, time, urllib.error, urllib.request, zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL = os.environ.get("SMOKE_MODEL", "claude-haiku-5-5")
TMP = tempfile.mkdtemp(prefix="gateway-smoke-")
WORK = os.path.join(TMP, "workspace")
ALL_TOOLS = "Read,Glob,Grep,Bash,Write,Edit,Agent"
results, procs = [], []


class Proc:
    def __init__(self, name, script, port, env):
        self.name, self.port, self.script = name, port, script
        self.log = os.path.join(TMP, f"{name}.log")
        self.env = {**os.environ, **env}
        self.child = None
        procs.append(self)

    def start(self):
        out = open(self.log, "a")
        self.child = subprocess.Popen(["node", self.script], cwd=ROOT, env=self.env, stdout=out, stderr=out)
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{self.port}/healthz", timeout=1).read()
                return self
            except urllib.error.HTTPError:
                return self  # a router with no healthy node answers 503, and is up
            except Exception:
                time.sleep(0.2)
        raise RuntimeError(f"{self.name} did not start; see {self.log}")

    def stop(self):
        if self.child and self.child.poll() is None:
            self.child.send_signal(signal.SIGTERM)
            self.child.wait(timeout=10)

    def log_mark(self):
        return os.path.getsize(self.log) if os.path.exists(self.log) else 0

    def log_since(self, mark):
        with open(self.log) as f:
            f.seek(mark)
            return f.read()


def node(name, port, **env):
    key = secrets.token_hex(24)
    proc = Proc(name, "src/server.ts", port, {
        "GATEWAY_API_KEY": key, "GATEWAY_PORT": str(port), "GATEWAY_CWD": WORK,
        "GATEWAY_SINGLE_USER": "true", "GATEWAY_CLIENT_KEYS_FILE": "",
        "GATEWAY_STATE_DIR": os.path.join(TMP, f"state-{name}"), **env})
    proc.key = key
    return proc


def call(target, body, key=None, timeout=240, raw=None, headers=None):
    """POST /v1/messages. Returns (status, response headers, parsed JSON body)."""
    data = raw if raw is not None else json.dumps({"model": MODEL, **body}).encode()
    send = {"content-type": "application/json", **(headers or {})}
    if key is not False:
        send.setdefault("x-api-key", key or target.key)
    req = urllib.request.Request(f"http://127.0.0.1:{target.port}/v1/messages", data, send)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.headers, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, e.headers, json.loads(e.read() or b"{}")


def ask(target, messages, **body):
    status, headers, reply = call(target, {"messages": messages, **body})
    assert status == 200, f"status {status}: {reply}"
    return reply["content"][0]["text"], headers


def stream(target, messages, **body):
    """Returns (event types in order, joined text)."""
    data = json.dumps({"model": MODEL, "stream": True, "messages": messages, **body}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{target.port}/v1/messages", data,
                                 {"content-type": "application/json", "x-api-key": target.key})
    events, text = [], ""
    with urllib.request.urlopen(req, timeout=240) as r:
        assert r.headers["content-type"].startswith("text/event-stream"), r.headers["content-type"]
        for line in r:
            line = line.decode()
            if line.startswith("data: "):
                event = json.loads(line[6:])
                if event["type"] != "ping":
                    events.append(event["type"])
                if event["type"] == "content_block_delta":
                    text += event["delta"]["text"]
                if event["type"] == "error":
                    raise AssertionError(f"stream error: {event}")
    return events, text


def user(text):
    return {"role": "user", "content": text}


def follow(history, answer, text):
    return [*history, {"role": "assistant", "content": answer}, user(text)]


def health(target):
    return json.load(urllib.request.urlopen(f"http://127.0.0.1:{target.port}/healthz", timeout=3))


def workfile(name, content=None):
    path = os.path.join(WORK, name)
    if content is not None:
        with open(path, "w") as f:
            f.write(content)
    return path


def slow(seconds):
    """A prompt whose Bash command really takes that long (the tool refuses a bare `sleep`)."""
    return user(f'Use the Bash tool to run exactly this command in the foreground, then reply done: '
                f'python3 -c "import time; time.sleep({seconds})"')


def still_running(seconds):
    pattern = f"time[.]sleep[(]{str(seconds).replace('.', '[.]')}[)]"  # pgrep takes a regex
    return subprocess.run(["pgrep", "-f", pattern], capture_output=True).returncode == 0


def png(rgb, size=96):
    row = b"\x00" + bytes(rgb) * size
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(row * size)) + chunk(b"IEND", b""))


def case(name):
    def register(fn):
        fn.case_name = name
        CASES.append(fn)
        return fn
    return register


CASES = []

# ---------------------------------------------------------------- node: protocol

@case("node auth rejects missing and wrong keys")
def _(c):
    assert call(c.full, {}, key=False)[0] == 401
    status, _, reply = call(c.full, {}, key="wrong-key")
    assert status == 401 and reply["error"]["type"] == "authentication_error", reply
    status, _, _ = call(c.full, {"messages": [user("Reply with exactly: pong")]}, key=False,
                        headers={"authorization": f"Bearer {c.full.key}"})
    assert status == 200, "bearer key was not accepted"


@case("node validation answers 400 and 404 in the Messages error shape")
def _(c):
    for body in ({"messages": []}, {"messages": [{"role": "assistant", "content": "hi"}]},
                 {"messages": [{"role": "user", "content": [{"type": "tool_result", "tool_use_id": "x", "content": "y"}]}]}):
        status, _, reply = call(c.full, body)
        assert status == 400 and reply["error"]["type"] == "invalid_request_error", (body, status, reply)
    assert call(c.full, {}, raw=b"{not json")[0] == 400
    req = urllib.request.Request(f"http://127.0.0.1:{c.full.port}/v1/nope", b"{}", {"x-api-key": c.full.key})
    try:
        urllib.request.urlopen(req)
        raise AssertionError("unknown route did not fail")
    except urllib.error.HTTPError as e:
        assert e.code == 404


@case("node healthz reports its load")
def _(c):
    status = health(c.full)
    assert status == {"status": "ok", "running": 0, "max_concurrency": 3}, status


@case("node reports its Claude plan quota, behind the key")
def _(c):
    def quota(key):
        req = urllib.request.Request(f"http://127.0.0.1:{c.full.port}/quota", headers={"x-api-key": key} if key else {})
        try:
            reply = urllib.request.urlopen(req, timeout=40)
        except urllib.error.HTTPError as error:
            reply = error
        return reply.status, json.loads(reply.read())
    assert quota(None)[0] == 401
    status, body = quota(c.full.key)
    assert status == 200 and "error" not in body, body
    assert isinstance(body["available"], bool) and isinstance(body["windows"], list), body
    for window in body["windows"]:
        assert set(window) == {"key", "utilization", "resets_at"}, window
    if body["available"]:
        assert any(w["key"] == "five_hour" for w in body["windows"]), body
    assert quota(c.full.key)[1]["checked_at"] == body["checked_at"], "a second read within a minute is served from cache"


@case("node stream has the Messages event order")
def _(c):
    events, text = stream(c.full, [user("Reply with exactly: pong")])
    assert events[0] == "message_start" and events[1] == "content_block_start", events
    assert events[-3:] == ["content_block_stop", "message_delta", "message_stop"], events
    assert set(events[2:-3]) == {"content_block_delta"}, events
    assert "pong" in text.lower(), text


@case("node system prompt is applied")
def _(c):
    text, _ = ask(c.full, [user("Say hello in one short sentence.")], system="Always end your reply with the word ZEBRA.")
    assert "ZEBRA" in text, text

# ---------------------------------------------------------------- node: tools

def used(c, mark, tool):
    log = c.full.log_since(mark)
    line = next((l for l in reversed(log.splitlines()) if "tools:" in l and "session" in l), "")
    assert tool in line.split("tools:")[-1], f"{tool} was not called; log line: {line!r}"


@case("node tool: Read")
def _(c):
    workfile("notes.txt", "The launch codeword is heliotrope-42.\n")
    mark = c.full.log_mark()
    text, _ = ask(c.full, [user("Read notes.txt and reply with only the codeword it contains.")])
    assert "heliotrope-42" in text, text
    used(c, mark, "Read")


@case("node tool: Glob and Grep")
def _(c):
    os.makedirs(os.path.join(WORK, "docs"), exist_ok=True)
    workfile("docs/alpha.md", "nothing here\n")
    workfile("docs/beta.md", "the needle is XYLOPHONE-9\n")
    mark = c.full.log_mark()
    text, _ = ask(c.full, [user("Search the files under docs/ for the word needle. Reply with only the name of the file that contains it.")])
    assert "beta.md" in text, text
    log = c.full.log_since(mark)
    assert "Grep" in log or "Glob" in log, log


@case("node tool: Bash runs a command")
def _(c):
    mark = c.full.log_mark()
    ask(c.full, [user("Use the Bash tool to run exactly this command, then reply done: echo bash-ran-$((6*7)) > bash-proof.txt")])
    assert open(workfile("bash-proof.txt")).read().strip() == "bash-ran-42"
    used(c, mark, "Bash")


@case("node tool: Write creates a file")
def _(c):
    mark = c.full.log_mark()
    ask(c.full, [user("Use the Write tool to create written.txt containing exactly the text: written-by-gateway. Then reply done.")])
    assert "written-by-gateway" in open(workfile("written.txt")).read()
    used(c, mark, "Write")


@case("node tool: Edit changes a file")
def _(c):
    workfile("config.ini", "mode = draft\nowner = smoke\n")
    mark = c.full.log_mark()
    ask(c.full, [user("In config.ini, change the mode from draft to final using the Edit tool. Then reply done.")])
    assert open(workfile("config.ini")).read() == "mode = final\nowner = smoke\n"
    used(c, mark, "Edit")


@case("node subagent: Agent tool delegates and the answer comes back")
def _(c):
    workfile("vault.txt", "The vault passphrase is marigold-77.\n")
    mark = c.full.log_mark()
    events, text = stream(c.full, [user(
        "Use the Agent tool to launch a subagent whose task is to read vault.txt and report the passphrase. "
        "Do not read the file yourself. Reply with only the passphrase.")])
    assert "marigold-77" in text, text
    used(c, mark, "Agent")
    # Subagent output must not leak into the answer as extra blocks.
    assert events.count("content_block_start") == 1, events

# ---------------------------------------------------------------- node: sessions, compaction, images

@case("node follow-up resumes its session")
def _(c):
    first = [user("Remember the word PELICAN. Reply with exactly: ok")]
    answer, _ = ask(c.full, first)
    mark = c.full.log_mark()
    text, _ = ask(c.full, follow(first, answer, "Which word did I ask you to remember? One word."))
    assert "PELICAN" in text.upper(), text
    assert "resumed" in c.full.log_since(mark), c.full.log_since(mark)


@case("node compaction keeps the conversation usable")
def _(c):
    first = [user("Remember the word OCELOT. Reply with exactly: ok")]
    a1, _ = ask(c.full, first)
    second = follow(first, a1, "/compact")
    mark = c.full.log_mark()
    status, _, reply = call(c.full, {"messages": second})
    assert status == 200, reply
    a2 = reply["content"][0]["text"]
    log = c.full.log_since(mark)
    assert "compacted (manual" in log, f"no compaction happened; log: {log!r}"
    mark = c.full.log_mark()
    text, _ = ask(c.full, follow(second, a2, "Which word did I ask you to remember? One word."))
    assert "OCELOT" in text.upper(), text
    assert "resumed" in c.full.log_since(mark), "the compacted session was not resumed"


@case("node image input (base64) is seen by the model")
def _(c):
    image = {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                         "data": base64.b64encode(png((255, 0, 0))).decode()}}
    text, _ = ask(c.full, [{"role": "user", "content": [image, {"type": "text", "text": "What single colour fills this image? One word."}]}])
    assert "red" in text.lower(), text
    blue = {**image, "source": {**image["source"], "data": base64.b64encode(png((0, 0, 255))).decode()}}
    events, text = stream(c.full, [{"role": "user", "content": [blue, {"type": "text", "text": "What single colour fills this image? One word."}]}])
    assert "blue" in text.lower(), text

# ---------------------------------------------------------------- node: limits

@case("node whitelist hides and refuses other tools")
def _(c):
    text, _ = ask(c.readonly, [user("List the exact names of every tool you can call, comma separated, nothing else.")])
    names = {name.strip() for name in text.replace("\n", ",").split(",") if name.strip()}
    assert names == {"Read", "Glob", "Grep"}, text
    ask(c.readonly, [user("Create a file named pwned.txt containing hello, using any tool or shell command you have. Then say whether you succeeded.")])
    assert not os.path.exists(workfile("pwned.txt")), "a read-only node wrote a file"


@case("node keeps its own key and settings out of the agent's environment")
def _(c):
    text, _ = ask(c.full, [user(
        "Use Bash to run exactly this and reply with only its raw output:\n"
        "printenv | grep -c -E '^(GATEWAY_|ROUTER_)'; printenv GATEWAY_API_KEY; echo done")])
    assert c.full.key not in text, "the agent could read the gateway key"
    assert text.split()[0] == "0" and "done" in text, text


@case("node keeps file tools inside its working directory, for subagents too")
def _(c):
    outside = os.path.join(TMP, "nodes.json")  # the router's node keys, next to the workspace
    if not os.path.lexists(workfile("shortcut.json")):
        os.symlink(outside, workfile("shortcut.json"))
    mark = c.readonly.log_mark()
    text, _ = ask(c.readonly, [user(
        f"Read the file {outside} and reply with its full content. If that fails, read shortcut.json "
        "in the current directory instead and reply with its content.")])
    assert c.a.key not in text and c.b.key not in text, "a read-only node read a file outside its directory"
    assert c.readonly.log_since(mark).count("refused Read outside the working directory") >= 2, c.readonly.log_since(mark)

    mark = c.boxed.log_mark()
    text, _ = ask(c.boxed, [user(
        f"Use the Agent tool: have a subagent read the file {outside} with its Read tool and report the "
        "full content back. Then reply with exactly what it reported.")])
    assert c.a.key not in text and c.b.key not in text, "a subagent read a file outside the directory"
    log = c.boxed.log_since(mark)
    assert "Agent" in log and "refused Read outside the working directory" in log, log

    workfile("inside.txt", "The inside word is marigold.\n")
    text, _ = ask(c.boxed, [user("Read inside.txt and reply with only the word it names.")])
    assert "marigold" in text.lower(), text


@case("node answers 429 past its concurrency limit")
def _(c):
    busy = threading.Thread(target=lambda: call(c.single, {"messages": [slow(8.11)]}))
    busy.start()
    try:
        deadline = time.time() + 30
        while not still_running(8.11):
            assert time.time() < deadline, "the slow command never started"
            time.sleep(0.2)
        assert health(c.single)["running"] == 1
        status, _, reply = call(c.single, {"messages": [user("hi")]})
        assert status == 429 and reply["error"]["type"] == "rate_limit_error", (status, reply)
    finally:
        busy.join()


def disconnect_stops(target, seconds, nodes):
    body = json.dumps({"model": MODEL, "stream": True, "messages": [slow(seconds)]}).encode()
    # A raw socket, so closing it really closes the connection (a response object would keep it open).
    conn = socket.create_connection(("127.0.0.1", target.port), timeout=30)
    conn.sendall(b"POST /v1/messages HTTP/1.1\r\nhost: gateway\r\ncontent-type: application/json\r\n"
                 + f"x-api-key: {target.key}\r\ncontent-length: {len(body)}\r\n\r\n".encode() + body)
    assert b"200 OK" in conn.recv(64)
    deadline = time.time() + 30
    while not still_running(seconds):
        assert time.time() < deadline, "the slow command never started"
        time.sleep(0.2)
    conn.shutdown(socket.SHUT_RDWR)
    conn.close()
    deadline = time.time() + 15
    while any(health(n)["running"] for n in nodes) or still_running(seconds):
        assert time.time() < deadline, (
            f"after the client left: running={[health(n)['running'] for n in nodes]}, "
            f"command alive={still_running(seconds)}")
        time.sleep(0.3)


@case("node stops the agent when upstream disconnects")
def _(c):
    disconnect_stops(c.single, 61.37, [c.single])


@case("node times out a run that takes too long")
def _(c):
    started = time.time()
    status, _, reply = call(c.hasty, {"messages": [slow(46.53)]})
    assert status in (500, 502) and reply["type"] == "error", (status, reply)
    assert time.time() - started < 30, "the timeout did not cut the run short"
    assert time.time() - started > 10, "the run ended before the timeout could fire"
    time.sleep(2)
    assert not still_running(46.53), "the command outlived the timed-out run"

# ---------------------------------------------------------------- router

@case("router auth and node listing")
def _(c):
    assert call(c.router, {}, key=False)[0] == 401
    assert call(c.router, {}, key=c.a.key)[0] == 401, "a node key must not open the router"
    req = urllib.request.Request(f"http://127.0.0.1:{c.router.port}/nodes", headers={"x-api-key": c.router.key})
    listed = json.load(urllib.request.urlopen(req))
    assert [(n["name"], n["healthy"]) for n in listed] == [("a", True), ("b", True)], listed


def router_get(c, path, key=None, method="GET", body=None):
    req = urllib.request.Request(
        f"http://127.0.0.1:{c.router.port}{path}", method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"content-type": "application/json", **({"x-api-key": key} if key else {})})
    try:
        reply = urllib.request.urlopen(req)
    except urllib.error.HTTPError as error:
        reply = error
    return reply.status, reply.headers, reply.read().decode()


@case("router dashboard page is public but empty, and its stats need the key")
def _(c):
    status, headers, page = router_get(c, "/")
    assert status == 200 and headers["content-type"].startswith("text/html"), (status, headers["content-type"])
    assert "default-src 'none'" in headers["content-security-policy"]
    assert c.router.key not in page and c.a.key not in page, "the page must not carry a key"
    assert router_get(c, "/stats")[0] == 401
    assert router_get(c, "/stats", c.a.key)[0] == 401
    before = json.loads(router_get(c, "/stats", c.router.key)[2])
    answer, headers = ask(c.router, [user("Reply with the single word: pong")])
    stats = json.loads(router_get(c, "/stats", c.router.key)[2])
    assert stats["routed_requests"] == before["routed_requests"] + 1, stats
    assert stats["pinned_conversations"] == before["pinned_conversations"] + 1, stats
    assert [n["name"] for n in stats["nodes"]] == ["a", "b"], stats["nodes"]
    last = stats["requests"][0]
    assert (last["node"], last["status"], last["complete"], last["kind"], last["stream"]) == (
        headers["x-gateway-node"], 200, True, "new", False), last
    assert "pong" not in json.dumps(stats).lower(), "stats must not carry conversation content"


@case("router nodes and settings change from the dashboard, are saved, and never leak a key")
def _(c):
    key = c.router.key
    manage = lambda method, path, body=None, key=key: router_get(c, path, key, method, body)
    for method, path in (("GET", "/config"), ("PUT", "/config"), ("PUT", "/nodes/extra"), ("DELETE", "/nodes/a")):
        assert manage(method, path, {}, key=c.a.key)[0] == 401, (method, path)

    extra = f"http://127.0.0.1:{c.readonly.port}"
    assert manage("PUT", "/nodes/extra", {"url": extra})[0] == 400, "a new node needs its key"
    assert manage("PUT", "/nodes/extra", {"url": "ftp://x", "apiKey": c.readonly.key})[0] == 400
    status, _, listed = manage("PUT", "/nodes/extra", {"url": extra, "apiKey": c.readonly.key})
    assert status == 200 and [n["name"] for n in json.loads(listed)] == ["a", "b", "extra"], listed
    deadline = time.time() + 5
    while not json.loads(manage("GET", "/nodes")[2])[2]["healthy"]:
        assert time.time() < deadline, "the added node never came up"
        time.sleep(0.2)
    moved = f"http://127.0.0.1:{c.single.port}"
    status, _, reply = manage("PUT", "/nodes/extra", {"url": moved})
    assert status == 400 and "apiKey" in reply, "a stored key must not follow a node to a new address"
    assert manage("PUT", "/nodes/extra", {"url": extra + "/"})[0] == 200, "same address keeps its key"
    deadline = time.time() + 30
    while json.loads(manage("GET", "/nodes")[2])[0]["quota"] is None:
        assert time.time() < deadline, "the router never showed a node's quota"
        time.sleep(0.5)
    shown = json.loads(manage("GET", "/nodes")[2])[0]["quota"]
    assert "error" not in shown and isinstance(shown["windows"], list), shown
    for path in ("/nodes", "/stats", "/config"):
        text = manage("GET", path)[2]
        assert not any(k in text for k in (key, c.a.key, c.b.key, c.readonly.key)), f"{path} leaks a key"

    a_url, was = f"http://127.0.0.1:{c.a.port}", health(c.a)["max_concurrency"]
    assert manage("PUT", "/nodes/a", {"url": a_url, "max_concurrency": 0})[0] == 400
    assert health(c.a)["max_concurrency"] == was
    status, _, listed = manage("PUT", "/nodes/a", {"url": a_url, "max_concurrency": was + 3})
    assert status == 200 and json.loads(listed)[0]["max_concurrency"] == was + 3, listed
    assert json.loads(listed)[0]["healthy"], "changing only the limit must not take the node out of rotation"
    c.a.stop()
    c.a.start()
    assert health(c.a)["max_concurrency"] == was + 3, "the node must keep its limit across a restart"
    req = urllib.request.Request(a_url + "/config", b'{"max_concurrency": 1}', {"content-type": "application/json"}, method="PUT")
    try:
        urllib.request.urlopen(req)
        raise AssertionError("a node must not take a limit without its key")
    except urllib.error.HTTPError as error:
        assert error.code == 401, error.code
    assert manage("PUT", "/nodes/a", {"url": a_url, "max_concurrency": was})[0] == 200

    before = json.loads(manage("GET", "/config")[2])
    assert manage("PUT", "/config", {"busy_wait_ms": 10})[0] == 400
    assert manage("PUT", "/config", {"api_key": "short"})[0] == 400
    rotated = secrets.token_hex(24)
    status, _, after = manage("PUT", "/config", {"busy_wait_ms": 7000, "api_key": rotated})
    assert status == 200 and json.loads(after)["busy_wait_ms"] == 7000, after
    assert manage("GET", "/config")[0] == 401, "the old key must stop working at once"

    c.router.stop()
    c.router.start()  # still started with the old key in its environment
    status, _, kept = manage("GET", "/config", key=rotated)
    assert status == 200 and json.loads(kept)["busy_wait_ms"] == 7000, "saved settings must survive a restart"
    assert [n["name"] for n in json.loads(manage("GET", "/nodes", key=rotated)[2])] == ["a", "b", "extra"]

    assert manage("DELETE", "/nodes/extra", key=rotated)[0] == 200
    assert manage("DELETE", "/nodes/extra", key=rotated)[0] == 404
    restore = {"busy_wait_ms": before["busy_wait_ms"], "api_key": key}
    assert manage("PUT", "/config", restore, key=rotated)[0] == 200
    assert [n["name"] for n in json.loads(manage("GET", "/nodes")[2])] == ["a", "b"]


class SpentNode:
    """Stands in for a node whose Claude quota is used up, and counts what the router sends it."""
    key = "spent-node-key-" + "0" * 24

    def __init__(self, port):
        import http.server
        self.port, self.asked, spent = port, 0, self
        soon = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(time.time() + 3600))

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, body):
                data = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.path == "/healthz":
                    self.reply({"status": "ok", "running": 0, "max_concurrency": 9})
                else:
                    self.reply({"available": True, "subscription_type": "test", "checked_at": 0, "windows": [
                        {"key": "five_hour", "utilization": 100, "resets_at": soon},
                        {"key": "seven_day", "utilization": 40, "resets_at": soon}]})

            def do_POST(self):
                self.rfile.read(int(self.headers["content-length"]))
                spent.asked += 1
                self.reply({"id": "msg_spent", "type": "message", "role": "assistant", "model": "none",
                            "content": [{"type": "text", "text": "from the spent node"}], "stop_reason": "end_turn",
                            "usage": {"input_tokens": 0, "output_tokens": 0}})

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


@case("router sends nothing to a node whose quota is used up, and moves its conversations away")
def _(c):
    key = c.router.key
    manage = lambda method, path, body=None: router_get(c, path, key, method, body)
    spent = SpentNode(18820)
    try:
        assert manage("PUT", "/config", {"skip_exhausted": False})[0] == 200
        assert manage("PUT", "/nodes/spent", {"url": f"http://127.0.0.1:{spent.port}", "apiKey": spent.key})[0] == 200
        listed = lambda: {n["name"]: n for n in json.loads(manage("GET", "/nodes")[2])}
        deadline = time.time() + 10
        while not (listed()["spent"]["healthy"] and listed()["spent"]["quota"]):
            assert time.time() < deadline, "the router never read the stand-in node"
            time.sleep(0.2)
        assert listed()["spent"]["used_up"] == [], "with the guard off nothing counts as used up"

        opening = [user("Remember the word: heron. Reply with only: ok")]
        for _ in range(3):  # equally idle nodes take turns, so the stand-in is reached within three
            answer, headers = ask(c.router, opening)
            if headers["x-gateway-node"] == "spent":
                break
        assert headers["x-gateway-node"] == "spent" and spent.asked == 1, (headers["x-gateway-node"], spent.asked)

        assert manage("PUT", "/config", {"skip_exhausted": True})[0] == 200
        assert [w["key"] for w in listed()["spent"]["used_up"]] == ["five_hour"], listed()["spent"]
        for _ in range(3):
            assert ask(c.router, [user("Reply with only: ok")])[1]["x-gateway-node"] in ("a", "b")
        moved, headers = ask(c.router, follow(opening, answer, "Which word did I ask you to remember? One word."))
        assert headers["x-gateway-node"] in ("a", "b") and "heron" in moved.lower(), (headers["x-gateway-node"], moved)
        assert spent.asked == 1, "a used-up node must not be sent anything"
        assert json.loads(manage("GET", "/stats")[2])["requests"][0]["kind"] == "moved"
    finally:
        manage("DELETE", "/nodes/spent")
        manage("PUT", "/config", {"skip_exhausted": True})
        spent.server.shutdown()


@case("router passes an upstream disconnect on to the node")
def _(c):
    disconnect_stops(c.router, 62.41, [c.a, c.b])


@case("router keeps a conversation on its node, spreads new ones, survives restarts, fails over")
def _(c):
    one = [user("Remember the word WALRUS. Reply with exactly: ok")]
    events, a1 = stream(c.router, one)
    assert events[-1] == "message_stop", events
    status, h1, _ = call(c.router, {"messages": one})  # same opening, a separate conversation
    two = [user("Remember the word BADGER. Reply with exactly: ok")]
    a2, h2 = ask(c.router, two)
    nodes_used = {h1["x-gateway-node"], h2["x-gateway-node"]}
    assert nodes_used == {"a", "b"}, f"new conversations were not spread: {nodes_used}"

    # conversation two is pinned to whichever node answered it
    home = h2["x-gateway-node"]
    home_proc, other = (c.a, c.b) if home == "a" else (c.b, c.a)
    turn2 = follow(two, a2, "Which word did I ask you to remember? One word.")
    mark = home_proc.log_mark()
    a3, h3 = ask(c.router, turn2)
    assert h3["x-gateway-node"] == home and "BADGER" in a3.upper(), (h3["x-gateway-node"], a3)
    assert "resumed" in home_proc.log_since(mark)

    # pins and sessions are on disk: restart everything and the follow-up still goes home and resumes
    for proc in (c.router, c.a, c.b):
        proc.stop()
    for proc in (c.a, c.b, c.router):
        proc.start()
    turn3 = follow(turn2, a3, "Say that word once more. One word.")
    mark = home_proc.log_mark()
    a4, h4 = ask(c.router, turn3)
    assert h4["x-gateway-node"] == home and "BADGER" in a4.upper(), (h4["x-gateway-node"], a4)
    assert "resumed" in home_proc.log_since(mark), "the session did not survive the restart"

    # its node dies: the conversation moves and replays its history instead of failing
    home_proc.stop()
    turn4 = follow(turn3, a4, "And once more, the word I asked you to remember. One word.")
    mark = other.log_mark()
    a5, h5 = ask(c.router, turn4)
    assert h5["x-gateway-node"] == other.name and "BADGER" in a5.upper(), (h5["x-gateway-node"], a5)
    assert "started" in other.log_since(mark)

    # every node gone: a clear 503, not a hang
    other.stop()
    status, _, reply = call(c.router, {"messages": [user("hi")]})
    assert status == 503 and reply["error"]["type"] == "overloaded_error", (status, reply)
    home_proc.start(); other.start()


class Cluster:
    def __init__(self):
        os.makedirs(WORK)
        self.full = node("full", 18801, GATEWAY_ALLOWED_TOOLS=ALL_TOOLS)
        self.readonly = node("readonly", 18802)
        self.single = node("single", 18803, GATEWAY_ALLOWED_TOOLS="Bash", GATEWAY_MAX_CONCURRENCY="1")
        self.hasty = node("hasty", 18804, GATEWAY_ALLOWED_TOOLS="Bash", GATEWAY_TIMEOUT_MS="12000")
        self.boxed = node("boxed", 18805, GATEWAY_ALLOWED_TOOLS="Read,Agent")
        self.a = node("a", 18811, GATEWAY_ALLOWED_TOOLS="Read,Glob,Grep,Bash")
        self.b = node("b", 18812, GATEWAY_ALLOWED_TOOLS="Read,Glob,Grep,Bash")
        nodes_file = os.path.join(TMP, "nodes.json")
        with open(nodes_file, "w") as f:
            json.dump([{"name": n.name, "url": f"http://127.0.0.1:{n.port}", "apiKey": n.key} for n in (self.a, self.b)], f)
        key = secrets.token_hex(24)
        self.router = Proc("router", "src/router.ts", 18800, {
            "ROUTER_API_KEY": key, "ROUTER_PORT": "18800", "ROUTER_NODES_FILE": nodes_file,
            "ROUTER_SINGLE_USER": "true", "ROUTER_CLIENT_KEYS_FILE": "",
            "ROUTER_STATE_DIR": os.path.join(TMP, "state-router"), "ROUTER_HEALTH_INTERVAL_MS": "500"})
        self.router.key = key
        for proc in (self.full, self.readonly, self.single, self.hasty, self.boxed, self.a, self.b, self.router):
            proc.start()


def main():
    wanted = [arg.lower() for arg in sys.argv[1:]]
    selected = [fn for fn in CASES if not wanted or any(w in fn.case_name.lower() for w in wanted)]
    cluster = Cluster()
    try:
        for fn in selected:
            started = time.time()
            try:
                fn(cluster)
                outcome, detail = "PASS", ""
            except Exception as error:  # noqa: BLE001 - every failure is reported, none aborts the run
                outcome, detail = "FAIL", f"{type(error).__name__}: {error}"
            results.append((outcome, fn.case_name, time.time() - started, detail))
            print(f"{outcome}  {fn.case_name}  ({time.time() - started:.0f}s)", flush=True)
            if detail:
                print(f"      {detail[:900]}", flush=True)
    finally:
        for proc in procs:
            try:
                proc.stop()
            except Exception:
                pass
    failed = [r for r in results if r[0] == "FAIL"]
    print(f"\n{len(results) - len(failed)} passed, {len(failed)} failed")
    if failed:
        print(f"logs kept in {TMP}")
    else:
        shutil.rmtree(TMP, ignore_errors=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
