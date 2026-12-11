import subprocess
import unittest
from unittest import mock

import tunnel


class CdpForwardTests(unittest.TestCase):
    def test_all_forward_specs_includes_host_and_cdp(self):
        self.assertEqual(
            tunnel.all_forward_specs(),
            ["18766:127.0.0.1:18766", "9222:127.0.0.1:9222"],
        )

    def test_apply_cdp_forward_skips_when_already_listening(self):
        with mock.patch.object(tunnel, "remote_port_listening", return_value=True), mock.patch.object(
            subprocess, "run"
        ) as run_mock:
            changed = tunnel.apply_cdp_forward("/tmp/mux", "9222:127.0.0.1:9222")
        self.assertFalse(changed)
        run_mock.assert_not_called()

    def test_apply_cdp_forward_binds_when_missing(self):
        ok = subprocess.CompletedProcess(args=[], returncode=0, stdout="", stderr="")
        with mock.patch.object(tunnel, "remote_port_listening", return_value=False), mock.patch.object(
            subprocess, "run", return_value=ok
        ) as run_mock:
            changed = tunnel.apply_cdp_forward("/tmp/mux", "9222:127.0.0.1:9222")
        self.assertTrue(changed)
        run_mock.assert_called_once()
        cmd = run_mock.call_args[0][0]
        self.assertEqual(cmd[:5], ["ssh", "-O", "forward", "-R", "9222:127.0.0.1:9222"])

    def test_apply_cdp_forward_is_non_fatal_when_port_busy(self):
        fail = subprocess.CompletedProcess(args=[], returncode=255, stdout="", stderr="port busy")
        with mock.patch.object(tunnel, "remote_port_listening", return_value=False), mock.patch.object(
            subprocess, "run", return_value=fail
        ), mock.patch.object(tunnel, "cancel_forward") as cancel_mock, mock.patch.object(
            tunnel.time, "sleep"
        ):
            changed = tunnel.apply_cdp_forward("/tmp/mux", "9222:127.0.0.1:9222")
        self.assertFalse(changed)
        cancel_mock.assert_called_once_with("/tmp/mux", "9222:127.0.0.1:9222")

    def test_cancel_workspace_cancels_both_host_and_cdp_forwards(self):
        with mock.patch.object(
            tunnel, "_socks_for_workspace", return_value=["/tmp/sock1"]
        ), mock.patch.object(tunnel, "cancel_forward") as cancel_mock:
            rc = tunnel.cancel_workspace("30ca")
        self.assertEqual(rc, 0)
        self.assertEqual(
            cancel_mock.call_args_list,
            [
                mock.call("/tmp/sock1", "18766:127.0.0.1:18766"),
                mock.call("/tmp/sock1", "9222:127.0.0.1:9222"),
            ],
        )

    def test_restart_playwright_service_uses_try_restart(self):
        with mock.patch.object(tunnel, "mux_exec") as exec_mock:
            tunnel.restart_playwright_service("/tmp/mux")
        exec_mock.assert_called_once()
        remote_cmd = exec_mock.call_args[0][1]
        self.assertIn("try-restart", remote_cmd)
        self.assertIn("cws-playwright-mcp.service", remote_cmd)


if __name__ == "__main__":
    unittest.main()
