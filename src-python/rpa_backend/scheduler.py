"""定时任务调度器（Python 后端实现）。

架构说明：
- 调度、任务持久化、运行日志归档、失败重试/自动停用都在 Python 后端完成（本文件），
  文件位置与旧版一致：`%APPDATA%/free-rpa/schedules.json`、`%APPDATA%/free-rpa/schedule-logs/`；
- 到点触发时，后端把「运行请求」放进事件队列（`scheduler.pollEvents`）；主编辑器窗口里的
  `SchedulerRunner` 轮询到后，用现有 TypeScript 工作流引擎执行流程，并把日志/结果回写后端
  （`runSource / runLog / runFinished`）——这样 127 个组件的执行逻辑只需要维护一份。
- 因此定时任务和旧版一样要求 DictaScript 保持运行；手动「立即运行」同样走这条链路。
"""
from __future__ import annotations

import collections
import copy
import hashlib
import json
import os
import random
import re
import shutil
import tempfile
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Mapping, Optional

RUN_LOG_MAX = 50
HARD_TIMEOUT_SEC = 2 * 60 * 60
DEFAULT_RETRY_INTERVAL_SECONDS = 30
RUNTIME_MODE_ENV = "DICTASCRIPT_RUNTIME_MODE"
FINISH_RECEIPT_MAX = 512
SCHEDULER_OUTCOMES = frozenset({"success", "partial", "failed", "cancelled"})


