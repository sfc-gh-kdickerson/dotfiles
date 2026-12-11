"""JSON-RPC / MCP helpers and shared HTTP bits. Stdlib only, py3.9+."""

from __future__ import print_function

import hashlib
import json
import os
import secrets
import sys

from lock import state_dir

TREE_FILES = (
    "host.py",
    "facade.py",
    "protocol.py",
    "tools.py",
    "mac_ui.py",
    "chrome.py",
    "lock.py",
    "lockrun.py",
    "cws-clipaste",
    "playwright_proxy.js",
)


def tree_hash(root):
    digest = hashlib.sha256()
    for name in TREE_FILES:
        path = os.path.join(root, name)
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        with open(path, "rb") as fh:
            digest.update(fh.read())
        digest.update(b"\0")
    return digest.hexdigest()

PROTOCOL_VERSION = "2025-03-26"
SERVER_NAME = "mac-host"
SERVER_VERSION = "0.1.0"
HOST_PORT = 18766
FACADE_PORT = 18765
PLAYWRIGHT_PORT = 18767
PLAYWRIGHT_CDP_PROXY_PORT = 18769
CHROME_CDP_PORT = 9222
PLAYWRIGHT_MCP_VERSION = "0.0.86"
HOST_URL = "http://127.0.0.1:%d" % HOST_PORT

OFFLINE_MESSAGE = (
    "Mac host is not connected. The reverse tunnel is down. "
    "On your laptop run: connect <workspace_id>   (id from `sf ws ls`)"
)


def read_token():
    path = os.path.join(state_dir(), "token")
    try:
        with open(path, "r") as fh:
            token = fh.read().strip()
    except OSError:
        return None
    return token or None


def ensure_token():
    path = os.path.join(state_dir(), "token")
    token = read_token()
    if token:
        return token
    token = secrets.token_hex(32)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        fh.write(token + "\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return token


def bearer_ok(header_value, token):
    if not token or not header_value:
        return False
    prefix = "Bearer "
    if not header_value.startswith(prefix):
        return False
    return header_value[len(prefix) :].strip() == token


def json_rpc_result(req_id, result):
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def json_rpc_error(req_id, code, message):
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": code, "message": message},
    }


def mcp_text_result(text, is_error=False):
    payload = {"content": [{"type": "text", "text": text}]}
    if is_error:
        payload["isError"] = True
    return payload


def mcp_image_result(data, mime_type, metadata=None, extracted_text=None):
    content = [{"type": "image", "data": data, "mimeType": mime_type}]
    if metadata is not None:
        content.append({"type": "text", "text": json.dumps(metadata, indent=2, default=str)})
    if extracted_text is not None:
        text = extracted_text or "(no text recognized)"
        content.append({"type": "text", "text": "OCR text:\n%s" % text})
    return {"content": content}


def mcp_initialize_result():
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": {"tools": {"listChanged": False}},
        "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
    }


def handle_mcp_request(message, tools, call_tool):
    """Dispatch one JSON-RPC MCP message. Returns a response dict or None."""
    if not isinstance(message, dict):
        return json_rpc_error(None, -32600, "invalid request")
    method = message.get("method")
    req_id = message.get("id")
    params = message.get("params") or {}

    if method is None:
        return json_rpc_error(req_id, -32600, "missing method")

    # Notifications have no id and get no response.
    is_notification = "id" not in message

    if method == "initialize":
        return json_rpc_result(req_id, mcp_initialize_result())
    if method == "notifications/initialized":
        return None
    if method == "ping":
        if is_notification:
            return None
        return json_rpc_result(req_id, {})
    if method == "tools/list":
        return json_rpc_result(req_id, {"tools": tools})
    if method == "tools/call":
        name = params.get("name")
        arguments = params.get("arguments") or {}
        try:
            result = call_tool(name, arguments)
        except Exception as exc:
            result = mcp_text_result("%s: %s" % (type(exc).__name__, exc), is_error=True)
        return json_rpc_result(req_id, result)

    if is_notification:
        return None
    return json_rpc_error(req_id, -32601, "method not found: %s" % method)


def encode_sse(payload):
    return ("event: message\ndata: %s\n\n" % json.dumps(payload)).encode("utf-8")


def wants_sse(accept_header):
    if not accept_header:
        return False
    return "text/event-stream" in accept_header and "application/json" not in accept_header


def write_json(handler, status, payload, extra_headers=None):
    body = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    if extra_headers:
        for key, value in extra_headers:
            handler.send_header(key, value)
    handler.end_headers()
    handler.wfile.write(body)


def write_bytes(handler, status, body, content_type):
    body = body or b""
    handler.send_response(status)
    if content_type:
        handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    if body:
        handler.wfile.write(body)


def read_body(handler):
    length = int(handler.headers.get("Content-Length") or "0")
    if length <= 0:
        return b""
    return handler.rfile.read(length)


def daemonize(log_path):
    if os.fork() > 0:
        os._exit(0)
    os.setsid()
    if os.fork() > 0:
        os._exit(0)
    os.chdir("/")
    os.umask(0o022)
    log_path = os.path.abspath(log_path)
    os.makedirs(os.path.dirname(log_path), exist_ok=True)
    log_fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    os.dup2(log_fd, 1)
    os.dup2(log_fd, 2)
    devnull = os.open(os.devnull, os.O_RDONLY)
    os.dup2(devnull, 0)
    if log_fd > 2:
        os.close(log_fd)
    if devnull > 2:
        os.close(devnull)


