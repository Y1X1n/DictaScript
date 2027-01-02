"""Scheduler finish_run receipt idempotency/conflict regression (temp dirs only).

Run: python -I -B src-python/tests/test_scheduler_receipts.py
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

_repo_root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_repo_root / "src-python"))
from rpa_backend import scheduler as sched_mod  # noqa: E402


class SchedulerReceiptTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="dicta-sched-receipt-")
        self.root = Path(self._tmp.name)
        self.store = str(self.root / "schedules.json")
        self.logs = str(self.root / "schedule-logs")
        self.wf = self.root / "flow.rpa.json"
        self.wf.write_text(json.dumps({"nodes": [], "edges": []}), encoding="utf-8")
        self.sched = self._new_scheduler()

    def tearDown(self) -> None:
        try:
            self.sched.stop()
        except Exception:
            pass
        shutil.rmtree(self.root, ignore_errors=True)
        self._tmp.cleanup()

    def _new_scheduler(self):
        s = sched_mod.Scheduler(store_path=self.store, logs_root=self.logs, app_version="test", notify_enabled=False)
        s.load()
        s._rebuild()
        return s

    def _task(self, **extra):
        t = {
            "name": "回执任务", "workflowPath": str(self.wf), "type": "interval", "minutes": 60,
            "enabled": True, "retryTimes": 0, "retryIntervalSeconds": 30, "disableAfterFailures": 0,
        }
        t.update(extra)
        return t

    def _run_events(self):
        return [e["data"] for e in self.sched.poll_events(0)["events"] if e["type"] == "run"]

    def _snapshot(self, task_id):
        task = next(x for x in self.sched.list_tasks() if x["id"] == task_id)
        dir_info = self.sched.list_run_logs(task_id)
        files = []
        for r in dir_info["runs"]:
            p = os.path.join(dir_info["dir"], r["file"])
            files.append((r["file"], Path(p).read_text(encoding="utf-8") if os.path.isfile(p) else ""))
        return {
            "lastRun": task.get("lastRun"),
            "consecutiveFailures": task.get("consecutiveFailures"),
            "pendingRetries": self.sched.status()["pendingRetries"],
            "runs": dir_info["runs"],
            "logFiles": files,
            "events": self.sched.poll_events(0)["events"],
        }

    def test_repeat_same_failure_receipt_is_idempotent_without_duplicate_effects(self) -> None:
        task = self.sched.create(self._task(name="失败重试回执", retryTimes=1, retryIntervalSeconds=30))
        tid = task["id"]
        run = self.sched.run_now(tid)
        self.assertTrue(run["success"])
        run_id = self._run_events()[-1]["runId"]
        t0 = time.time()
        first = self.sched.finish_run(run_id, False, "步骤失败", now=t0)
        self.assertTrue(first["success"])
        snap = self._snapshot(tid)
        self.assertIn(tid, snap["pendingRetries"])
        self.assertEqual(snap["consecutiveFailures"], 1)
        footer_count = snap["logFiles"][0][1].count("结果: 失败 | 步骤失败")
        self.assertEqual(footer_count, 1)

        # 传输异常后客户端会重发完全相同的 (runId, success, message)
        for _ in range(2):
            again = self.sched.finish_run(run_id, False, "步骤失败", now=t0 + 120)
            self.assertEqual(again, {"success": True})
            self.assertEqual(self._snapshot(tid), snap)

        # 不同结果 / 不同消息必须拒绝，且不产生任何二次归档
        conflict1 = self.sched.finish_run(run_id, True, "步骤失败", now=t0 + 121)
        self.assertFalse(conflict1["success"])
        self.assertEqual(self._snapshot(tid), snap)
        conflict2 = self.sched.finish_run(run_id, False, "另一种结果", now=t0 + 122)
        self.assertFalse(conflict2["success"])
        self.assertEqual(self._snapshot(tid), snap)

    def test_repeat_same_success_receipt_after_task_deleted_is_idempotent(self) -> None:
        task = self.sched.create(self._task(name="成功回执"))
        tid = task["id"]
        self.assertTrue(self.sched.run_now(tid)["success"])
        run_id = self._run_events()[-1]["runId"]
        self.assertTrue(self.sched.finish_run(run_id, True, "运行成功")["success"])
        log_dir = self.sched.list_run_logs(tid)["dir"]
        log_text = Path(os.path.join(log_dir, self.sched.list_run_logs(tid)["runs"][0]["file"])).read_text(encoding="utf-8")
        events_before = self.sched.poll_events(0)["events"]
        self.assertTrue(self.sched.finish_run(run_id, True, "运行成功")["success"])
        self.assertEqual(self.sched.poll_events(0)["events"], events_before)
        self.assertEqual(Path(os.path.join(log_dir, self.sched.list_run_logs(tid)["runs"][0]["file"])).read_text(encoding="utf-8"), log_text)
        self.assertFalse(self.sched.finish_run(run_id, True, "不同的成功消息")["success"])
        # 任务删除后，同一 runId 的同值重发仍应幂等成功；不同值仍拒绝
        self.assertTrue(self.sched.remove(tid)["success"])
        self.assertEqual(self.sched.finish_run(run_id, True, "运行成功"), {"success": True})
        self.assertFalse(self.sched.finish_run(run_id, False, "运行成功")["success"])

    def test_unknown_and_timed_out_sessions_are_rejected(self) -> None:
        unknown = self.sched.finish_run("run_missing", True, "运行成功")
        self.assertFalse(unknown["success"])
        self.assertIn("不存在", unknown["error"])
        self.assertFalse(self.sched.finish_run("run_missing", True, "运行成功")["success"])

        task = self.sched.create(self._task(name="超时会话", type="interval", minutes=60))
        tid = task["id"]
        self.assertTrue(self.sched.run_now(tid)["success"])
        run_id = self._run_events()[-1]["runId"]
        self.sched.next_fire.pop(tid, None)
        self.sched.tick(time.time() + sched_mod.HARD_TIMEOUT_SEC + 5)
        task_now = next(x for x in self.sched.list_tasks() if x["id"] == tid)
        timed_out_msg = task_now["lastRun"]["message"]
        self.assertIn("2 小时", timed_out_msg)
        # 超时收尾不是 finish_run 的成功处理：迟到回执及其重发都必须拒绝
        for _ in range(2):
            late = self.sched.finish_run(run_id, False, "迟到失败")
            self.assertFalse(late["success"])
            self.assertIn("不存在", late["error"])
        self.assertEqual(next(x for x in self.sched.list_tasks() if x["id"] == tid)["lastRun"]["message"], timed_out_msg)

    def test_duplicate_receipt_does_not_repeat_notification_thread(self) -> None:
        self.sched.notify_enabled = True
        task = self.sched.create(self._task(name="通知回执", retryTimes=0))
        tid = task["id"]
        self.assertTrue(self.sched.run_now(tid)["success"])
        run_id = self._run_events()[-1]["runId"]
        started = []

        class FakeThread:
            def __init__(self, *a, **kw):
                pass
            def start(self):
                started.append(1)

        with mock.patch.object(sched_mod.threading, "Thread", FakeThread):
            self.assertTrue(self.sched.finish_run(run_id, False, "含敏感业务字样失败")["success"])
            self.assertEqual(len(started), 1)
            self.assertTrue(self.sched.finish_run(run_id, False, "含敏感业务字样失败")["success"])
            self.assertEqual(len(started), 1)
            self.assertFalse(self.sched.finish_run(run_id, True, "含敏感业务字样失败")["success"])
            self.assertEqual(len(started), 1)

    def test_receipt_state_is_bounded_and_stores_no_raw_message(self) -> None:
        self.sched.notify_enabled = False
        limit = 4
        secret = "SECRET-MESSAGE-TOKEN-123"
        with mock.patch.object(sched_mod, "FINISH_RECEIPT_MAX", limit):
            task = self.sched.create(self._task(name="有界回执"))
            tid = task["id"]
            run_ids = []
            for i in range(limit + 2):
                self.assertTrue(self.sched.run_now(tid)["success"])
                run_id = self._run_events()[-1]["runId"]
                run_ids.append(run_id)
                self.assertTrue(self.sched.finish_run(run_id, False, f"{secret}-{i}")["success"])
            receipts = getattr(self.sched, "_finish_receipts")
            self.assertLessEqual(len(receipts), limit)
            self.assertEqual(len(receipts), limit)
            for value in receipts.values():
                self.assertNotIn(secret, str(value))
                self.assertEqual(len(str(value)), 64)
                int(str(value), 16)  # hex digest
            # 最旧的已被淘汰；最新的仍可幂等重发
            self.assertFalse(self.sched.finish_run(run_ids[0], False, f"{secret}-0")["success"])
            self.assertEqual(self.sched.finish_run(run_ids[-1], False, f"{secret}-{limit + 1}"), {"success": True})

    def test_partial_outcome_keeps_summary_and_retries_by_task_policy(self) -> None:
        task = self.sched.create(self._task(name="部分失败重试", retryTimes=1, retryIntervalSeconds=30))
        tid = task["id"]
        self.assertTrue(self.sched.run_now(tid)["success"])
        run_id = self._run_events()[-1]["runId"]
        message = "完成但有 2 步失败：复制文件：权限不足；写入日志 ×2：磁盘已满"
        steps = [
            {"nodeId": "copy", "label": "复制文件", "activityType": "file.copy", "error": "权限不足", "count": 1},
            {"nodeId": "log", "label": "写入日志", "activityType": "system.log", "error": "磁盘已满", "count": 2},
            {"nodeId": "bad", "label": "x" * 300, "error": "y" * 800, "count": 0},
            "not-a-dict",
        ]
        t0 = time.time()
        res = self.sched.finish_run(run_id, False, message, now=t0, outcome="partial", failed_steps=steps)
        self.assertTrue(res["success"])
        snap = self._snapshot(tid)
        self.assertIn(tid, snap["pendingRetries"])
        self.assertEqual(snap["consecutiveFailures"], 1)
        last = snap["lastRun"]
        self.assertFalse(last["success"])
        self.assertEqual(last["outcome"], "partial")
        self.assertEqual(last["message"], message)
        self.assertEqual([s["nodeId"] for s in last["failedSteps"]], ["copy", "log", "bad"])
        self.assertEqual(last["failedSteps"][1]["count"], 2)
        self.assertEqual(len(last["failedSteps"][2]["label"]), 200)
        self.assertEqual(len(last["failedSteps"][2]["error"]), 500)
        self.assertEqual(last["failedSteps"][2]["count"], 1)
        self.assertEqual(snap["runs"][0]["outcome"], "partial")
        self.assertEqual(len(snap["runs"][0]["failedSteps"]), 3)
        log_text = snap["logFiles"][0][1]
        self.assertIn("结果: 完成但有失败步骤 | " + message, log_text)
        self.assertIn("自动重试", log_text)
        workflow_logs = [e["data"]["message"] for e in snap["events"] if e.get("type") == "workflow-log"]
        self.assertTrue(any("完成但有失败步骤" in m for m in workflow_logs), workflow_logs)

        # 同值补发仍幂等；换了 outcome / 摘要内容则拒绝
        again = self.sched.finish_run(run_id, False, message, now=t0 + 120, outcome="partial", failed_steps=steps)
        self.assertEqual(again, {"success": True})
        self.assertEqual(self._snapshot(tid), snap)
        conflict = self.sched.finish_run(run_id, False, message, now=t0 + 121, outcome="failed")
        self.assertFalse(conflict["success"])

    def test_partial_without_retry_config_does_not_schedule_retry(self) -> None:
        task = self.sched.create(self._task(name="部分失败不重试", retryTimes=0))
        tid = task["id"]
        self.assertTrue(self.sched.run_now(tid)["success"])
        run_id = self._run_events()[-1]["runId"]
        self.assertTrue(self.sched.finish_run(
            run_id, False, "完成但有 1 步失败：写日志：失败", outcome="partial",
            failed_steps=[{"nodeId": "log", "label": "写日志", "error": "失败", "count": 1}],
        )["success"])
        snap = self._snapshot(tid)
        self.assertNotIn(tid, snap["pendingRetries"])
        self.assertEqual(snap["consecutiveFailures"], 1)
        self.assertEqual(snap["lastRun"]["outcome"], "partial")


if __name__ == "__main__":
    unittest.main(verbosity=2)
