import json
import os
import tempfile
import unittest

import protocol


class TomlTableKeysTests(unittest.TestCase):
    def test_bare_and_quoted_keys(self):
        self.assertEqual(
            protocol._toml_table_keys("mcp_servers.mac-host.http_headers"),
            ["mcp_servers", "mac-host", "http_headers"],
        )
        self.assertEqual(
            protocol._toml_table_keys('mcp_servers."mac-host"'),
            ["mcp_servers", "mac-host"],
        )
        self.assertEqual(
            protocol._toml_table_keys('["mcp_servers"."mac-host"]'),
            ["mcp_servers", "mac-host"],
        )

    def test_does_not_match_similar_server_names(self):
        self.assertFalse(
            protocol._is_mac_host_mcp_table("mcp_servers.mac-host-backup")
        )
        self.assertTrue(protocol._is_mac_host_mcp_table("mcp_servers.mac-host"))
        self.assertTrue(
            protocol._is_mac_host_mcp_table("mcp_servers.mac-host.http_headers")
        )
        self.assertTrue(
            protocol._is_mcp_server_table("mcp_servers.playwright", "playwright")
        )
        self.assertFalse(
            protocol._is_mcp_server_table("mcp_servers.playwright-old", "playwright")
        )


class CursorUpsertTests(unittest.TestCase):
    def test_imports_pi_servers_and_upserts_the_bridge(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "cursor.json")
            pi_path = os.path.join(tmp, "pi.json")
            cursor_only = {"url": "https://cursor-only"}
            shared = {"command": "server", "args": ["docs"]}
            with open(path, "w") as fh:
                json.dump({"mcpServers": {
                    "cursor-only": cursor_only,
                    "shared": {"url": "https://stale"},
                    "disabled": {"url": "https://disabled"},
                }}, fh)
            with open(pi_path, "w") as fh:
                json.dump({"mcpServers": {
                    "shared": shared,
                    "hidden": {"url": "https://hidden", "exposure": "hidden"},
                    "disabled": {"url": "https://disabled", "enabled": False},
                    "mac-host": {"url": "http://pi-bridge"},
                }}, fh)
            protocol.upsert_cursor_mcps(
                path, pi_path, "http://127.0.0.1:18765/mcp", "http://127.0.0.1:18767/mcp", "tok"
            )
            with open(path) as fh:
                data = json.load(fh)
            self.assertEqual(
                set(data["mcpServers"]), {"shared", "cursor-only", "mac-host", "playwright"}
            )
            self.assertEqual(data["mcpServers"]["shared"], shared)
            self.assertEqual(data["mcpServers"]["cursor-only"], cursor_only)
            self.assertEqual(
                data["mcpServers"]["mac-host"],
                {
                    "url": "http://127.0.0.1:18765/mcp",
                    "headers": {"Authorization": "Bearer tok"},
                },
            )
            self.assertEqual(
                data["mcpServers"]["playwright"],
                {"url": "http://127.0.0.1:18767/mcp"},
            )

    def test_configures_the_bridge_without_pi(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "cursor.json")
            pi_path = os.path.join(tmp, "pi.json")
            protocol.upsert_cursor_mcps(
                path, pi_path, "http://127.0.0.1:18765/mcp", "http://127.0.0.1:18767/mcp", "tok"
            )
            with open(path) as fh:
                self.assertEqual(set(json.load(fh)["mcpServers"]), {"mac-host", "playwright"})


class CodexUpsertTests(unittest.TestCase):
    def test_creates_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "config.toml")
            protocol.upsert_codex_mac_host_mcp(
                path, "http://127.0.0.1:18765/mcp", "abc123"
            )
            protocol.upsert_codex_playwright_mcp(path, "http://127.0.0.1:18767/mcp")
            with open(path) as fh:
                text = fh.read()
            self.assertIn("[mcp_servers.mac-host]\n", text)
            self.assertIn('url = "http://127.0.0.1:18765/mcp"\n', text)
            self.assertIn('Authorization = "Bearer abc123"\n', text)
            self.assertIn("[mcp_servers.playwright]\n", text)
            self.assertIn('url = "http://127.0.0.1:18767/mcp"\n', text)

    def test_preserves_other_servers_and_replaces_mac_host(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "config.toml")
            with open(path, "w") as fh:
                fh.write(
                    "model = \"gpt-5\"\n"
                    "\n"
                    "[mcp_servers.glean]\n"
                    'command = "sf"\n'
                    "\n"
                    "[mcp_servers.mac-host]\n"
                    'url = "http://old"\n'
                    "\n"
                    "[mcp_servers.mac-host.http_headers]\n"
                    'Authorization = "Bearer old"\n'
                    "\n"
                    "[mcp_servers.playwright]\n"
                    'url = "http://old-pw"\n'
                    "\n"
                    "[mcp_servers.jenkins]\n"
                    'command = "jenkins"\n'
                )
            protocol.upsert_codex_mac_host_mcp(
                path, "http://127.0.0.1:18765/mcp", "newtoken"
            )
            protocol.upsert_codex_playwright_mcp(path, "http://127.0.0.1:18767/mcp")
            with open(path) as fh:
                text = fh.read()
            self.assertIn("model = \"gpt-5\"\n", text)
            self.assertIn("[mcp_servers.glean]\n", text)
            self.assertIn("[mcp_servers.jenkins]\n", text)
            self.assertIn('url = "http://127.0.0.1:18765/mcp"\n', text)
            self.assertIn('Authorization = "Bearer newtoken"\n', text)
            self.assertIn('url = "http://127.0.0.1:18767/mcp"\n', text)
            self.assertNotIn("http://old", text)
            self.assertNotIn("http://old-pw", text)
            self.assertNotIn("Bearer old", text)
            self.assertEqual(text.count("[mcp_servers.mac-host]"), 1)
            self.assertEqual(text.count("[mcp_servers.playwright]"), 1)


if __name__ == "__main__":
    unittest.main()
