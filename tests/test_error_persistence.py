import http.server
import json
import re
import shutil
import subprocess
import sys
import threading
import time
import unittest
import urllib.request
from pathlib import Path

SIDECAR_DIR = Path(__file__).resolve().parent.parent / "plugin" / "sidecars" / "quasar-web"
sys.path.insert(0, str(SIDECAR_DIR))

import server  # noqa: E402


class TestWebUiErrorPersistence(unittest.TestCase):
    def tearDown(self) -> None:
        server.ACTIVE_AGENT_JOB.clear()

    def test_cli_error_persists_past_30s_until_dismissed_or_new_job(self) -> None:
        ten_min_ago = time.time() - 600.0
        server.ACTIVE_AGENT_JOB.clear()
        server.ACTIVE_AGENT_JOB.update(
            {
                "active": False,
                "title": "Quasar Code Review",
                "startedAt": ten_min_ago - 30.0,
                "completedAt": ten_min_ago,
                "cliError": "Headless CLI auto-denied tool permission(s): RunCommand",
            }
        )

        status = server.get_live_agent_status(None, [])
        self.assertFalse(status.get("active"))
        self.assertTrue(status.get("completedJustNow"))
        self.assertEqual(status.get("completedAt"), ten_min_ago)
        self.assertIn("RunCommand", status.get("error", ""))

        # Non-error completion banners still auto-fade after 8 seconds.
        server.ACTIVE_AGENT_JOB["cliError"] = ""
        server.ACTIVE_AGENT_JOB["completedAt"] = time.time() - 10.0
        expired = server.get_live_agent_status(None, [])
        self.assertFalse(expired.get("completedJustNow", False))

    def test_http_dismiss_agent_error_endpoint_clears_persisted_error(self) -> None:
        server.ACTIVE_AGENT_JOB.clear()
        server.ACTIVE_AGENT_JOB.update(
            {
                "active": False,
                "title": "Quasar Code Review",
                "startedAt": time.time() - 300.0,
                "completedAt": time.time() - 120.0,
                "cliError": "Agent exited with error",
            }
        )

        httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), server.QuasarWebHandler)
        port = httpd.server_address[1]
        th = threading.Thread(target=httpd.serve_forever, daemon=True)
        th.start()
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/dismiss-agent-error",
                data=b"{}",
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                payload = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(payload.get("ok"))
        finally:
            httpd.shutdown()
            httpd.server_close()

        after = server.get_live_agent_status(None, [])
        self.assertFalse(after.get("completedJustNow", False))
        self.assertFalse(after.get("error"))

    @unittest.skipUnless(shutil.which("node"), "Node.js required for Web UI JS verification")
    def test_web_ui_js_persists_error_banner_toast_and_incomplete_guide_notice(self) -> None:
        m = re.search(r"<script>\n([\s\S]*?)\n  </script>\n</body>", server.WEB_UI_HTML)
        self.assertIsNotNone(m, "Could not locate inline Web UI script")
        raw_js = m.group(1)
        # Strip bottom auto-boot IIFE so we control STATE and render lifecycle cleanly in VM.
        idx = raw_js.rfind("    (async () => {")
        self.assertGreater(idx, 0)
        ui_js = raw_js[:idx]

        node_script = """
const assert = require('assert');
const vm = require('vm');

function makeEl(id) {
  return { id, className: 'hidden', innerHTML: '', textContent: '', value: '', onchange: null };
}
const ids = [
  'agentActivityBanner', 'agentPill', 'toastBanner', 'mainContent', 'sessionSelect',
  'ghAuthBtn', 'inboxCountBadge', 'progressPill', 'commentsCountBadge', 'batchFixBar', 'modalBackdrop'
];
const els = Object.fromEntries(ids.map((id) => [id, makeEl(id)]));
const timers = [];
const fetches = [];

const initialState = {
  agentStatus: {
    active: false,
    completedJustNow: true,
    completedAt: 1000.5,
    stage: '⚠️ Quasar Agent could not complete this run',
    error: 'Run failed: "permission" check & exit',
  },
  activeSession: {
    sessionId: 'flutter-devtools-pr-10065',
    analysisStatus: 'analyzing',
    pr: { number: 10065, title: 'Connect controls', baseRefName: 'master', headRefName: 'head' },
    cliffsNotes: { tldr: 'Part of issue #9893.' },
    chapters: [{ id: 'ch-core', title: 'Chapter 1: Core Source & Logic', stops: [] }],
    threads: [],
  },
  sessions: [{ id: 'flutter-devtools-pr-10065', sessionId: 'flutter-devtools-pr-10065', title: 'PR #10065' }],
};

const sandbox = {
  window: { __QUASAR_INITIAL_STATE__: initialState, location: { protocol: 'http:', origin: 'http://127.0.0.1:49341', search: '' } },
  document: { getElementById: (id) => els[id] || null },
  URLSearchParams: class { get() { return ''; } },
  Date,
  Math,
  JSON,
  String,
  Number,
  Boolean,
  Array,
  Object,
  RegExp,
  encodeURIComponent,
  setTimeout: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
  clearTimeout: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
  setInterval: () => 0,
  fetch: async (url, opts) => {
    fetches.push({ url, opts });
    return { json: async () => ({ ok: true }) };
  },
};

vm.createContext(sandbox);
vm.runInContext(process.argv[1], sandbox);

(async () => {
  vm.runInContext("API_BASE = 'http://127.0.0.1:49341';", sandbox);

  sandbox.renderAll();
  assert(els.agentActivityBanner.innerHTML.includes('dismissAgentError()'));
  assert(els.agentActivityBanner.innerHTML.includes('Quasar Agent could not complete this run'));
  assert(els.agentActivityBanner.innerHTML.includes('&quot;permission&quot; check &amp; exit'));
  assert(els.agentPill.innerHTML.includes('Review Interrupted'));
  assert(els.mainContent.innerHTML.includes('Incomplete Study Guide'));
  assert(els.mainContent.innerHTML.includes('Chapter 1: Core Source &amp; Logic'));
  assert(!els.mainContent.innerHTML.includes('Chapter 1: Chapter 1:'));

  // Dismissing persists locally and hits /api/dismiss-agent-error
  await sandbox.dismissAgentError();
  assert.strictEqual(els.agentActivityBanner.className, 'hidden');
  assert.strictEqual(els.agentPill.className, 'hidden');
  assert.strictEqual(fetches.length, 1);
  assert(fetches[0].url.endsWith('/api/dismiss-agent-error'));

  // Re-rendering a stale payload with the exact same error key stays hidden
  vm.runInContext(`STATE.agentStatus = {
    active: false,
    completedJustNow: true,
    completedAt: 1000.5,
    error: 'Run failed: "permission" check & exit',
  };`, sandbox);
  sandbox.renderAgentActivityBanner();
  assert.strictEqual(els.agentActivityBanner.className, 'hidden');

  // Error toast does not auto-expire and shows Dismiss; info toast auto-expires in 4200ms
  sandbox.showToast('API failed cleanly', true);
  assert.strictEqual(timers.length, 0, 'Error toast must not set an auto-hide timer');
  assert(els.toastBanner.innerHTML.includes('API failed cleanly'));
  assert(els.toastBanner.innerHTML.includes('dismissToast()'));
  sandbox.dismissToast();
  assert.strictEqual(els.toastBanner.className, 'hidden');

  sandbox.showToast('Saved comment', false);
  assert.strictEqual(timers.length, 1);
  assert.strictEqual(timers[0].ms, 4200);
})().catch((err) => { console.error(err); process.exit(1); });
"""
        res = subprocess.run(
            ["node", "-e", node_script, ui_js],
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(res.returncode, 0, msg=f"Node UI test failed:\n{res.stderr}\n{res.stdout}")


if __name__ == "__main__":
    unittest.main()
