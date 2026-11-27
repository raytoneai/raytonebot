#!/usr/bin/env python3
"""Deploy RaytoneBot to an AgentSphere sandbox (E2B fork; needs the 1.x SDK: pip install 'e2b<2').

Usage (from the project root):
  E2B_DOMAIN=agentsphere.run E2B_API_KEY=... [DEEPSEEK_API_KEY=...] [TAVILY_API_KEY=...] \
    ~/.venvs/agentsphere/bin/python scripts/agentsphere/deploy.py [--sandbox ID] [--timeout 86400] [--skip-build]

What it does: build locally, upload the app (never node_modules, .agentsphere or .env files),
`npm ci` only when the lockfile changed, write ~/.raytonebot/env (mode 600) inside the sandbox,
restart the protected preview under a bounded supervisor, and check authenticated health.

Credentials come only from this machine's environment and the untracked .agentsphere/ folder;
nothing secret is printed. The E2B team key never enters the sandbox.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import fnmatch
import os
import shlex
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BROWSERS_DIR = "/opt/pw-browsers"
STATE_DIR = ROOT / ".agentsphere"
APP_DIR = "/home/user/raytonebot"
CONFIG_DIR = "/home/user/.raytonebot"
WORKSPACE_ROOT = "/home/user/workspace"
PORT = 5188
# Official fd 10.3.0 release asset digest; Ubuntu's 8.3 lacks Pi's --no-require-git.
FD_ARCHIVE = "fd-v10.3.0-x86_64-unknown-linux-gnu"
FD_SHA256 = "c3c2bc79f838e780173fc8f18b337ec273e7ba17c7ff8f551be29fc3c19b7916"
UPLOAD = ["dist", "src", "scripts", "vendor", "public", "docs", "README.md", "AGENTS.md", "index.html", "package.json",
          "package-lock.json", "tsconfig.json", "tsconfig.control.json", "vite.config.ts", "LICENSE", "THIRD_PARTY_NOTICES.md"]


def fail(message: str) -> None:
    print(f"FAIL: {message}", file=sys.stderr)
    sys.exit(1)


def load_json(name: str) -> dict:
    path = STATE_DIR / name
    return json.loads(path.read_text()) if path.exists() else {}


def resolve_password_login(access: dict) -> bool:
    if "passwordLogin" not in access:
        return False
    value = access["passwordLogin"]
    if not isinstance(value, bool):
        raise ValueError("invalid passwordLogin in access.json; expected a boolean")
    if value and not access.get("handoffSecret"):
        raise ValueError("password login requires handoffSecret in access.json")
    return value


def resolve_browser_mode(explicit: str | None, deployment: dict, sandbox_id: str, previous: dict) -> str:
    if explicit is not None:
        if explicit not in ("headed", "headless"):
            raise ValueError("invalid explicit browser mode; use headed or headless")
        return explicit
    if deployment.get("sandboxId") == sandbox_id and "browserMode" in deployment:
        mode = deployment["browserMode"]
        if mode not in ("headed", "headless"):
            raise ValueError("invalid browserMode in deployment.json; use --headed-browser or --headless-browser to replace it")
        return mode
    if "RAYTONEBOT_BROWSER_HEADED" in previous:
        value = previous["RAYTONEBOT_BROWSER_HEADED"]
        if value not in ("0", "1"):
            raise ValueError("invalid RAYTONEBOT_BROWSER_HEADED in sandbox env; use an explicit browser mode")
        return "headed" if value == "1" else "headless"
    return "headless"


def read_previous_env(sandbox) -> dict:
    # Read before stopping the service or replacing env; stdout can contain credentials.
    existing = run(sandbox, f"if [ -e {CONFIG_DIR}/env ]; then cat {CONFIG_DIR}/env; fi", check=False)
    if existing.exit_code:
        fail("cannot read existing sandbox env; refusing to guess browser mode or overwrite credentials")
    previous = {}
    for line in existing.stdout.splitlines():
        name, sep, value = line.partition("=")
        if sep:
            try:
                parsed = shlex.split(value)
            except ValueError:
                fail("cannot parse existing sandbox env (contents withheld)")
            if len(parsed) > 1:
                fail("cannot parse existing sandbox env (contents withheld)")
            previous[name] = parsed[0] if parsed else ""
    return previous


def save_deployment(deployment: dict) -> None:
    path = STATE_DIR / "deployment.json"
    temporary = path.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(deployment, indent=2))
    temporary.replace(path)


def remember_browser_mode(deployment: dict, sandbox_id: str, mode: str) -> dict:
    mode = resolve_browser_mode(mode, {}, sandbox_id, {})
    remembered = dict(deployment) if deployment.get("sandboxId") == sandbox_id else {}
    remembered.update({"sandboxId": sandbox_id, "browserMode": mode})
    # Only browser configuration is applied here. Success metadata stays at its last verified value.
    save_deployment(remembered)
    return remembered


def package() -> bytes:
    # A filename denylist cannot identify every private file. Only Git-tracked sources and
    # generated dist are deployable; untracked work must be added to Git before deployment.
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--cached"], cwd=ROOT).split(b"\0")
    allowed = set(UPLOAD)
    private = (".env", ".env.*", ".ssh", ".aws", ".kube", ".npmrc", "*.pem", "*.key",
               "*.p12", "*.pfx", "id_rsa", "id_ed25519", "node_modules")
    def safe(info: tarfile.TarInfo) -> tarfile.TarInfo | None:
        if any(fnmatch.fnmatchcase(part, pattern) for part in Path(info.name).parts for pattern in private):
            return None
        if not (info.isfile() or info.isdir()):
            raise ValueError("release must contain only regular files and directories")
        return info
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as tar:
        for raw in tracked:
            if not raw:
                continue
            entry = os.fsdecode(raw)
            path = ROOT / entry
            if Path(entry).parts[0] != "dist" and Path(entry).parts[0] in allowed and (path.exists() or path.is_symlink()):
                tar.add(path, arcname=entry, recursive=False, filter=safe)
        if (ROOT / "dist").is_dir():
            tar.add(ROOT / "dist", arcname="dist", filter=safe)
    # The manifest describes archived bytes, not files read again after packaging.
    # JSON field order/separators and UTF-16 path ordering match observer-manifest.mjs.
    files = []
    output = io.BytesIO()
    buffer.seek(0)
    with tarfile.open(fileobj=buffer, mode="r:") as source, tarfile.open(fileobj=output, mode="w:gz") as target:
        for entry in source:
            contents = source.extractfile(entry).read() if entry.isfile() else None
            target.addfile(entry, io.BytesIO(contents) if contents is not None else None)
            if contents is not None:
                files.append({"path": entry.name, "hash": hashlib.sha256(contents).hexdigest(), "bytes": len(contents)})
        files.sort(key=lambda entry: entry["path"].encode("utf-16-be"))
        canonical = json.dumps(files, ensure_ascii=False, separators=(",", ":")).encode()
        try:
            revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, stderr=subprocess.DEVNULL).decode().strip()
            if len(revision) != 40 or any(char not in "0123456789abcdef" for char in revision):
                revision = None
            dirty = bool(subprocess.check_output(["git", "status", "--porcelain", "--untracked-files=no"], cwd=ROOT, stderr=subprocess.DEVNULL).strip())
        except (OSError, subprocess.CalledProcessError):
            revision, dirty = None, None
        manifest = {"schemaVersion": 1, "gitRevision": revision, "dirty": dirty,
                    "buildId": f"agentsphere:{datetime.now(timezone.utc).isoformat()}",
                    "files": files, "manifestHash": hashlib.sha256(canonical).hexdigest()}
        payload = json.dumps(manifest, ensure_ascii=False, separators=(",", ":")).encode()
        entry = tarfile.TarInfo("OBSERVER-BUILD.json")
        entry.size, entry.mode = len(payload), 0o644
        target.addfile(entry, io.BytesIO(payload))
    return output.getvalue()


def run(sandbox, command: str, timeout: int = 120, check: bool = True):
    from e2b.sandbox.commands.command_handle import CommandExitException
    try:
        result = sandbox.commands.run(command, timeout=timeout)
    except CommandExitException as error:  # the SDK raises on any non-zero exit
        result = error
    if check and result.exit_code != 0:
        fail(f"remote command failed ({result.exit_code}): {command.split(';')[0][:80]}\n{result.stderr[-800:]}")
    return result


def http(url: str, password: str | None, extra: dict | None = None, *, control_session=False) -> tuple[int, bytes]:
    headers = dict(extra or {})
    if password is not None:
        headers["Authorization"] = "Basic " + base64.b64encode(f"raytonebot:{password}".encode()).decode()
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *_args, **_kwargs):
            return None
    opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPCookieProcessor())
    try:
        if control_session:
            parsed = urllib.parse.urlsplit(url)
            exchange = urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, "/__agentcanvas/pi/auth/exchange", "", ""))
            request = urllib.request.Request(exchange, data=b"{}", headers={**headers, "Content-Type": "application/json"}, method="POST")
            with opener.open(request, timeout=20) as response:
                receipt = json.loads(response.read())
                if response.status != 200 or receipt.get("authenticated") is not True:
                    return 401, b"Control session required"
        request = urllib.request.Request(url, headers=headers)
        with opener.open(request, timeout=20) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        with error:
            return error.code, error.read()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--sandbox", help="sandbox id (default: .agentsphere/deployment.json)")
    parser.add_argument("--timeout", type=int, default=0, help="also extend the sandbox lifetime (seconds)")
    parser.add_argument("--skip-build", action="store_true")
    browser = parser.add_mutually_exclusive_group()
    browser.add_argument("--headed-browser", dest="browser_mode", action="store_const", const="headed",
                         help="use full Chromium with a private Xvfb display; remembered for this sandbox")
    browser.add_argument("--headless-browser", dest="browser_mode", action="store_const", const="headless",
                         help="use Chromium headless shell; override this sandbox's remembered mode")
    parser.add_argument("--state-dir", type=Path, default=STATE_DIR, help="separate access/deployment state for an isolated instance")
    return parser.parse_args(argv)


def main() -> None:
    global STATE_DIR
    args = parse_args()
    STATE_DIR = args.state_dir.resolve()
    STATE_DIR.mkdir(parents=True, exist_ok=True)

    if os.environ.get("E2B_DOMAIN") != "agentsphere.run":
        fail("set E2B_DOMAIN=agentsphere.run (otherwise the SDK talks to e2b.dev)")
    if not os.environ.get("E2B_API_KEY"):
        fail("set E2B_API_KEY")
    from e2b import Sandbox  # imported late so --help works without the SDK

    deployment = load_json("deployment.json")
    access = load_json("access.json")
    sandbox_id = args.sandbox or deployment.get("sandboxId")
    password = access.get("password")
    if not sandbox_id:
        fail("no sandbox id; pass --sandbox")
    if not password or len(password) < 24:
        fail(".agentsphere/access.json must hold the access password (24+ characters)")
    try:
        password_login = resolve_password_login(access)
    except ValueError as error:
        fail(str(error))
    origin = f"https://{PORT}-{sandbox_id}.agentsphere.run"

    if not args.skip_build:
        print("build: npm run build")
        subprocess.run(["npm", "run", "build"], cwd=ROOT, check=True, stdout=subprocess.DEVNULL)

    sandbox = Sandbox.connect(sandbox_id)
    previous = read_previous_env(sandbox)
    try:
        browser_mode = resolve_browser_mode(args.browser_mode, deployment, sandbox_id, previous)
    except ValueError as error:
        fail(str(error))
    headed_browser = browser_mode == "headed"
    if args.timeout:
        sandbox.set_timeout(args.timeout)
    bundle = package()
    lock_hash = hashlib.sha256((ROOT / "package-lock.json").read_bytes()).hexdigest()
    print(f"upload: {len(bundle) // 1024} KB to {sandbox_id}")
    upload_path = f"/home/user/.rtb-upload-{int(time.time())}.tgz"
    sandbox.files.write(upload_path, bundle)

    previous_lock = run(sandbox, f"cat {CONFIG_DIR}/lock.sha256 2>/dev/null || true", check=False).stdout.strip()
    run(sandbox, " && ".join([
        "rm -rf /home/user/.rtb-stage && mkdir -p /home/user/.rtb-stage",
        f"tar xzf {upload_path} -C /home/user/.rtb-stage",
        # Stop the supervisor too: otherwise it restarts against a half-replaced app.
        "sudo -n python3 /home/user/.rtb-stage/scripts/agentsphere/backup_data.py stop",
        f"sudo -n mkdir -p {APP_DIR}",
        f"sudo -n chown -R user:user {APP_DIR}",
        f"find {APP_DIR} -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {{}} +",
        f"cp -a /home/user/.rtb-stage/. {APP_DIR}/",
        f"rm -rf /home/user/.rtb-stage {upload_path}",
    ]))
    if previous_lock != lock_hash:
        print("deps: npm ci (lockfile changed)")
        run(sandbox, f"cd {APP_DIR} && npm ci --no-audit --no-fund", timeout=600)
    else:
        print("deps: unchanged, npm ci skipped")

    # Pi's grep/find must not download executables through the agent's restricted network.
    if run(sandbox, "command -v rg >/dev/null && (command -v fd >/dev/null || command -v fdfind >/dev/null) && command -v setfacl >/dev/null && command -v getfacl >/dev/null", check=False).exit_code:
        run(sandbox, "sudo -n apt-get update && sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ripgrep fd-find acl", timeout=300)
    if run(sandbox, "command -v fd >/dev/null", check=False).exit_code:
        run(sandbox, "sudo -n ln -s /usr/bin/fdfind /usr/local/bin/fd")
    if "--no-require-git" not in run(sandbox, "fd --help").stdout:
        with urllib.request.urlopen(f"https://github.com/sharkdp/fd/releases/download/v10.3.0/{FD_ARCHIVE}.tar.gz", timeout=60) as response:
            archive = response.read()
        if hashlib.sha256(archive).hexdigest() != FD_SHA256:
            fail("fd release checksum mismatch")
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as bundle:
            binary = bundle.extractfile(f"{FD_ARCHIVE}/fd").read()
        uploaded_fd = f"/home/user/.rtb-fd-{uuid.uuid4().hex}"
        sandbox.files.write(uploaded_fd, binary)
        try:
            run(sandbox, f"sudo -n install -m 755 {uploaded_fd} /usr/local/bin/fd")
        finally:
            run(sandbox, f"rm -f {uploaded_fd}")
        if "--no-require-git" not in run(sandbox, "fd --help").stdout:
            fail("fd version does not support the Pi find tool")

    # Both builds match the pinned Playwright; mode is remembered per sandbox, never globally.
    browser_name = "chromium" if headed_browser else "chromium-headless-shell"
    revision = run(sandbox, f"node -p \"require('{APP_DIR}/node_modules/playwright-core/browsers.json').browsers"
                            f".find(b => b.name === '{browser_name}').revision\"").stdout.strip()
    shell = (f"{BROWSERS_DIR}/chromium-{revision}/chrome-linux64/chrome" if headed_browser else
             f"{BROWSERS_DIR}/chromium_headless_shell-{revision}/chrome-headless-shell-linux64/chrome-headless-shell")
    if run(sandbox, f"test -x {shell}", check=False).exit_code:
        print(f"browser: installing {browser_name} {revision}")
        no_shell = " --no-shell" if headed_browser else ""
        run(sandbox, f"cd {APP_DIR} && sudo -n env PLAYWRIGHT_BROWSERS_PATH={BROWSERS_DIR} npx playwright-core install --with-deps{no_shell} {browser_name}"
                     f" && sudo -n chmod -R a+rX {BROWSERS_DIR}", timeout=900)
    if headed_browser:
        run(sandbox, "command -v Xvfb && command -v xauth || (sudo -n apt-get update -qq && sudo -n apt-get install -y xvfb xauth)", timeout=300)
    run(sandbox, f"test -x {shell}")
    print(f"browser: {browser_name} {revision}" + (" with Xvfb" if headed_browser else ""))

    binaries = {name: run(sandbox, f"command -v {name}").stdout.strip() for name in ("node", "claude", "codex")}
    setup = ["sudo", "-n", "python3", f"{APP_DIR}/scripts/agentsphere/setup_isolation.py",
             "--app-dir", APP_DIR, "--workspace-root", WORKSPACE_ROOT, "--config-dir", CONFIG_DIR,
             "--port", "5190"]
    for name, binary in binaries.items():
        setup.extend([f"--{name}-bin", binary])
    run(sandbox, shlex.join(setup))
    print("isolation: native boundary verified")

    # Env file inside the bot-only ~/.raytonebot directory.
    env = {
        "RAYTONEBOT_PUBLIC_ORIGIN": origin,
        "RAYTONEBOT_PASSWORD": password,
        "RAYTONEBOT_SANDBOX": "1",
        "RAYTONEBOT_WORKSPACE_ROOT": WORKSPACE_ROOT,
        "PI_CODING_AGENT_DIR": f"{CONFIG_DIR}/pi",
        "RAYTONEBOT_AGENT_USER": "raytone-agent",
        "RAYTONEBOT_AGENT_HOME": "/home/raytone-agent",
        "RAYTONEBOT_GATEWAY_PORT": "5190",
        "RAYTONEBOT_ISOLATION_READY": "1",
        "RAYTONEBOT_BROWSER_PATH": shell,
        "RAYTONEBOT_BROWSER_HEADED": "1" if headed_browser else "0",
    }
    # DSH isolation is opt-in; keep an explicit existing setting across redeploys.
    dsh_isolated = os.environ.get("RAYTONEBOT_DSH_ISOLATED", previous.get("RAYTONEBOT_DSH_ISOLATED"))
    if dsh_isolated in ("0", "1"):
        env["RAYTONEBOT_DSH_ISOLATED"] = dsh_isolated
    # Entering from the welcome page (ADR-041): the control service keeps this bot's handoff secret
    # in the same state directory; without it the bot keeps Basic Auth only.
    handoff_secret = access.get("handoffSecret")
    if handoff_secret:
        env["RAYTONEBOT_HANDOFF_SECRET"] = handoff_secret
        if access.get("controlOrigin"):
            env["RAYTONEBOT_CONTROL_ORIGIN"] = access["controlOrigin"]
    if password_login:
        env["RAYTONEBOT_PASSWORD_LOGIN"] = "1"
    # Model keys: a value in this machine's environment wins; otherwise keep the sandbox's current
    # one, so a redeploy from a shell without the key does not silently disable the models.
    # TAVILY_API_KEY backs web_search; the bot uses it, agents never see it (ADR-034).
    for key in ("DEEPSEEK_API_KEY", "TAVILY_API_KEY", "RAYTONEBOT_CREDENTIAL_MASTER_KEY"):
        if os.environ.get(key):
            env[key] = os.environ[key]
        elif previous.get(key):
            env[key] = previous[key]
    env_text = "".join(f"{key}={shlex.quote(value)}\n" for key, value in env.items())
    run(sandbox, f"mkdir -p {CONFIG_DIR}/pi && chmod 700 {CONFIG_DIR}")
    sandbox.files.write(f"{CONFIG_DIR}/env", env_text)
    run(sandbox, " && ".join([
        f"chmod 600 {CONFIG_DIR}/env",
        f"echo {lock_hash} > {CONFIG_DIR}/lock.sha256",
        # The pre-layout deployment kept its env file in $HOME, outside the protected directory.
        "rm -f /home/user/.raytonebot.env",
        f"mkdir -p {WORKSPACE_ROOT}",
    ]))
    deployment = remember_browser_mode(deployment, sandbox_id, browser_mode)
    print(f"env: written ({', '.join(sorted(env))})")

    # Fully detached: the SDK must not clean up the supervisor with its command session.
    start = (f"set -a; . {CONFIG_DIR}/env; set +a; cd {APP_DIR}; "
             "setsid nohup python3 scripts/supervisor.py > /dev/null 2>&1 < /dev/null &")
    run(sandbox, f"bash -c {shlex.quote(start)}")
    pid = ""
    for _ in range(30):
        time.sleep(1)
        listening = run(sandbox, f"ss -ltnp 2>/dev/null | grep ':{PORT} ' || true", check=False).stdout
        pid = run(sandbox, "pgrep -f 'scripts/[s]upervisor.py' | head -1", check=False).stdout.strip()
        if listening and pid:
            break
    if not pid:
        log = run(sandbox, f"tail -20 {CONFIG_DIR}/logs/supervisor.jsonl", check=False).stdout
        fail(f"server did not start\n{log}")
    print(f"start: pid {pid}")

    checks: list[str] = []

    def expect(name: str, condition: bool) -> None:
        checks.append(name)
        if not condition:
            fail(f"check failed: {name}")

    status, body = http(f"{origin}/", password)
    expect("authenticated page", status == 200 and b"RaytoneBot" in body)
    expect("unauthenticated page blocked", http(f"{origin}/", None)[0] == 401)
    expect("wrong password blocked", http(f"{origin}/", "x" * 24)[0] == 401)
    status, body = http(f"{origin}/__agentcanvas/pi/health", password)
    expect("application health", status == 200 and json.loads(body).get("status") == "ok")
    expect("unauthenticated health blocked", http(f"{origin}/__agentcanvas/pi/health", None)[0] == 401)
    if handoff_secret:
        expect("handoff without token blocked", http(f"{origin}/__raytone/handoff", None)[0] == 401)
    if password_login:
        status, body = http(f"{origin}/__raytone/login", None)
        expect("password login page", status == 200 and b'type="password"' in body and b'action="/__raytone/login"' in body)
    status, body = http(f"{origin}/__agentcanvas/pi/state", password, control_session=True)
    expect("Pi state", status == 200)
    state = json.loads(body)
    expect("sandbox mode", state.get("sandboxed") is True)
    expect("per-role workspaces", state.get("workspace", {}).get("shared") == f"{WORKSPACE_ROOT}/shared")
    harnesses = {entry["id"]: entry for entry in state.get("harnesses", [])}
    expect("foreign origin blocked", http(f"{origin}/__agentcanvas/pi/state", password, {"Origin": "https://attacker.example"}, control_session=True)[0] == 403)

    info = sandbox.get_info()
    deployment.pop("processId", None)
    deployment.update({
        "sandboxId": sandbox_id,
        "url": origin,
        "supervisorPid": int(pid),
        "expiresAt": info.end_at.isoformat() if hasattr(info.end_at, "isoformat") else str(info.end_at),
        "deployedAt": datetime.now(timezone.utc).isoformat(),
    })
    save_deployment(deployment)
    (STATE_DIR / "verification.json").write_text(json.dumps({
        "checks": checks,
        "harnesses": {key: {"available": value.get("available"), "version": value.get("version")} for key, value in harnesses.items()},
        "workspace": state.get("workspace"),
        "defaultPermissionMode": state.get("defaultPermissionMode"),
        "verifiedAt": deployment["deployedAt"],
    }, indent=2))
    print("checks: " + "; ".join(checks))
    for key, value in harnesses.items():
        print(f"harness {key}: {'available ' + str(value.get('version') or '') if value.get('available') else 'unavailable'}")
    print(f"url: {origin}  (expires {deployment['expiresAt']})")


if __name__ == "__main__":
    main()
