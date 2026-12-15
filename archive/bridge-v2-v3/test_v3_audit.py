import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import v3_worker as worker


class AuditRecoveryTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE jobs(task,key,reply,phase,project);
            CREATE TABLE audit_retries(ref,attempt,payload,PRIMARY KEY(ref,attempt));
            CREATE TABLE audit_alerts(ref PRIMARY KEY);
        """)
        self.key = "9" * 64
        self.failure = "exit_code=2: source schema unavailable"
        self.report = self.failure + "\nEOF_V3_" + self.key
        self.db.execute("INSERT INTO jobs VALUES(?,?,?,'done','TEST')", ("T",self.key,self.report))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = patch.object(worker,"ROOT",Path(tmp.name)/"bridge")
        root.start()
        self.addCleanup(root.stop)
        send = patch.object(worker,"access")
        self.send = send.start()
        self.addCleanup(send.stop)

    def review(self, request, answer):
        return worker.audit_status(self.db, "TEST", "T", [("user",request),("assistant",answer)])

    def first_retry(self):
        self.assertIsNone(self.review(self.report, "Audit akhir T (HOLD — bukti belum terbaca)"))
        self.assertIsNone(self.review(self.report, "Audit akhir T (HOLD — bukti belum terbaca)"))
        self.send.assert_called_once()
        payload = self.send.call_args.args[2]
        self.assertTrue(payload.endswith("ini.\n"+self.report))
        return payload

    def test_audit_failure_recovers_without_dispatch(self):
        payload = self.first_retry()
        verdict = dict(status="PASS",ref=self.key,task_id="T")
        self.assertEqual(self.review(payload,json.dumps(verdict)), "PASS")
        self.assertEqual(self.send.call_args.args[0],"chat-send")

    def test_hold_requires_concrete_plan_change_and_evidence(self):
        payload = self.first_retry()
        verdict = dict(status="PLAN_CHANGE_REQUIRED",ref=self.key,task_id="T",
                       failed_plan_step="import",required_change="revise schema",
                       why_original_plan_cannot_continue="required schema unavailable",
                       failure_quote=self.failure)
        self.assertEqual(self.review(payload,json.dumps(verdict)), "HOLD")
        verdict["failure_quote"] = "unverified"
        self.assertIsNone(self.review(payload,json.dumps(verdict)))
        self.assertEqual(self.send.call_count,2)
        with patch.object(worker.subprocess,"run") as notify:
            retry = self.send.call_args.args[2]
            for _ in range(2):
                self.assertIsNone(self.review(retry,"Data belum terbaca"))
            notify.assert_called_once()
            self.assertEqual(self.send.call_count,2)


if __name__ == "__main__":
    unittest.main()