class SchedulerError(Exception):
    def __init__(self, code: str, message: str, data: Any = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data


# ==================== 纯函数（可单测） ====================
def scheduler_enabled(env: Optional[Mapping[str, str]] = None) -> bool:
    """当前运行模式是否允许启动调度线程。

    机器人/CLI 运行器没有 SchedulerRunner 接收 run 事件，后台调度器只会认领任务而无人执行，
    因此必须保持关闭。未设置环境变量时按编辑器模式处理，保持既有调用方行为不变。
    """
    source = os.environ if env is None else env
    mode = str(source.get(RUNTIME_MODE_ENV, "editor") or "editor").strip().lower()
    return mode not in ("robot", "cli")


def iso_now(ts: Optional[float] = None) -> str:
    dt = datetime.fromtimestamp(ts if ts is not None else time.time(), tz=timezone.utc)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_iso_ts(value: Any) -> Optional[float]:
    s = str(value or "").strip()
    if not s:
        return None
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.astimezone()
        return dt.timestamp()
    except Exception:
        return None


def local_time(iso: str) -> str:
    ts = parse_iso_ts(iso)
    if ts is None:
        return str(iso or "")
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")


def log_file_name(started_iso: str, attempt: int) -> str:
    ts = parse_iso_ts(started_iso)
    if ts is None:
        stamp = f"unknown-{int(time.time() * 1000)}"
    else:
        stamp = datetime.fromtimestamp(ts).strftime("%Y%m%d-%H%M%S")
    return f"{stamp}-t{max(1, int(attempt or 1))}.log"


def build_log_header(o: dict) -> str:
    return "\n".join([
        "==== DictaScript 定时任务运行日志 ===",
        f"任务: {o.get('taskName', '')}",
        f"流程: {o.get('workflowPath', '')}",
        f"触发: {o.get('trigger', '')}",
        f"开始: {local_time(o.get('startedAt', ''))}",
        f"尝试: 第 {o.get('attempt', 1)}/{o.get('totalAttempts', 1)} 次",
        "====================================",
        "",
    ]) + "\n"


def sanitize_failed_steps(raw: Any) -> list[dict]:
    """把前端传入的失败步骤摘要裁剪成可安全落盘的小对象列表。"""
    if not isinstance(raw, (list, tuple)):
        return []
    out: list[dict] = []
    for item in list(raw)[:100]:
        if not isinstance(item, dict):
            continue
        label = str(item.get("label") or item.get("nodeId") or "未命名步骤").strip()[:200] or "未命名步骤"
        error = str(item.get("error") or "").strip()[:500]
        try:
            count = max(1, min(1_000_000, int(item.get("count") or 1)))
        except (TypeError, ValueError):
            count = 1
        out.append({
            "nodeId": str(item.get("nodeId") or "")[:200],
            "label": label,
            "activityType": str(item.get("activityType") or "")[:200],
            "error": error,
            "count": count,
        })
    return out


def build_log_footer(o: dict) -> str:
    seconds = max(0, round((o.get("durationMs") or 0) / 1000.0, 1))
    outcome = str(o.get("outcome") or ("success" if o.get("success") else "failed"))
    result_text = {
        "success": "成功",
        "partial": "完成但有失败步骤",
        "failed": "失败",
        "cancelled": "已取消",
    }.get(outcome, "成功" if o.get("success") else "失败")
    lines = [
        "------------------------------------",
        f"结束: {local_time(o.get('endedAt', ''))}",
        f"耗时: {seconds} 秒",
        f"结果: {result_text}" + (f" | {o.get('message')}" if o.get("message") else ""),
    ]
    if o.get("follow"):
        lines.append(f"后续: {o['follow']}")
    lines.append("")
    return "\n".join(lines) + "\n"


def plan_retry(o: dict) -> dict:
    """与旧版调度日志的重试/停用策略逐条对齐的决策。"""
    attempt = max(1, int(o.get("attempt") or 1))
    if o.get("ok"):
        return {"consecutiveFailures": 0, "nextAttempt": None, "delayMs": 0, "autoDisable": False, "reason": "运行成功"}
    retry_times = max(0, int(o.get("retryTimes") or 0))
    total_attempts = retry_times + 1
    try:
        interval_seconds = max(1, int(o.get("retryIntervalSeconds") if o.get("retryIntervalSeconds") is not None else DEFAULT_RETRY_INTERVAL_SECONDS))
    except Exception:
        interval_seconds = DEFAULT_RETRY_INTERVAL_SECONDS
    consecutive = max(0, int(o.get("consecutiveFailures") or 0)) + 1
    if attempt < total_attempts:
        return {
            "consecutiveFailures": consecutive,
            "nextAttempt": attempt + 1,
            "delayMs": interval_seconds * 1000,
            "autoDisable": False,
            "reason": f"第 {attempt}/{total_attempts} 次尝试失败，{interval_seconds} 秒后自动重试",
        }
    disable_after = max(0, int(o.get("disableAfterFailures") or 0))
    if disable_after > 0 and consecutive >= disable_after:
        return {
            "consecutiveFailures": consecutive,
            "nextAttempt": None,
            "delayMs": 0,
            "autoDisable": True,
            "reason": f"已连续失败 {consecutive} 次（达到阈值 {disable_after}），任务已自动停用",
        }
    return {
        "consecutiveFailures": consecutive,
        "nextAttempt": None,
        "delayMs": 0,
        "autoDisable": False,
        "reason": (f"重试已用尽（共 {total_attempts} 次尝试）" if total_attempts > 1 else ""),
    }


def _add_days_js_weekday(base: datetime, js_dow: int) -> datetime:
    """JS weekday: 0=周日, 1-6=周一~周六；返回 >= base 的下一个该星期几（当天若已过则下周）。"""
    target_py = (int(js_dow) - 1) % 7  # 0=Mon..6=Sun
    days = (target_py - base.weekday()) % 7
    return base + timedelta(days=days)


def _compute_next_fire(task: dict, now_ts: float) -> Optional[tuple[float, bool]]:
    """返回 (下次触发时间戳, 是否把任务自动停用) ；None = 不调度。"""
    typ = str(task.get("type") or "daily")
    now_local = datetime.fromtimestamp(now_ts)
    if typ in ("daily", "weekly"):
        m = re.match(r"^(\d{1,2}):(\d{1,2})$", str(task.get("time") or "09:00").strip())
        if not m:
            return None
        hh, mm = min(23, int(m.group(1))), min(59, int(m.group(2)))
        cand = now_local.replace(hour=hh, minute=mm, second=0, microsecond=0)
        if typ == "daily":
            if cand <= now_local:
                cand += timedelta(days=1)
        else:
            cand = _add_days_js_weekday(cand, int(task.get("weekday") if task.get("weekday") is not None else 1))
            if cand <= now_local:
                cand += timedelta(days=7)
        return cand.timestamp(), False
    if typ == "interval":
        try:
            minutes = max(1, int(task.get("minutes") or 30))
        except Exception:
            minutes = 30
        return now_ts + minutes * 60, False
    if typ == "once":
        fire = parse_iso_ts(task.get("fireAt"))
        if fire is None:
            return None
        if fire <= now_ts:
            task["enabled"] = False
            task["lastRun"] = {"at": iso_now(now_ts), "success": False, "message": "触发时间已过期，任务自动停用"}
            return fire, True
        return fire, False
    if typ == "cron":
        expr = str(task.get("cron") or "").strip()
        if not expr:
            return None
        try:
            from croniter import croniter
        except Exception:
            return None
        try:
            nxt = croniter(expr, datetime.fromtimestamp(now_ts)).get_next(datetime)
            return nxt.timestamp(), False
        except Exception:
            return None
    return None


# ==================== 调度器 ====================
class Scheduler:
    def __init__(
        self,
        store_path: Optional[str] = None,
        logs_root: Optional[str] = None,
        app_version: str = "0.9.2",
        notify_enabled: bool = True,
    ):
        from .platform_utils import get_app_data_dir
        base = get_app_data_dir()
        self.store_file = store_path or os.path.join(base, "schedules.json")
        self.logs_root = logs_root or os.path.join(base, "schedule-logs")
        self.app_version = app_version
        self.notify_enabled = notify_enabled
        self.tasks: list[dict] = []
        self.next_fire: dict[str, float] = {}
        self.retry_due: dict[str, tuple[float, int, bool]] = {}
        self.running: set[str] = set()
        self.sessions: dict[str, dict] = {}
        # 仅保存已成功 finish_run 的 (runId -> 结果摘要)，有界且不保存原始 message。
        self._finish_receipts: collections.OrderedDict[str, str] = collections.OrderedDict()
        self.events: list[dict] = []
        self.event_seq = 0
        self.lock = threading.RLock()
        self._stop_flag = False
        self._stop_event: Optional[threading.Event] = None
        self._thread: Optional[threading.Thread] = None
        self._loaded = False
        self._load_failed = False

    # ---------- 生命周期 ----------
    def start(self) -> None:
        if not scheduler_enabled():
            return
        with self.lock:
            old = self._thread
            if old is not None and old.is_alive() and not self._stop_flag:
                return
        if old is not None and old.is_alive():
            # 旧线程正在响应停止：先在锁外等它退出，避免两个调度线程并发触发同一任务
            old.join(timeout=5.0)
            if old.is_alive():
                return
        with self.lock:
            if self._thread is not None and self._thread.is_alive():
                return
            if not self._loaded:
                self.load()
            self._rebuild()
            self._stop_flag = False
            ev = threading.Event()
            self._stop_event = ev
            self._thread = threading.Thread(target=self._loop, args=(ev,), name="rpa-scheduler", daemon=True)
            self._thread.start()

    def stop(self) -> None:
        with self.lock:
            self._stop_flag = True
            if self._stop_event is not None:
                self._stop_event.set()
            t = self._thread
        # 锁外 join：Event.wait 会立即唤醒 sleep，正常毫秒级退出；t 卡在 tick 时最多等 2s
        if t is not None and t.is_alive() and t is not threading.current_thread():
            t.join(timeout=2.0)

    def _loop(self, stop_event: Optional[threading.Event] = None) -> None:
        ev = stop_event or self._stop_event
        while not self._stop_flag and not (ev is not None and ev.is_set()):
            try:
                self.tick(time.time())
            except Exception:
                pass
            if ev is not None:
                ev.wait(1.0)
            else:
                time.sleep(1.0)

    def _rebuild(self) -> None:
        self.next_fire.clear()
        self.retry_due.clear()
        now = time.time()
        for task in self.tasks:
            if task.get("enabled"):
                res = _compute_next_fire(task, now)
                if res is not None:
                    nxt, auto_disabled = res
                    if not auto_disabled:
                        self.next_fire[str(task["id"])] = nxt
        # 加载失败的损坏文件只备份与内存空跑，绝不在启动重建时自动覆盖原文件
        if not self._load_failed:
            self._persist_best_effort()

    # ---------- 持久化 ----------
    def load(self) -> None:
        with self.lock:
            self._loaded = True
            self._load_failed = False
            self.tasks = []
            try:
                if os.path.isfile(self.store_file):
                    with open(self.store_file, "r", encoding="utf-8") as fh:
                        data = json.load(fh)
                    if not isinstance(data, list):
                        raise ValueError("schedules.json 根节点必须是数组")
                    self.tasks = [t for t in data if isinstance(t, dict) and t.get("id")]
            except Exception:
                self.tasks = []
                self._load_failed = True
                try:
                    if os.path.isfile(self.store_file) and os.path.getsize(self.store_file) > 0:
                        stamp = time.strftime("%Y%m%d-%H%M%S")
                        shutil.copy2(self.store_file, f"{self.store_file}.corrupt-{stamp}.bak")
                except Exception:
                    pass

    def persist(self) -> None:
        """严格落盘：同目录唯一临时文件写完后替换；失败仅清理本次文件。"""
        tmp = None
        fd = None
        try:
            parent = os.path.dirname(os.path.abspath(self.store_file))
            os.makedirs(parent, exist_ok=True)
            fd, tmp = tempfile.mkstemp(prefix=".schedules-", suffix=".tmp", dir=parent)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fd = None
                json.dump(self.tasks, fh, ensure_ascii=False, indent=2)
            os.replace(tmp, self.store_file)
            tmp = None
            self._load_failed = False
        except Exception as exc:
            if fd is not None:
                try:
                    os.close(fd)
                except Exception:
                    pass
            if tmp is not None:
                try:
                    os.remove(tmp)
                except Exception:
                    pass
            raise SchedulerError(
                "scheduler_persist_failed",
                "定时任务保存失败，请检查磁盘空间或数据目录权限后重试；原任务设置仍然有效。",
            ) from exc

    def _persist_best_effort(self) -> bool:
        """后台路径（启动重建、tick、finish）使用：落盘失败不打断内存状态与回执。"""
        try:
            self.persist()
            return True
        except Exception:
            return False

    def _snapshot_crud_state(self):
        return copy.deepcopy(self.tasks), dict(self.next_fire), dict(self.retry_due)

    def _restore_crud_state(self, snapshot) -> None:
        self.tasks, self.next_fire, self.retry_due = snapshot

    @contextmanager
    def _crud_transaction(self):
        """调用方持有 self.lock；块内异常时恢复任务、下次运行和重试状态。"""
        snapshot = self._snapshot_crud_state()
        try:
            yield
        except BaseException:
            self._restore_crud_state(snapshot)
            raise

    # ---------- 事件 ----------
    def _emit(self, etype: str, data: Any) -> None:
        with self.lock:
            self.event_seq += 1
            self.events.append({"id": self.event_seq, "type": etype, "data": data})
            if len(self.events) > 500:
                self.events = self.events[-350:]

    def _emit_updated(self) -> None:
        self._emit("updated", self.list_tasks())

    def poll_events(self, since: int = 0) -> dict:
        with self.lock:
            events = [e for e in self.events if int(e["id"]) > int(since or 0)]
            nxt = self.event_seq
        return {"events": events, "nextSince": nxt}

    # ---------- CRUD ----------
    def list_tasks(self) -> list[dict]:
        with self.lock:
            return copy.deepcopy(self.tasks)

    def _find(self, task_id: str) -> Optional[dict]:
        return next((t for t in self.tasks if str(t.get("id")) == str(task_id)), None)

    def create(self, task: Optional[dict] = None) -> dict:
        payload = copy.deepcopy(task or {})
        with self.lock:
            with self._crud_transaction():
                full = dict(payload)
                full["id"] = f"sched_{int(time.time() * 1000)}_{random.randint(0, 9999)}"
                full["createdAt"] = iso_now()
                if "enabled" not in full:
                    full["enabled"] = True
                self.tasks.append(full)
                if full.get("enabled"):
                    self._schedule_one(full)
                self.persist()
            self._emit_updated()
            return copy.deepcopy(full)

    def update(self, task_id: str, patch: Optional[dict] = None) -> Optional[dict]:
        with self.lock:
            task = self._find(task_id)
            if task is None:
                return None
            with self._crud_transaction():
                task.update(copy.deepcopy(patch or {}))
                task["id"] = task_id
                self.next_fire.pop(str(task_id), None)
                self.retry_due.pop(str(task_id), None)
                if task.get("enabled"):
                    self._schedule_one(task)
                self.persist()
            self._emit_updated()
            return copy.deepcopy(task)

    def remove(self, task_id: str) -> dict:
        with self.lock:
            existing = self._find(task_id)
            if existing is None:
                return {"success": False, "error": "任务不存在"}
            try:
                directory = self._task_dir(task_id)
            except ValueError:
                return {"success": False, "error": "非法的任务标识，未删除任何文件"}
            with self._crud_transaction():
                self.next_fire.pop(str(task_id), None)
                self.retry_due.pop(str(task_id), None)
                self.tasks = [t for t in self.tasks if str(t.get("id")) != str(task_id)]
                self.persist()
            # 保存成功后才清理日志目录；保存失败时任务和日志都保持原样。
            try:
                shutil.rmtree(directory, ignore_errors=True)
            except Exception:
                pass
            self._emit_updated()
            return {"success": True}

    def toggle(self, task_id: str, enabled: bool) -> Optional[dict]:
        with self.lock:
            task = self._find(task_id)
            if task is None:
                return None
            with self._crud_transaction():
                task["enabled"] = bool(enabled)
                self.next_fire.pop(str(task_id), None)
                if not task["enabled"]:
                    self.retry_due.pop(str(task_id), None)
                else:
                    self._schedule_one(task)
                self.persist()
            self._emit_updated()
            return copy.deepcopy(task)

    def _schedule_one(self, task: dict) -> None:
        """只计算/写入内存调度；持久化与 updated 事件由外层 CRUD 一次性提交。"""
        res = _compute_next_fire(task, time.time())
        if res is None:
            return
        nxt, auto_disabled = res
        if auto_disabled:
            return
        self.next_fire[str(task["id"])] = nxt

    # ---------- 日志归档 ----------
    def _task_dir(self, task_id: str) -> str:
        ident = str(task_id)
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,96}", ident):
            raise ValueError("non-canonical task id")
        root = os.path.abspath(self.logs_root)
        target = os.path.abspath(os.path.join(root, ident))
        if os.path.commonpath([root, target]) != root or target == root:
            raise ValueError("task directory escapes log root")
        return target

    def _index_path(self, task_id: str) -> str:
        return os.path.join(self._task_dir(task_id), "index.json")

    def _read_index(self, task_id: str) -> list[dict]:
        try:
            with open(self._index_path(task_id), "r", encoding="utf-8") as fh:
                data = json.load(fh)
            return [e for e in data if isinstance(e, dict)] if isinstance(data, list) else []
        except Exception:
            return []

    def _write_index(self, task_id: str, entries: list[dict]) -> None:
        tmp = None
        try:
            d = self._task_dir(task_id)
            os.makedirs(d, exist_ok=True)
            tmp = os.path.join(d, f".index.{os.getpid()}.{threading.get_ident()}.tmp")
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(entries, fh, ensure_ascii=False, indent=2)
            os.replace(tmp, self._index_path(task_id))
        except Exception:
            if tmp:
                try:
                    if os.path.exists(tmp):
                        os.remove(tmp)
                except Exception:
                    pass

    def _upsert_index(self, task_id: str, entry: dict) -> None:
        with self.lock:
            entries = [e for e in self._read_index(task_id) if e.get("file") != entry.get("file")]
            entries.append(entry)
            self._write_index(task_id, entries)

    def _unique_log_name(self, task_id: str, started_iso: str, attempt: int) -> str:
        base = log_file_name(started_iso, attempt)
        d = self._task_dir(task_id)
        if not os.path.exists(os.path.join(d, base)):
            return base
        stem, ext = os.path.splitext(base)
        n = 2
        while os.path.exists(os.path.join(d, f"{stem}-{n}{ext}")):
            n += 1
        return f"{stem}-{n}{ext}"

    def _start_session(self, task: dict, attempt: int, total: int, trigger: str, now: float) -> dict:
        started_iso = iso_now(now)
        task_id = str(task["id"])
        d = self._task_dir(task_id)
        os.makedirs(d, exist_ok=True)
        file_name = self._unique_log_name(task_id, started_iso, attempt)
        file_path = os.path.join(d, file_name)
        run_id = f"run_{int(now * 1000)}_{random.randint(0, 99999)}"
        try:
            with open(file_path, "w", encoding="utf-8") as fh:
                fh.write(build_log_header({
                    "taskName": task.get("name", ""),
                    "workflowPath": task.get("workflowPath", ""),
                    "trigger": trigger,
                    "startedAt": started_iso,
                    "attempt": attempt,
                    "totalAttempts": total,
                }))
        except Exception:
            pass
        self._upsert_index(task_id, {"file": file_name, "startedAt": started_iso, "attempt": attempt, "totalAttempts": total})
        return {
            "runId": run_id,
            "taskId": task_id,
            "attempt": attempt,
            "totalAttempts": total,
            "trigger": trigger,
            "startedAt": started_iso,
            "startedTs": now,
            "file": file_path,
            "fileName": file_name,
            "enabledAtStart": bool(task.get("enabled")),
            "workflowJson": "",
        }

    def _append_log_file(self, session: dict, line: str) -> None:
        try:
            with open(session["file"], "a", encoding="utf-8") as fh:
                fh.write(f"{iso_now()} {line}\n")
        except Exception:
            pass

    def _finalize(self, session: dict, success: bool, message: str, allow_retry: bool = True,
                  now: Optional[float] = None, outcome: Optional[str] = None,
                  failed_steps: Optional[list] = None) -> None:
        ended_ts = now if now is not None else time.time()
        ended_iso = iso_now(ended_ts)
        out = outcome if outcome in SCHEDULER_OUTCOMES else ("success" if success else "failed")
        steps = failed_steps if isinstance(failed_steps, list) else []
        plan = plan_retry({
            "ok": success,
            "attempt": session["attempt"],
            "retryTimes": None,
            "retryIntervalSeconds": None,
            "consecutiveFailures": None,
            "disableAfterFailures": None,
        })
        task = self._find(session["taskId"])
        if task is not None:
            plan = plan_retry({
                "ok": success,
                "attempt": session["attempt"],
                "retryTimes": task.get("retryTimes"),
                "retryIntervalSeconds": task.get("retryIntervalSeconds"),
                "consecutiveFailures": task.get("consecutiveFailures"),
                "disableAfterFailures": task.get("disableAfterFailures"),
            })
        if not success and not allow_retry:
            plan = {**plan, "nextAttempt": None, "delayMs": 0, "reason": "运行器窗口被关闭，本次不自动重试"}
        duration_ms = max(0, int((ended_ts - float(session.get("startedTs") or ended_ts)) * 1000))
        follow = ""
        if plan.get("nextAttempt"):
            follow = f"将在 {round(plan['delayMs'] / 1000)} 秒后自动重试（第 {plan['nextAttempt']}/{session['totalAttempts']} 次尝试）"
        elif plan.get("autoDisable"):
            follow = "任务已自动停用"
        try:
            with open(session["file"], "a", encoding="utf-8") as fh:
                fh.write(build_log_footer({
                    "endedAt": ended_iso,
                    "durationMs": duration_ms,
                    "success": success,
                    "message": message,
                    "outcome": out,
                    "failedSteps": steps,
                    "follow": follow,
                }))
        except Exception:
            pass
        self._upsert_index(session["taskId"], {
            "file": session["fileName"],
            "startedAt": session["startedAt"],
            "endedAt": ended_iso,
            "success": success,
            "message": message,
            "outcome": out,
            "failedSteps": steps,
            "attempt": session["attempt"],
            "totalAttempts": session["totalAttempts"],
        })
        # 每个任务只保留最近 50 条（连文件一起清）
        entries = self._read_index(session["taskId"])
        entries.sort(key=lambda e: parse_iso_ts(e.get("startedAt")) or 0, reverse=True)
        removed = entries[RUN_LOG_MAX:]
        if removed:
            for e in removed:
                try:
                    os.remove(os.path.join(self._task_dir(session["taskId"]), str(e.get("file"))))
                except Exception:
                    pass
            self._write_index(session["taskId"], entries[:RUN_LOG_MAX])

        task = self._find(session["taskId"])
        if task is not None:
            task["consecutiveFailures"] = plan["consecutiveFailures"]
            task["lastRun"] = {
                "at": ended_iso,
                "success": bool(success),
                "message": message,
                "outcome": out,
                "failedSteps": steps,
                "attempt": session["attempt"],
                "totalAttempts": session["totalAttempts"],
                "durationMs": duration_ms,
                "logFile": session["fileName"],
            }
            if plan.get("autoDisable"):
                task["enabled"] = False
                self.next_fire.pop(session["taskId"], None)
        self.running.discard(session["taskId"])
        self.sessions.pop(session["runId"], None)
        self._persist_best_effort()
        self._emit_updated()
        if task is not None and session["taskId"] not in self.retry_due:
            # 用户手动停用后不再重试；一次任务的自动停用不算用户停用
            pass
        if task is not None and plan.get("nextAttempt"):
            self.retry_due[session["taskId"]] = (ended_ts + plan["delayMs"] / 1000.0, plan["nextAttempt"], session["enabledAtStart"])
        if task is not None:
            tail = f"（{plan['reason']}）" if (not success and plan.get("reason")) else ""
            result_word = {
                "success": "成功",
                "partial": "完成但有失败步骤",
                "failed": "失败",
                "cancelled": "已取消",
            }.get(out, "成功" if success else "失败")
            self._emit("workflow-log", {"message": f"⏰ 定时任务「{task.get('name', '')}」运行{result_word}：{message}{tail}"})
            if not success and self.notify_enabled:
                if plan.get("autoDisable"):
                    title = f"⛔ 定时任务已停用：{task.get('name', '')}"
                elif out == "partial":
                    title = f"⚠️ 定时任务完成但有失败步骤：{task.get('name', '')}"
                else:
                    title = f"⚠️ 定时任务失败：{task.get('name', '')}"
                body = "\n".join(x for x in [plan.get("reason"), message] if x)[:300]
                try:
                    from . import sysops

                    threading.Thread(target=lambda: sysops.notify(title, body), daemon=True).start()
                except Exception:
                    pass

    # ---------- 运行 ----------
    def _trigger(self, task: dict, attempt: int = 1, trigger: str = "定时触发", now: Optional[float] = None) -> dict:
        now_ts = now if now is not None else time.time()
        task_id = str(task["id"])
        if task_id in self.running:
            return {"success": False, "message": "该任务已在运行中，本次跳过"}
        self.retry_due.pop(task_id, None)
        retry_times = max(0, int(task.get("retryTimes") or 0))
        total = retry_times + 1
        session = self._start_session(task, max(1, attempt), total, trigger, now_ts)
        wf_path = str(task.get("workflowPath") or "").strip()
        try:
            if not wf_path:
                raise FileNotFoundError("未填写流程文件路径")
            # utf-8-sig：兼容记事本/PowerShell 写出的带 BOM 流程文件（JSON.parse 不吃 BOM）
            with open(wf_path, "r", encoding="utf-8-sig") as fh:
                workflow_text = fh.read()
            workflow_text = workflow_text.lstrip("\ufeff")
            json.loads(workflow_text)  # 提前校验是合法 JSON（运行器还会再解析一次）
        except Exception as exc:  # noqa: BLE001
            message = f"读取流程文件失败: {exc}"
            self._append_log_file(session, f"[调度器] {message}")
            self._finalize(session, False, message, allow_retry=True, now=now_ts)
            return {"success": False, "message": message}
        session["workflowJson"] = workflow_text
        self.running.add(task_id)
        self.sessions[session["runId"]] = session
        self._emit("run", {
            "runId": session["runId"],
            "taskId": task_id,
            "attempt": session["attempt"],
            "totalAttempts": total,
            "trigger": trigger,
            "title": task.get("name", ""),
        })
        return {
            "success": True,
            "message": f"已触发第 {session['attempt']}/{total} 次尝试",
            "runId": session["runId"],
            "attempt": session["attempt"],
            "totalAttempts": total,
        }

    def run_now(self, task_id: str, attempt: int = 1) -> dict:
        with self.lock:
            task = self._find(task_id)
            if task is None:
                return {"success": False, "message": "任务不存在"}
            retry_times = max(0, int(task.get("retryTimes") or 0))
            # 与 GUI 调度器一致：尝试次数不能超过 retryTimes + 1
            attempt = min(max(1, int(attempt or 1)), retry_times + 1)
            return self._trigger(task, attempt, "手动运行")

    def run_source(self, run_id: str) -> Optional[dict]:
        with self.lock:
            session = self.sessions.get(str(run_id))
            if session is None:
                return None
            task = self._find(session["taskId"]) or {}
            title = str(task.get("name") or "定时任务")
            if session["totalAttempts"] > 1:
                title = f"{title}（第 {session['attempt']}/{session['totalAttempts']} 次尝试）"
            return {
                "kind": "schedule",
                "runId": session["runId"],
                "taskId": session["taskId"],
                "title": title,
                "workflowJson": session.get("workflowJson") or "",
                "appVersion": self.app_version,
            }

    def append_log(self, run_id: str, line: str) -> bool:
        with self.lock:
            session = self.sessions.get(str(run_id))
            if session is None:
                return False
            self._append_log_file(session, str(line))
            return True

    @staticmethod
    def _finish_receipt_digest(success: bool, message: str, outcome: str = "", failed_steps: Optional[list] = None) -> str:
        payload = json.dumps({
            "success": bool(success),
            "message": message,
            "outcome": outcome,
            "failedSteps": failed_steps or [],
        }, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    def _remember_finish_receipt(self, run_id: str, digest: str) -> None:
        receipts = self._finish_receipts
        if run_id in receipts:
            receipts.move_to_end(run_id)
        receipts[run_id] = digest
        while len(receipts) > FINISH_RECEIPT_MAX:
            receipts.popitem(last=False)

    def finish_run(self, run_id: str, success: bool, message: str = "", now: Optional[float] = None,
                   outcome: Optional[str] = None, failed_steps: Optional[list] = None) -> dict:
        msg = str(message or "")
        raw_outcome = str(outcome or "").strip().lower()
        if raw_outcome in SCHEDULER_OUTCOMES:
            out = raw_outcome
            ok = out == "success"
        else:
            ok = bool(success)
            out = "success" if ok else "failed"
        steps = sanitize_failed_steps(failed_steps) if out == "partial" else []
        digest = self._finish_receipt_digest(ok, msg, out, steps)
        run_key = str(run_id)
        with self.lock:
            session = self.sessions.get(run_key)
            if session is None:
                prior = self._finish_receipts.get(run_key)
                if prior is None:
                    return {"success": False, "error": "运行会话不存在或已结束"}
                if prior == digest:
                    self._finish_receipts.move_to_end(run_key)
                    return {"success": True}
                return {"success": False, "error": "运行会话已按其他结果收尾，拒绝冲突回执"}
            self._finalize(session, ok, msg, allow_retry=True, now=now, outcome=out, failed_steps=steps)
            self._remember_finish_receipt(run_key, digest)
            return {"success": True}

    # ---------- 日志 API ----------
    def list_run_logs(self, task_id: str) -> dict:
        entries = self._read_index(task_id)
        entries.sort(key=lambda e: parse_iso_ts(e.get("startedAt")) or 0, reverse=True)
        return {"dir": self._task_dir(task_id), "runs": entries}

    def read_run_log(self, file_path: str) -> dict:
        p = str(file_path or "")
        root = os.path.abspath(self.logs_root)
        target = os.path.abspath(p) if p else ""
        try:
            inside = bool(target) and os.path.commonpath([root, target]) == root and target != root
        except Exception:
            inside = False
        if not inside:
            return {"ok": False, "error": "只能查看定时任务日志目录里的文件"}
        try:
            size = os.path.getsize(target)
            if size > 2 * 1024 * 1024:
                tail_bytes = 512 * 1024
                with open(target, "rb") as fh:
                    fh.seek(size - tail_bytes)
                    raw = fh.read()
                return {"ok": True, "content": f"…（日志共 {round(size / 1024)} KB，只显示最后 512 KB）\n" + raw.decode("utf-8", "replace")}
            with open(target, "r", encoding="utf-8", errors="replace") as fh:
                return {"ok": True, "content": fh.read()}
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": str(exc)}

    def clear_run_logs(self, task_id: str) -> dict:
        with self.lock:
            if str(task_id) in self.running:
                return {"ok": False, "removed": 0, "error": "任务正在运行，等这次跑完再清日志"}
            try:
                d = self._task_dir(task_id)
            except ValueError:
                return {"ok": False, "removed": 0, "error": "非法的任务标识，未清理任何日志"}
            removed = 0
            for e in self._read_index(task_id):
                try:
                    name = str(e.get("file") or "")
                    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,160}", name):
                        continue
                    os.remove(os.path.join(d, name))
                    removed += 1
                except Exception:
                    pass
            self._write_index(task_id, [])
            return {"ok": True, "removed": removed}

    def reveal_run_logs(self, task_id: str) -> bool:
        try:
            d = self._task_dir(task_id)
            os.makedirs(d, exist_ok=True)
            os.startfile(d)  # type: ignore[attr-defined]
            return True
        except Exception:
            return False

    # ---------- 调度循环 ----------
    def tick(self, now: Optional[float] = None) -> None:
        now_ts = now if now is not None else time.time()
        with self.lock:
            # 1) 卡死保护：超过 2 小时强制结束（与旧版 HARD_TIMEOUT_MS 对齐）
            for run_id, session in list(self.sessions.items()):
                if now_ts - float(session.get("startedTs") or now_ts) > HARD_TIMEOUT_SEC:
                    self._append_log_file(session, f"[调度器] 运行超过 {HARD_TIMEOUT_SEC // 3600} 小时被强制终止")
                    self._finalize(session, False, f"运行超过 {HARD_TIMEOUT_SEC // 3600} 小时被强制终止", allow_retry=True, now=now_ts)
            # 2) 失败重试到点
            for task_id, (due, attempt, expected_enabled) in list(self.retry_due.items()):
                if now_ts < due:
                    continue
                self.retry_due.pop(task_id, None)
                task = self._find(task_id)
                if task is None:
                    continue
                self_disabled = task.get("type") == "once"
                if bool(task.get("enabled")) != bool(expected_enabled) and not self_disabled:
                    self._emit("workflow-log", {"message": f"⏰ 定时任务「{task.get('name', '')}」的自动重试已取消（任务已被停用）"})
                    continue
                self._trigger(task, attempt, "失败重试", now=now_ts)
            # 3) 正常到点
            for task in list(self.tasks):
                task_id = str(task["id"])
                if not task.get("enabled") or task_id in self.running or task_id in self.retry_due:
                    continue
                if task_id not in self.next_fire:
                    res = _compute_next_fire(task, now_ts)
                    if res is not None:
                        nxt, auto_disabled = res
                        if auto_disabled:
                            self._persist_best_effort()
                            self._emit_updated()
                        else:
                            self.next_fire[task_id] = nxt
                    continue
                if now_ts < self.next_fire[task_id]:
                    continue
                self.next_fire.pop(task_id, None)
                self._trigger(task, 1, "定时触发", now=now_ts)
                if task.get("type") == "once":
                    task["enabled"] = False
                    self._persist_best_effort()
                    self._emit_updated()
                else:
                    if task.get("enabled"):
                        res = _compute_next_fire(task, now_ts)
                        if res is not None and not res[1]:
                            self.next_fire[task_id] = res[0]

    def status(self) -> dict:
        with self.lock:
            return {
                "taskCount": len(self.tasks),
                "running": sorted(self.running),
                "pendingRetries": {k: {"due": v[0], "attempt": v[1]} for k, v in self.retry_due.items()},
                "nextFire": {k: v for k, v in self.next_fire.items()},
                "activeSessions": list(self.sessions.keys()),
                "storeFile": self.store_file,
                "logsRoot": self.logs_root,
            }


scheduler = Scheduler()