def eprint(*args):
    print(*args, file=sys.stderr)


def upsert_cursor_mcps(mcp_path, pi_mcp_path, facade_url, playwright_url, token):
    """Import Pi's user servers and configure the CWS bridge for Cursor."""
    os.makedirs(os.path.dirname(mcp_path), exist_ok=True)
    data = {}
    if os.path.exists(mcp_path):
        with open(mcp_path, "r") as fh:
            raw = fh.read().strip()
        if raw:
            data = json.loads(raw)
    if not isinstance(data, dict):
        data = {}
    servers = data.get("mcpServers")
    if not isinstance(servers, dict):
        servers = {}
    if os.path.isfile(pi_mcp_path):
        with open(pi_mcp_path) as fh:
            pi_servers = json.load(fh).get("mcpServers", {})
        for name, entry in pi_servers.items():
            if entry.get("enabled") is False or entry.get("exposure") == "hidden":
                servers.pop(name, None)
            else:
                servers[name] = entry
    servers["mac-host"] = {
        "url": facade_url,
        "headers": {"Authorization": "Bearer %s" % token},
    }
    servers["playwright"] = {"url": playwright_url}
    data["mcpServers"] = servers
    tmp = mcp_path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\n")
    os.replace(tmp, mcp_path)
    return mcp_path


def _toml_string(value):
    return '"%s"' % (
        value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
    )


def _toml_table_keys(inner):
    inner = inner.strip()
    if inner.startswith("[") and inner.endswith("]"):
        inner = inner[1:-1].strip()
    keys = []
    i = 0
    n = len(inner)
    while i < n:
        while i < n and inner[i].isspace():
            i += 1
        if i >= n:
            break
        if inner[i] in "\"'":
            quote = inner[i]
            i += 1
            buf = []
            while i < n:
                ch = inner[i]
                if ch == "\\" and i + 1 < n:
                    buf.append(inner[i + 1])
                    i += 2
                    continue
                if ch == quote:
                    i += 1
                    break
                buf.append(ch)
                i += 1
            keys.append("".join(buf))
        else:
            j = i
            while j < n and inner[j] != ".":
                j += 1
            keys.append(inner[i:j].strip())
            i = j
        while i < n and inner[i].isspace():
            i += 1
        if i < n and inner[i] == ".":
            i += 1
    return [key for key in keys if key]


def _is_mcp_server_table(inner, server_name):
    keys = _toml_table_keys(inner)
    return len(keys) >= 2 and keys[0] == "mcp_servers" and keys[1] == server_name


def _is_mac_host_mcp_table(inner):
    return _is_mcp_server_table(inner, "mac-host")


def _strip_toml_tables(text, predicate):
    out = []
    skipping = False
    for line in text.splitlines(True):
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            skipping = predicate(stripped[1:-1])
        if not skipping:
            out.append(line)
    return "".join(out)


def _upsert_codex_mcp_section(config_path, server_name, section):
    os.makedirs(os.path.dirname(config_path), exist_ok=True)
    text = ""
    if os.path.exists(config_path):
        with open(config_path, "r") as fh:
            text = fh.read()
    text = _strip_toml_tables(
        text, lambda inner: _is_mcp_server_table(inner, server_name)
    ).rstrip()
    if text:
        text += "\n\n"
    text += section
    tmp = config_path + ".tmp"
    with open(tmp, "w") as fh:
        fh.write(text)
    os.replace(tmp, config_path)
    return config_path


def _codex_mac_host_section(url, token):
    return (
        "[mcp_servers.mac-host]\n"
        "url = %s\n"
        "\n"
        "[mcp_servers.mac-host.http_headers]\n"
        "Authorization = %s\n"
    ) % (_toml_string(url), _toml_string("Bearer %s" % token))


def _codex_playwright_section(url):
    return (
        "[mcp_servers.playwright]\n"
        "url = %s\n"
    ) % (_toml_string(url),)


def upsert_codex_mac_host_mcp(config_path, url, token):
    """Merge mac-host into a Codex user-level config.toml. Leave other keys alone."""
    return _upsert_codex_mcp_section(
        config_path, "mac-host", _codex_mac_host_section(url, token)
    )


def upsert_codex_playwright_mcp(config_path, url):
    """Merge playwright into a Codex user-level config.toml. Leave other keys alone."""
    return _upsert_codex_mcp_section(
        config_path, "playwright", _codex_playwright_section(url)
    )


def _cli(argv):
    if len(argv) >= 2 and argv[1] == "upsert-mcp":
        token = read_token()
        if not token:
            eprint("missing token")
            sys.exit(1)
        facade_url = "http://127.0.0.1:%d/mcp" % FACADE_PORT
        playwright_url = "http://127.0.0.1:%d/mcp" % PLAYWRIGHT_PORT
        cursor_path = os.path.expanduser("~/.cursor/mcp.json")
        pi_dir = os.environ.get("PI_CODING_AGENT_DIR") or os.path.expanduser("~/.pi/agent")
        pi_mcp_path = os.path.join(pi_dir, "mcp.json")
        codex_path = os.path.expanduser("~/.codex/config.toml")
        print(upsert_cursor_mcps(cursor_path, pi_mcp_path, facade_url, playwright_url, token))
        print(upsert_codex_mac_host_mcp(codex_path, facade_url, token))
        upsert_codex_playwright_mcp(codex_path, playwright_url)
        return
    eprint("usage: protocol.py upsert-mcp")
    sys.exit(2)


if __name__ == "__main__":
    _cli(sys.argv)
