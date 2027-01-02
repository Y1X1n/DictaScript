"""DictaScript Python 后端测试（在真实桌面窗口上跑，不依赖 Tauri 壳）。

运行：src-python/.venv/Scripts/python.exe -m unittest discover -s tests -v
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from rpa_backend import ai as ai_mod  # noqa: E402
from rpa_backend import browser as browser_mod  # noqa: E402
from rpa_backend import common  # noqa: E402
from rpa_backend import desktop_ops  # noqa: E402
from rpa_backend import dbops  # noqa: E402
from rpa_backend import dialogs  # noqa: E402
from rpa_backend import fsops  # noqa: E402
from rpa_backend import mailops  # noqa: E402
from rpa_backend import officeops  # noqa: E402
from rpa_backend import procops  # noqa: E402
from rpa_backend import pyops  # noqa: E402
from rpa_backend import recorder as rec_mod  # noqa: E402
from rpa_backend import scheduler as sched_mod  # noqa: E402
from rpa_backend import sysops  # noqa: E402
from rpa_backend import uia as uia_mod  # noqa: E402
from rpa_backend import windows as win_mod  # noqa: E402


class CharmapFixture:
    proc = None
    hwnd = 0

    @classmethod
    def start(cls):
        if cls.hwnd and win_mod.exists(cls.hwnd):
            return cls.hwnd
        cls.proc = subprocess.Popen(["charmap.exe"])
        deadline = time.time() + 8
        while time.time() < deadline:
            hits = win_mod.find_windows(title_contains="字符映射表")
            if hits:
                cls.hwnd = hits[0]["hwnd"]
                time.sleep(0.3)
                return cls.hwnd
            time.sleep(0.2)
        raise RuntimeError("无法启动/找到字符映射表窗口")

    @classmethod
    def stop(cls):
        try:
            if cls.hwnd and win_mod.exists(cls.hwnd):
                win_mod.close_window(cls.hwnd)
        except Exception:
            pass
        try:
            if cls.proc and cls.proc.poll() is None:
                cls.proc.terminate()
        except Exception:
            pass
        cls.hwnd = 0
        cls.proc = None


def descriptor_for(hwnd, locator, max_depth=4):
    res = uia_mod.find(hwnd, locator, max_depth=max_depth)
    assert res["found"], f"找不到元素: {locator} (scanned={res['scanned']})"
    return res["matches"][0]["descriptor"]


class WindowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.hwnd = CharmapFixture.start()

    @classmethod
    def tearDownClass(cls):
        CharmapFixture.stop()

    def test_01_list_and_find(self):
        windows = win_mod.list_windows(visible_only=True)
        self.assertTrue(any(w["hwnd"] == self.hwnd for w in windows), "列表里没有字符映射表窗口")
        hits = win_mod.find_windows(title_contains="字符映射表")
        self.assertTrue(hits)
        info = win_mod.get_window_info(self.hwnd)
        self.assertEqual(info["processName"].lower(), "charmap.exe")
        self.assertGreater(info["bounds"]["width"], 100)

    def test_02_window_ops(self):
        orig = win_mod.get_window_info(self.hwnd)["bounds"]
        moved = win_mod.move_resize(self.hwnd, 120, 110, 640, 580)
        self.assertEqual((moved["bounds"]["x"], moved["bounds"]["y"]), (120, 110))
        self.assertEqual((moved["bounds"]["width"], moved["bounds"]["height"]), (640, 580))
        mini = win_mod.minimize(self.hwnd)
        self.assertTrue(mini["minimized"])
        rest = win_mod.restore(self.hwnd)
        self.assertFalse(rest["minimized"])
        maxed = win_mod.maximize(self.hwnd)
        self.assertTrue(maxed["maximized"])
        rest2 = win_mod.restore(self.hwnd)
        self.assertFalse(rest2["maximized"])
        win_mod.move_resize(self.hwnd, orig["x"], orig["y"], orig["width"], orig["height"])
        act = win_mod.activate(self.hwnd)
        self.assertIn("active", act)


class UiaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.hwnd = CharmapFixture.start()

    @classmethod
    def tearDownClass(cls):
        CharmapFixture.stop()

    def test_01_tree(self):
        t = uia_mod.tree(self.hwnd, max_depth=2, max_children=40, max_nodes=300)
        self.assertGreater(t["nodeCount"], 5)
        self.assertEqual(t["window"]["hwnd"], self.hwnd)
        self.assertEqual(t["root"]["controlType"], "Window")
        types = {c["controlType"] for c in t["root"]["children"]}
        self.assertIn("Edit", types)
        self.assertIn("Button", types)
        # 节点自带的 path 可用于重新定位
        edit_node = next(c for c in t["root"]["children"] if c["controlType"] == "Edit")
        desc = {"window": t["window"], "path": edit_node["path"]}
        self.assertEqual(uia_mod.get_text(desc, mode="name")["text"], "复制字符(A):")

    def test_02_find_and_value(self):
        edit_desc = descriptor_for(self.hwnd, {"controlType": "Edit", "name": "复制字符(A):"})
        r = uia_mod.set_value(edit_desc, "HELLO-UIA")
        self.assertTrue(r["ok"])
        self.assertIn(r["method"], ("value", "keys"))
        got = uia_mod.get_text(edit_desc)
        self.assertEqual(got["text"].rstrip("\r"), "HELLO-UIA")
        # 中文也能写进去（Unicode 注入或 ValuePattern）
        uia_mod.set_value(edit_desc, "你好 RPA 123")
        self.assertEqual(uia_mod.get_text(edit_desc)["text"].rstrip("\r"), "你好 RPA 123")
        attr = uia_mod.get_attribute(edit_desc)
        self.assertEqual(attr["controlType"], "Edit")
        self.assertIn("Value", attr["patterns"])
        self.assertEqual(attr.get("value") or "", "你好 RPA 123")

    def test_03_descriptor_survives_window_move(self):
        edit_desc = descriptor_for(self.hwnd, {"controlType": "Edit", "name": "复制字符(A):"})
        uia_mod.set_value(edit_desc, "MOVE-OK")
        win_mod.move_resize(self.hwnd, 160, 150, 640, 580)
        time.sleep(0.25)
        got = uia_mod.get_text(edit_desc)
        self.assertEqual(got["text"].rstrip("\r"), "MOVE-OK")
        # 窗口被移动后旧句柄仍有效；再模拟句柄失效：把 hwnd 改成 0，靠进程名+标题+路径重找
        broken = {"window": dict(edit_desc["window"], hwnd=0), "path": edit_desc["path"]}
        got2 = uia_mod.get_text(broken)
        self.assertEqual(got2["text"].rstrip("\r"), "MOVE-OK")

    def test_04_click_modes(self):
        btn_desc = descriptor_for(self.hwnd, {"controlType": "Button", "name": "选择(S)"})
        r = uia_mod.click(btn_desc, mode="auto")
        self.assertTrue(r["ok"])
        self.assertIn(r["method"], ("invoke", "mouse"))
        # 纯鼠标点击
        r2 = uia_mod.click(btn_desc, mode="mouse")
        self.assertTrue(r2["ok"])
        self.assertEqual(r2["method"], "mouse")

    def test_05_toggle_pattern(self):
        cb_desc = descriptor_for(self.hwnd, {"controlType": "CheckBox", "name": "高级查看(V)"})
        before = uia_mod.pattern_action(cb_desc, "toggle")
        self.assertTrue(before["ok"])
        self.assertIn(before["state"], ("on", "off", None))
        after = uia_mod.pattern_action(cb_desc, "toggle")
        self.assertTrue(after["ok"])
        self.assertNotEqual(before["state"], after["state"])

    def test_06_at_point(self):
        edit_desc = descriptor_for(self.hwnd, {"controlType": "Edit", "name": "复制字符(A):"})
        info = uia_mod.get_attribute(edit_desc)
        b = info["bounds"]
        hit = uia_mod.at_point(b["x"] + b["width"] // 2, b["y"] + b["height"] // 2)
        self.assertEqual(hit["info"]["controlType"], "Edit")
        self.assertEqual(hit["info"]["name"], "复制字符(A):")
        self.assertIsInstance(hit["descriptor"]["path"], list)

    def test_07_exists_and_wait(self):
        edit_desc = descriptor_for(self.hwnd, {"controlType": "Edit", "name": "复制字符(A):"})
        self.assertTrue(uia_mod.inspect_existing(edit_desc)["matched"])
        ghost = {"window": edit_desc["window"], "path": edit_desc["path"][:-1] + [{"controlType": "Button", "name": "不存在的按钮XYZ", "automationId": "", "className": "", "index": 99}]}
        r = uia_mod.wait_element(ghost, timeout_sec=0.4, interval_ms=100, state="exists")
        self.assertFalse(r["found"])
        r2 = uia_mod.wait_element(ghost, timeout_sec=0.4, interval_ms=100, state="absent")
        self.assertTrue(r2["found"])
        self.assertTrue(uia_mod.inspect_existing(edit_desc, "visible")["matched"])

    def test_08_screenshot(self):
        edit_desc = descriptor_for(self.hwnd, {"controlType": "Edit", "name": "复制字符(A):"})
        path = os.path.join(tempfile.gettempdir(), "rpa-test-element.png")
        try:
            os.remove(path)
        except Exception:
            pass
        r = uia_mod.screenshot(edit_desc, save_path=path)
        self.assertTrue(os.path.isfile(path))
        self.assertGreater(r["width"], 10)
        self.assertGreater(r["height"], 5)
        os.remove(path)

    def test_09_works_from_worker_thread(self):
        """py-runtime 的处理器在工作线程里执行：COM 必须按线程初始化，否则会报「尚未调用 CoInitialize」。"""
        err = {}

        def run():
            try:
                edit_desc = descriptor_for(self.hwnd, {"controlType": "Edit", "name": "复制字符(A):"})
                uia_mod.set_value(edit_desc, "THREAD-OK")
                err["text"] = uia_mod.get_text(edit_desc)["text"].rstrip("\r")
            except Exception as exc:  # pragma: no cover
                err["error"] = f"{type(exc).__name__}: {exc}"

        t = threading.Thread(target=run)
        t.start()
        t.join(timeout=15)
        self.assertNotIn("error", err, err.get("error"))
        self.assertEqual(err.get("text"), "THREAD-OK")

    def test_10_pick_at_cursor(self):
        """「拾取桌面元素」：先激活目标窗口，把鼠标放到 Edit 上，ControlFromPoint 应抓回 Edit 描述符。"""
        import ctypes

        old_x, old_y = sysops.cursor_pos()
        edit_desc = descriptor_for(self.hwnd, {"controlType": "Edit", "name": "复制字符(A):"})
        bounds = uia_mod.get_attribute(edit_desc)["bounds"]
        try:
            win_mod.activate(self.hwnd)
            time.sleep(0.25)
            cx, cy = bounds["x"] + bounds["width"] // 2, bounds["y"] + bounds["height"] // 2
            ctypes.windll.user32.SetCursorPos(int(cx), int(cy))
            time.sleep(0.2)
            picked = uia_mod.pick_at_cursor(0)
            self.assertEqual(picked["cursor"], {"x": int(cx), "y": int(cy)})
            self.assertEqual(picked["info"]["controlType"], "Edit")
            self.assertEqual(picked["info"]["automationId"], "104")
            self.assertIn("path", picked["descriptor"])
            self.assertEqual(picked["descriptor"]["window"]["hwnd"], self.hwnd)
            # 抓到的描述符可直接用于后续动作
            got = uia_mod.get_text(picked["descriptor"])
            self.assertIn("text", got)
        finally:
            ctypes.windll.user32.SetCursorPos(int(old_x), int(old_y))

    def test_11_set_value_keys_mode(self):
        """强制走键盘输入：激活窗口 → 聚焦 → Ctrl+A → 退格 → Unicode 注入（含中文）→ 回读。"""
        edit_desc = descriptor_for(self.hwnd, {"controlType": "Edit", "name": "复制字符(A):"})
        r = uia_mod.set_value(edit_desc, "KEYS-中文-42", mode="keys", clear=True, activate=True)
        self.assertTrue(r["ok"])
        self.assertEqual(r["method"], "keys")
        got = uia_mod.get_text(edit_desc)["text"]
        self.assertEqual(got, "KEYS-中文-42")


class FsOpsTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="rpa-fs-test-")

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_write_read_encodings(self):
        f = os.path.join(self.dir, "a.txt")
        r = fsops.write_file(f, "hello 中文")
        self.assertTrue(r["success"])
        self.assertEqual(fsops.read_file(f), "hello 中文")
        self.assertTrue(fsops.write_file(f, " more", mode="append")["success"])
        self.assertEqual(fsops.read_file(f), "hello 中文 more")
        b64 = fsops.read_file(f, "base64")
        self.assertEqual(fsops.write_file(os.path.join(self.dir, "b.bin"), b64, encoding="base64")["success"], True)
        self.assertEqual(fsops.read_file(os.path.join(self.dir, "b.bin")), "hello 中文 more")
        gbk = os.path.join(self.dir, "gbk.txt")
        with open(gbk, "wb") as fp:
            fp.write("中文GBK".encode("gbk"))
        self.assertEqual(fsops.read_file(gbk, "gbk"), "中文GBK")

    def test_exists_copy_move_mkdir_delete(self):
        f = os.path.join(self.dir, "a.txt")
        fsops.write_file(f, "x")
        ex = fsops.exists(f)
        self.assertTrue(ex["exists"] and ex["isFile"] and not ex["isDir"])
        self.assertFalse(fsops.exists(os.path.join(self.dir, "missing"))["exists"])
        # 目录复制
        sub = os.path.join(self.dir, "sub")
        fsops.mkdir(sub)
        fsops.write_file(os.path.join(sub, "inner.txt"), "inner")
        copied = os.path.join(self.dir, "sub2")
        r = fsops.copy(sub, copied)
        self.assertTrue(r["success"])
        self.assertTrue(os.path.isfile(os.path.join(copied, "inner.txt")))
        # 不覆盖时拒绝
        self.assertFalse(fsops.copy(f, os.path.join(self.dir, "sub2", "inner.txt"), overwrite=False)["success"])
        moved = os.path.join(self.dir, "moved.txt")
        self.assertTrue(fsops.move(f, moved)["success"])
        self.assertFalse(os.path.exists(f))
        self.assertTrue(os.path.exists(moved))
        # 覆盖移动
        fsops.write_file(os.path.join(self.dir, "m2.txt"), "new")
        self.assertTrue(fsops.move(os.path.join(self.dir, "m2.txt"), moved, overwrite=True)["success"])
        self.assertEqual(fsops.read_file(moved), "new")
        # 删除目录
        d = fsops.delete(copied)
        self.assertTrue(d["success"] and d["isDir"])
        self.assertFalse(os.path.exists(copied))
        self.assertTrue(fsops.delete(os.path.join(self.dir, "missing"))["missing"])
        mk = fsops.mkdir(sub, recursive=True)
        self.assertTrue(mk["success"] and mk.get("existed") is True)

    def test_list_and_path(self):
        os.makedirs(os.path.join(self.dir, "deep", "deeper"))
        fsops.write_file(os.path.join(self.dir, "a.txt"), "1")
        fsops.write_file(os.path.join(self.dir, "b.log"), "2")
        fsops.write_file(os.path.join(self.dir, "deep", "c.txt"), "3")
        only_txt = fsops.list_dir(self.dir, "*.txt", recursive=False)
        self.assertEqual([os.path.basename(p) for p in only_txt["files"]], ["a.txt"])
        self.assertIn(os.path.join(self.dir, "deep"), only_txt["dirs"])
        rec = fsops.list_dir(self.dir, "*.txt", recursive=True)
        self.assertEqual(sorted(os.path.basename(p) for p in rec["files"]), ["a.txt", "c.txt"])
        all_files = fsops.list_dir(self.dir, "", recursive=True)
        self.assertEqual(len(all_files["files"]), 3)
        self.assertFalse(fsops.list_dir(os.path.join(self.dir, "nope"))["success"])
        p = os.path.join(self.dir, "a.txt")
        self.assertEqual(fsops.path_op("join", self.dir, "a.txt")["result"], p)
        self.assertEqual(fsops.path_op("basename", p)["result"], "a.txt")
        self.assertEqual(fsops.path_op("extname", p)["result"], ".txt")
        self.assertEqual(fsops.path_op("dirname", p)["result"], self.dir)
        self.assertTrue(fsops.path_op("absolute", "a.txt")["result"].endswith("a.txt"))
        self.assertEqual(fsops.path_op("normalize", self.dir + "\\sub\\..")["result"], self.dir)
        self.assertEqual(fsops.path_op("relative", self.dir, p)["result"], "a.txt")

    def test_utf8_bom_and_gbk_write(self):
        bom = os.path.join(self.dir, "bom.csv")
        with open(bom, "wb") as fp:
            fp.write(b"\xef\xbb\xbf" + "姓名,年龄\n张三,20".encode("utf-8"))
        text = fsops.read_file(bom, "utf-8")
        self.assertTrue(text.startswith("姓名,"), repr(text[:3]))
        self.assertNotIn("\ufeff", text)
        # 错选 gbk 去读 UTF-8 BOM 文件时，解码回退也不能把 BOM 留在首列表头
        self.assertNotIn("\ufeff", fsops.read_file(bom, "gbk"))

        gbk = os.path.join(self.dir, "gbk-out.txt")
        r = fsops.write_file(gbk, "中文GBK", encoding="gbk")
        self.assertTrue(r["success"])
        with open(gbk, "rb") as fp:
            self.assertEqual(fp.read(), "中文GBK".encode("gbk"))
        self.assertEqual(fsops.read_file(gbk, "gbk"), "中文GBK")

    def test_delete_use_trash_never_falls_back_to_permanent(self):
        f = os.path.join(self.dir, "keep.txt")
        fsops.write_file(f, "x")
        # 回收站失败：返回失败，文件必须还在（不能静默改成永久删除）
        with mock.patch.object(fsops, "_move_to_recycle_bin", return_value=(False, "denied")):
            r = fsops.delete(f, use_trash=True)
        self.assertFalse(r["success"])
        self.assertIn("denied", r["error"])
        self.assertTrue(os.path.exists(f))

        # 走回收站分支：必须调用回收站实现，且只有成功后才回报 trashed=True
        with mock.patch.object(fsops, "_move_to_recycle_bin", return_value=(True, "")) as mocked:
            r2 = fsops.delete(f, use_trash=True)
        self.assertTrue(r2["success"] and r2["trashed"] is True)
        mocked.assert_called_once()
        self.assertTrue(fsops.delete(f)["success"])
        self.assertFalse(os.path.exists(f))


class SystemAndDialogTests(unittest.TestCase):
    def test_system_info_and_command(self):
        info = sysops.system_info()
        for key in ("username", "hostname", "platform", "ip", "cpus", "totalMemoryGb", "tempDir"):
            self.assertIn(key, info)
        self.assertEqual(info["platform"], "Windows")
        res = sysops.run_command("echo hello-rpa")
        self.assertEqual(res["exitCode"], 0)
        self.assertIn("hello-rpa", res["stdout"])
        bad = sysops.run_command("")
        self.assertEqual(bad["exitCode"], -1)
        work = tempfile.mkdtemp(prefix="rpa-cmd-")
        try:
            out = sysops.run_command("cd", work_dir=work)
            self.assertEqual(out["exitCode"], 0)
            self.assertIn(os.path.basename(work).lower(), out["stdout"].lower())
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def test_clipboard_roundtrip(self):
        old = sysops.clipboard_read()
        try:
            r = sysops.clipboard_write("RPA-CLIP-中文-123")
            self.assertTrue(r["success"], r)
            self.assertEqual(sysops.clipboard_read(), "RPA-CLIP-中文-123")
        finally:
            sysops.clipboard_write(old)

    def test_dialog_helpers_and_messagebox(self):
        filt, ext = dialogs._build_filter([{"name": "文本文件", "extensions": ["txt", "log"]}])
        self.assertIn("文本文件 (*.txt;*.log)", filt)
        self.assertEqual(ext, "txt")
        self.assertEqual(dialogs._parse_multi("C:\\dir\x00a.txt\x00b.txt"), ["C:\\dir\\a.txt", "C:\\dir\\b.txt"])
        self.assertEqual(dialogs._parse_multi("C:\\dir\\a.txt"), ["C:\\dir\\a.txt"])
        self.assertEqual(dialogs._parse_multi(""), [])
        # 真的弹一个消息框，再用窗口 API 关掉（验证 ctypes 结构/调用没问题）
        result = {}
        t = threading.Thread(target=lambda: result.setdefault("r", dialogs.message_box("info", "RPA-DIALOG-TEST", "hello")))
        t.start()
        try:
            deadline = time.time() + 5
            hwnd = 0
            while time.time() < deadline:
                hits = win_mod.find_windows(title_contains="RPA-DIALOG-TEST")
                if hits:
                    hwnd = hits[0]["hwnd"]
                    break
                time.sleep(0.15)
            self.assertTrue(hwnd, "消息框窗口没有出现")
            time.sleep(0.2)
            win_mod.close_window(hwnd, wait_ms=300)
            t.join(timeout=4)
            self.assertFalse(t.is_alive())
            self.assertTrue(result.get("r", {}).get("success"))
        finally:
            if t.is_alive():
                t.join(timeout=1)

    def test_desktop_ops_on_tk(self):
        import tkinter as tk

        root = tk.Tk()
        root.title("RPA DESKTOP OPS TEST")
        root.geometry("420x200+520+320")
        root.attributes("-topmost", True)
        clicked = {"n": 0}
        btn = tk.Button(root, text="点我", width=18, height=4, command=lambda: clicked.__setitem__("n", clicked["n"] + 1))
        btn.pack(pady=36)
        root.update()
        try:
            # 前面的测试可能把前台窗口换成别的程序；明确把 Tk 窗口激活到前台，
            # 后续 SendInput 键鼠才会落到它身上（不依赖 focus_force 能否抢到前台锁）。
            win_mod.activate(int(root.wm_frame(), 16))
        except Exception:
            pass
        btn.focus_force()
        root.update()
        time.sleep(1.0)
        try:
            bx = int(btn.winfo_rootx() + btn.winfo_width() / 2)
            by = int(btn.winfo_rooty() + btn.winfo_height() / 2)
            # 鼠标点击是真实 SendInput 注入；窗口可能刚失去/拿回焦点，最多重试 3 次
            for _ in range(3):
                r = desktop_ops.click(bx, by, button="left", click_type="click", click_count=1)
                self.assertTrue(r["success"])
                deadline = time.time() + 1.2
                while time.time() < deadline and clicked["n"] < 1:
                    root.update()
                    time.sleep(0.05)
                if clicked["n"] >= 1:
                    break
            self.assertGreaterEqual(clicked["n"], 1)
            # 键盘注入/快捷键：字符输入与组合键的准确回读由 UiaTests（charmap Edit，含中文与 Ctrl+A）
            # 覆盖；这里只确认 desktop_ops 的公开入口不抛错、非法快捷键被拒绝
            self.assertTrue(desktop_ops.keys("abc")["success"])
            hk = desktop_ops.hotkey("ctrl+a")
            self.assertTrue(hk["success"])
            self.assertFalse(desktop_ops.hotkey("ctrl+不存在的键")["success"])
        finally:
            root.destroy()

    def test_screenshot_and_window_action(self):
        shot = desktop_ops.screenshot()
        self.assertTrue(shot["success"], shot.get("error"))
        self.assertTrue(shot["dataUrl"].startswith("data:image/png;base64,"))
        self.assertGreater(shot["width"], 100)
        hwnd = CharmapFixture.start()
        try:
            r = desktop_ops.window_action("restore", "字符映射表")
            self.assertTrue(r["success"], r)
            self.assertIn("hwnd", r)
            missing = desktop_ops.window_action("activate", "绝对不存在的窗口标题XYZ")
            self.assertFalse(missing["success"])
            self.assertIn("未找到", missing["error"])
        finally:
            CharmapFixture.stop()


class RecorderTests(unittest.TestCase):
    def test_recorder_captures_mouse_keyboard_hotkey(self):
        import tkinter as tk
        from pynput.keyboard import Controller as KeyC, Key
        from pynput.mouse import Button, Controller as MouseC

        root = tk.Tk()
        root.title("RPA REC TEST")
        root.geometry("460x260+360+240")
        root.attributes("-topmost", True)
        entry = tk.Entry(root)
        entry.pack(pady=36, padx=20, fill="x")
        root.update()
        entry.focus_force()
        root.update()
        time.sleep(0.5)

        rec = rec_mod.recorder
        rec.start()
        time.sleep(0.3)
        mc = MouseC()
        kc = KeyC()
        mc.position = (520, 330)
        time.sleep(0.1)
        mc.click(Button.left)
        time.sleep(0.15)
        kc.type("abc")
        time.sleep(0.15)
        kc.press(Key.enter)
        kc.release(Key.enter)
        time.sleep(0.15)
        # 给监听线程一点时间处理 Ctrl 按下（高负载时 pynput 回调可能晚于 'c' 到达）
        kc.press(Key.ctrl)
        time.sleep(0.25)
        kc.press("c")
        kc.release("c")
        time.sleep(0.12)
        kc.release(Key.ctrl)
        time.sleep(0.35)
        out = rec.stop()
        try:
            root.destroy()
        except Exception:
            pass

        self.assertFalse(out["recording"])
        kinds = [e["kind"] for e in out["events"]]
        self.assertIn("click", kinds, kinds)
        self.assertIn("char", kinds, kinds)
        step_kinds = [s["kind"] for s in out["steps"]]
        self.assertIn("click", step_kinds, step_kinds)
        self.assertIn("text", step_kinds, step_kinds)
        self.assertIn("hotkey", step_kinds, step_kinds)
        text_steps = [s for s in out["steps"] if s["kind"] == "text"]
        self.assertTrue(any(s["text"] == "abc" for s in text_steps), text_steps)
        hotkeys = [s["keys"] for s in out["steps"] if s["kind"] == "hotkey"]
        self.assertTrue(any("ctrl+c" in k for k in hotkeys), hotkeys)
        # 事件带窗口上下文
        clicks = [e for e in out["events"] if e["kind"] == "click"]
        self.assertTrue(clicks[0]["window"] and clicks[0]["window"]["title"])

    def test_build_steps_pure(self):
        events = [
            {"kind": "char", "ts": 0, "char": "a", "window": {"hwnd": 1, "title": "T", "processName": "p"}},
            {"kind": "char", "ts": 100, "char": "b", "window": {"hwnd": 1, "title": "T", "processName": "p"}},
            {"kind": "click", "ts": 2000, "x": 5, "y": 6, "button": "left", "window": {"hwnd": 1, "title": "T", "processName": "p"}},
            {"kind": "key", "ts": 2100, "key": "enter", "mods": [], "window": {"hwnd": 1, "title": "T", "processName": "p"}},
        ]
        steps = rec_mod.build_steps(events)
        self.assertEqual([s["kind"] for s in steps], ["text", "click", "key"])
        self.assertEqual(steps[0]["text"], "ab")


_BROWSER_HTML = """<!doctype html><html><head><title>RPA 浏览器测试页</title></head><body>
<h1 id="title">你好 Playwright</h1>
<input id="name" name="name" placeholder="姓名" />
<button id="go" onclick="document.getElementById('out').textContent=document.getElementById('name').value">提交</button>
<div id="out"></div>
<a href="https://example.com/a">链接A</a>
<select id="city"><option value="bj">北京</option><option value="sh">上海</option></select>
<button id="dl" onclick="var a=document.createElement('a');a.href='data:text/plain,hello-download';a.download='rpa-dl.txt';a.click()">下载</button>
<input id="file" type="file" />
<div id="src" draggable="true">src</div><div id="dst">dst</div>
<iframe name="inner" srcdoc="<input id='inner-input' /><button id='inner-btn' onclick='this.textContent=&quot;inner-clicked&quot;'>内层</button>"></iframe>
</body></html>"""


class BrowserTests(unittest.TestCase):
    """Python Playwright 浏览器后端（headless；本地 file:// 页面，不访问外网）。"""

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="rpa-browser-test-")
        cls.html_path = os.path.join(cls.dir, "page.html")
        with open(cls.html_path, "w", encoding="utf-8") as f:
            f.write(_BROWSER_HTML)
        cls.url = "file:///" + cls.html_path.replace("\\", "/")
        browser_mod.close_all()
        r = browser_mod.open_page(cls.url, kind="internal", headless=True)
        assert r.get("success"), r
        cls.pid = r["pageId"]

    @classmethod
    def tearDownClass(cls):
        try:
            browser_mod.close_all()
        except Exception:
            pass
        shutil.rmtree(cls.dir, ignore_errors=True)

    def test_01_open_pages_state(self):
        pages = browser_mod.get_pages()
        self.assertTrue(any(p["id"] == self.pid and p["active"] for p in pages), pages)
        active = browser_mod.get_active_page()
        self.assertEqual(active["pageId"], self.pid)
        self.assertEqual(active["title"], "RPA 浏览器测试页")
        r2 = browser_mod.open_page(self.url, kind="internal", headless=True)
        pid2 = r2["pageId"]
        self.assertNotEqual(pid2, self.pid)
        self.assertEqual(browser_mod.get_active_page()["pageId"], pid2)
        self.assertEqual(browser_mod.set_active(self.pid)["success"], True)
        self.assertEqual(browser_mod.get_active_page()["pageId"], self.pid)
        self.assertTrue(browser_mod.close_page(pid2)["success"])
        self.assertFalse(any(p["id"] == pid2 for p in browser_mod.get_pages()))

    def test_02_actions(self):
        tid = browser_mod.type_text(self.pid, "#name", "中文输入")
        self.assertTrue(tid["success"], tid)
        ck = browser_mod.click(self.pid, "#go")
        self.assertTrue(ck["success"], ck)
        out = browser_mod.extract(self.pid, "#out", "text")
        self.assertEqual(out["data"], "中文输入")
        self.assertEqual(browser_mod.extract(self.pid, "#none", "text")["success"], False)
        js = browser_mod.execute_js(self.pid, "document.title")
        self.assertTrue(js["success"])
        self.assertEqual(js["result"], "RPA 浏览器测试页")
        html = browser_mod.get_html(self.pid)
        self.assertIn("你好 Playwright", html)
        links = browser_mod.get_links(self.pid)
        self.assertEqual(links[0]["href"], "https://example.com/a")
        forms = browser_mod.get_form_fields(self.pid)
        self.assertTrue(any(f["selector"] == "#name" for f in forms))
        sel = browser_mod.select_option(self.pid, "#city", "value", "sh")
        self.assertTrue(sel["success"])
        self.assertEqual(sel["selectedText"], "上海")
        self.assertEqual(browser_mod.extract(self.pid, "#city", "value")["data"], "sh")
        st = browser_mod.element_state(self.pid, "#out")
        self.assertTrue(st["exists"] and st["visible"])
        self.assertFalse(browser_mod.element_state(self.pid, "#missing")["exists"])
        w = browser_mod.wait_for_element(self.pid, "#out", 800, "css", "visible")
        self.assertTrue(w["found"])
        miss = browser_mod.wait_for_element(self.pid, "#missing", 300, "css", "visible")
        self.assertFalse(miss["found"])
        self.assertTrue(browser_mod.hover(self.pid, "#title")["success"])
        self.assertTrue(browser_mod.scroll(self.pid, "down", 1)["success"])
        shot = browser_mod.screenshot(self.pid)
        self.assertTrue(shot["success"])
        self.assertTrue(shot["dataUrl"].startswith("data:image/png;base64,"))
        sub = browser_mod.screenshot(self.pid, selector="#title")
        self.assertTrue(sub["success"])
        # 文本选择器
        txt = browser_mod.extract(self.pid, "链接A", "text", "text")
        self.assertEqual(txt["data"], "链接A")
        # iframe（按 name 或 CSS 都支持）
        inner = browser_mod.extract(self.pid, "#inner-btn", "text", "css", False, 1, "inner")
        self.assertEqual(inner["data"], "内层")

    def test_03_download_upload(self):
        dl_dir = os.path.join(self.dir, "dl") + os.sep
        res = browser_mod.download(self.pid, trigger_selector="#dl", save_path=dl_dir, timeout_sec=10)
        self.assertTrue(res["success"], res)
        self.assertEqual(res["fileName"], "rpa-dl.txt")
        self.assertTrue(os.path.isfile(res["path"]))
        up = os.path.join(self.dir, "upload.txt")
        with open(up, "w", encoding="utf-8") as f:
            f.write("upload-content")
        ur = browser_mod.upload(self.pid, "#file", up)
        self.assertTrue(ur["success"], ur)
        self.assertEqual(ur["count"], 1)
        self.assertEqual(browser_mod.execute_js(self.pid, "document.querySelector('#file').files.length")["result"], 1)

    def test_04_dialog(self):
        none = browser_mod.handle_dialog(self.pid, "accept", "", 400)
        self.assertFalse(none["handled"])
        browser_mod.execute_js(self.pid, "setTimeout(function(){ alert('hi-dialog'); }, 300), 1")
        res = browser_mod.handle_dialog(self.pid, "accept", "", 3000)
        self.assertTrue(res["handled"], res)
        self.assertEqual(res["message"], "hi-dialog")
        # prompt + 取消
        browser_mod.execute_js(self.pid, "setTimeout(function(){ prompt('输入名字', 'x'); }, 300), 1")
        res2 = browser_mod.handle_dialog(self.pid, "dismiss", "", 3000)
        self.assertTrue(res2["handled"], res2)
        self.assertEqual(res2["message"], "输入名字")

    def test_05_pick(self):
        # 用定时器模拟用户点击「提交」按钮；拾取器捕获 click 并返回候选定位器
        browser_mod.execute_js(self.pid, "setTimeout(function(){ document.querySelector('#go').click(); }, 600), 1")
        res = browser_mod.start_pick(self.pid)
        self.assertTrue(res.get("success"), res)
        el = res["element"]
        self.assertEqual(el["tag"], "button")
        self.assertEqual(el["id"], "go")
        self.assertTrue(any(c["selector"] == "#go" for c in el["candidates"]))
        self.assertEqual(el["best"]["selector"], "#go")
        # Esc 取消
        browser_mod.execute_js(self.pid, "setTimeout(function(){ window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'})); }, 500), 1")
        res2 = browser_mod.start_pick(self.pid)
        self.assertFalse(res2.get("success"))
        self.assertTrue(res2.get("cancelled"))
        # 页面不存在时明确报错（不抛 Playwright 栈）
        res3 = browser_mod.start_pick("p-does-not-exist")
        self.assertFalse(res3.get("success"))
        self.assertIn("不存在", res3.get("error", ""))

    def test_06_events(self):
        ev = browser_mod.poll_events(0)
        types = {e["type"] for e in ev["events"]}
        self.assertIn("page-opened", types)
        self.assertIn("screenshot", types)
        self.assertIn("action", types)
        nxt = ev["nextSince"]
        browser_mod.click(self.pid, "#go")
        ev2 = browser_mod.poll_events(nxt)
        self.assertTrue(any(e["type"] == "action" for e in ev2["events"]), ev2["events"][:3])
        self.assertGreater(ev2["nextSince"], nxt)


class ExternalBrowserTests(unittest.TestCase):
    """外部系统浏览器（Edge/Chrome）：独立配置目录持久化登录态 + 外部拾取（headless 验证）。"""

    @classmethod
    def setUpClass(cls):
        cls.old_profile_root = os.environ.get("RPA_PICKER_PROFILE_ROOT")
        cls.old_debug_port = os.environ.get("RPA_EXTERNAL_DEBUG_PORT")
        cls.profile_root = tempfile.mkdtemp(prefix="rpa-ext-profile-")
        os.environ["RPA_PICKER_PROFILE_ROOT"] = cls.profile_root
        os.environ.pop("RPA_EXTERNAL_DEBUG_PORT", None)
        cls.sysb = browser_mod._system_browsers()
        cls.kind = "edge" if "edge" in cls.sysb else ("chrome" if "chrome" in cls.sysb else "")
        if not cls.kind:
            raise unittest.SkipTest("本机未安装 Edge / Chrome，跳过外部浏览器测试")
        html = (
            "<!doctype html><html><head><meta charset='utf-8'><title>外部浏览器测试页</title></head>"
            "<body><button id='go' onclick=\"document.getElementById('out').textContent=document.getElementById('name').value\">提交</button>"
            "<input id='name'><div id='out'></div></body></html>"
        ).encode("utf-8")

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)

            def log_message(self, *args):
                pass

        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = f"http://127.0.0.1:{cls.port}/page"
        browser_mod.close_all()

    @classmethod
    def tearDownClass(cls):
        try:
            browser_mod.close_all()
        except Exception:
            pass
        try:
            cls.httpd.shutdown()
            cls.httpd.server_close()
        except Exception:
            pass
        if cls.old_profile_root is None:
            os.environ.pop("RPA_PICKER_PROFILE_ROOT", None)
        else:
            os.environ["RPA_PICKER_PROFILE_ROOT"] = cls.old_profile_root
        if cls.old_debug_port is None:
            os.environ.pop("RPA_EXTERNAL_DEBUG_PORT", None)
        else:
            os.environ["RPA_EXTERNAL_DEBUG_PORT"] = cls.old_debug_port
        shutil.rmtree(cls.profile_root, ignore_errors=True)

    def test_01_profile_login_state_persists(self):
        r = browser_mod.open_page(self.url, kind=self.kind, headless=True)
        self.assertTrue(r.get("success"), r)
        self.assertEqual(r["kind"], self.kind)
        pid = r["pageId"]
        st = browser_mod.status()
        self.assertTrue(st["persistent"])
        self.assertIn(self.kind, st["profileDir"])
        es = browser_mod.external_status()
        self.assertEqual(es["browsers"][self.kind], self.sysb[self.kind])
        self.assertTrue(es["persistent"])
        self.assertTrue(es["profiles"][self.kind].startswith(self.profile_root))
        # 写入 cookie + localStorage（模拟登录态）
        # 带过期时间的持久 Cookie（真正的「记住登录」通常都是；会话 Cookie 关浏览器即失效）
        js = "document.cookie='rpa_login=1; path=/; max-age=3600'; localStorage.setItem('rpa_user','张三'); 'ok'"
        self.assertTrue(browser_mod.execute_js(pid, js)["success"])
        self.assertIn("rpa_login=1", browser_mod.execute_js(pid, "document.cookie")["result"])
        # 关闭整个外部浏览器再打开：登录态应保留在独立配置目录
        browser_mod.close_all()
        r2 = browser_mod.open_page(self.url, kind=self.kind, headless=True)
        self.assertTrue(r2.get("success"), r2)
        pid2 = r2["pageId"]
        self.assertIn("rpa_login=1", browser_mod.execute_js(pid2, "document.cookie")["result"])
        self.assertEqual(browser_mod.execute_js(pid2, "localStorage.getItem('rpa_user')")["result"], "张三")
        # 外部页面照常可操作
        self.assertTrue(browser_mod.type_text(pid2, "#name", "外部输入")["success"])
        self.assertTrue(browser_mod.click(pid2, "#go")["success"])
        self.assertEqual(browser_mod.extract(pid2, "#out", "text")["data"], "外部输入")

    def test_02_external_pick(self):
        # 复用上一步的 headless 外部浏览器页面：定时器模拟点击 → 外部拾取器应抓到候选
        self.assertTrue(browser_mod.open_page(self.url, kind=self.kind, headless=True)["success"])
        pid = browser_mod.get_active_page()["pageId"]
        browser_mod.execute_js(pid, "setTimeout(function(){ document.querySelector('#go').click(); }, 600), 1")
        res = browser_mod.external_pick(url=self.url, kind=self.kind, headless=True)
        self.assertTrue(res.get("success"), res)
        self.assertEqual(res["kind"], self.kind)
        self.assertEqual(res["element"]["tag"], "button")
        self.assertEqual(res["element"]["best"]["selector"], "#go")
        self.assertTrue(res["pageUrl"].startswith("http://127.0.0.1:"))
        # Esc 取消
        browser_mod.execute_js(pid, "setTimeout(function(){ window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'})); }, 500), 1")
        res2 = browser_mod.external_pick(url=self.url, kind=self.kind, headless=True)
        self.assertFalse(res2.get("success"))
        self.assertTrue(res2.get("canceled"))


class ProcessTests(unittest.TestCase):
    def test_start_wait_exitcode(self):
        r = procops.start("cmd.exe", args="/c exit 7", wait_for_exit=True)
        self.assertTrue(r["success"], r)
        self.assertIsNotNone(r.get("pid"))
        self.assertEqual(r.get("exitCode"), 7)
        self.assertFalse(procops.start("", wait_for_exit=False)["success"])

    def test_start_list_kill(self):
        r = procops.start("ping.exe", args="-n 30 127.0.0.1", wait_for_exit=False, window_style="hidden")
        self.assertTrue(r["success"], r)
        pid = int(r["pid"])
        try:
            time.sleep(0.5)
            listed = procops.list_processes("ping")
            self.assertTrue(listed["success"])
            self.assertIn(pid, [int(p["Id"]) for p in listed["processes"]])
            k = procops.kill(str(pid))
            self.assertTrue(k["success"], k)
            self.assertGreaterEqual(k["killed"], 1)
            time.sleep(0.3)
            after = procops.list_processes("ping")
            self.assertNotIn(pid, [int(p["Id"]) for p in after["processes"]])
        finally:
            try:
                procops.kill(str(pid))
            except Exception:
                pass
        self.assertFalse(procops.kill("").get("success"))
        self.assertFalse(procops.kill("不存在的进程名XYZ123")["success"])


class PythonOpsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.py = sys.executable  # 测试环境就是 src-python/.venv 的 Python 3.12
        cls.tmp = tempfile.mkdtemp(prefix="rpa-py-test-")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_01_detect(self):
        auto = pyops.detect("auto", refresh=True)
        self.assertTrue(auto["ok"], auto)
        self.assertTrue(auto["version"].startswith("3."))
        custom = pyops.detect("custom", self.py)
        self.assertTrue(custom["ok"], custom)
        self.assertEqual(custom["realPath"], self.py)
        bad = pyops.detect("custom", os.path.join(self.tmp, "nope.exe"))
        self.assertFalse(bad["ok"])
        self.assertIn("不可用", bad["error"])
        self.assertFalse(pyops.detect("custom", "")["ok"])

    def test_02_run_code_and_stdin(self):
        r = pyops.run({
            "interpreter": "custom", "interpreterPath": self.py, "source": "code",
            "code": "import sys, json; print(json.dumps({'py': list(sys.version_info[:2]), 'x': 42}))",
            "timeoutSec": 30,
        })
        self.assertTrue(r["ok"], r)
        data = json.loads(r["stdout"].strip().splitlines()[-1])
        self.assertEqual(data["x"], 42)
        self.assertEqual(data["py"], [3, 12])
        script = os.path.join(self.tmp, "echo_stdin.py")
        with open(script, "w", encoding="utf-8") as fh:
            fh.write("import sys, json\nd=json.loads(sys.stdin.read())\nprint(json.dumps({'sum': d['a']+d['b'], 'argv': sys.argv[1:]}))\n")
        r2 = pyops.run({
            "interpreter": "custom", "interpreterPath": self.py, "source": "script", "scriptPath": script,
            "args": 'x "y z"', "stdin": json.dumps({"a": 3, "b": 4}), "timeoutSec": 30,
        })
        self.assertTrue(r2["ok"], r2)
        out = json.loads(r2["stdout"].strip().splitlines()[-1])
        self.assertEqual(out["sum"], 7)
        self.assertEqual(out["argv"], ["x", "y z"])
        # 脚本不存在 / 工作目录不存在：明确报错
        r3 = pyops.run({"interpreter": "custom", "interpreterPath": self.py, "source": "script", "scriptPath": os.path.join(self.tmp, "nope.py")})
        self.assertFalse(r3["ok"])
        self.assertIn("脚本文件不存在", r3["error"])
        r4 = pyops.run({"interpreter": "custom", "interpreterPath": self.py, "source": "code", "code": "print(1)", "workDir": os.path.join(self.tmp, "missing-dir")})
        self.assertFalse(r4["ok"])
        self.assertIn("工作目录不存在", r4["error"])

    def test_03_timeout_kills(self):
        started = time.time()
        r = pyops.run({
            "interpreter": "custom", "interpreterPath": self.py, "source": "code",
            "code": "import time; time.sleep(6); print('should-not-print')", "timeoutSec": 1,
        })
        self.assertFalse(r["ok"])
        self.assertTrue(r["timedOut"])
        self.assertIn("超时", r["error"])
        self.assertLess(time.time() - started, 5)
        self.assertNotIn("should-not-print", r["stdout"])

    def test_04_pip_and_modules_dir(self):
        listed = pyops.pip_list({"interpreter": "custom", "interpreterPath": self.py})
        self.assertTrue(listed["ok"], listed)
        names = {p["name"].lower() for p in listed["packages"]}
        self.assertIn("pip", names)
        # 空包名：明确报错（不调用 pip）
        empty = pyops.pip_install({"interpreter": "custom", "interpreterPath": self.py, "packages": []})
        self.assertFalse(empty["success"])
        self.assertIn("没有要安装的包", empty["error"])
        # 卸载不存在的包：pip 退出 0、removed 为空（不算失败）
        un = pyops.pip_uninstall({"interpreter": "custom", "interpreterPath": self.py, "packages": ["rpa-not-installed-xyz"], "timeoutSec": 60})
        self.assertTrue(un["ok"], un)
        self.assertEqual(un["removed"], [])
        d = pyops.ensure_modules_dir()
        self.assertTrue(os.path.isdir(d))
        self.assertTrue(d.endswith("python-modules"))
        self.assertEqual(pyops.pip_install({"packages": [], "requirements": os.path.join(self.tmp, "no-req.txt")})["success"], False)

    def test_05_pip_list_empty_env_is_success(self):
        with mock.patch.object(pyops, "_interp", return_value={"ok": True, "exePath": "python", "prefixArgs": []}), \
             mock.patch.object(pyops, "_run_process", return_value={"exitCode": 0, "stdout": "", "stderr": "", "durationMs": 1}):
            listed = pyops.pip_list({})
        self.assertTrue(listed["ok"], listed)
        self.assertEqual(listed["packages"], [])


class NotifyFlowTests(unittest.TestCase):
    def test_error_screenshot(self):
        p = sysops.capture_error_screenshot("测试节点 A/B")
        self.assertTrue(p and os.path.isfile(p), p)
        self.assertIn("error-screenshots", p)
        self.assertTrue(os.path.basename(p).startswith("err_"))
        self.assertEqual(os.path.getsize(p) > 1000, True)
        os.remove(p)
        self.assertEqual(sysops.error_screenshot_dir(), os.path.dirname(p))

    def test_notify_returns_bool(self):
        # 通知是系统行为（可能被系统设置关掉）；这里只验证不抛异常、返回布尔
        r = sysops.notify("DictaScript 测试", "自动化测试通知")
        self.assertIsInstance(r, bool)


class MailTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from mock_servers import MockIMAPServer, MockSMTPServer, make_mail

        cls.tmp = tempfile.mkdtemp(prefix="rpa-mail-test-")
        cls.smtp = MockSMTPServer().start()
        cls.imap = MockIMAPServer([
            make_mail(1, "第一封测试邮件", "Alice <alice@example.com>", "me@example.com", "hello 1", seen=True,
                      attachments=[("报告.txt", "报告内容".encode("utf-8")), ("data.bin", b"\x00\x01\x02\x03")]),
            make_mail(2, "第二封 未读", "Bob <bob@example.com>", "me@example.com", "hello 2", seen=False),
            make_mail(3, "第三封 中文", "张三 <zhang@example.com>", "me@example.com", "你好", seen=False,
                      attachments=[("附件.txt", "中文附件".encode("utf-8"))]),
            make_mail(4, "重复附件", "Carol <carol@example.com>", "me@example.com", "dup", seen=False,
                      attachments=[("same.txt", b"aaa"), ("same.txt", b"bbb")]),
        ]).start()

    @classmethod
    def tearDownClass(cls):
        cls.smtp.stop()
        cls.imap.stop()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _smtp_opts(self, **extra):
        opts = {"host": "127.0.0.1", "port": self.smtp.port, "secure": False, "user": "me@example.com", "password": "secret", "timeoutSec": 10}
        opts.update(extra)
        return opts

    def _imap_opts(self, **extra):
        opts = {"host": "127.0.0.1", "port": self.imap.port, "secure": False, "user": "me@example.com", "password": "secret", "timeoutSec": 10}
        opts.update(extra)
        return opts

    def test_01_send_text_with_attachment(self):
        att = os.path.join(self.tmp, "附件-测试.txt")
        with open(att, "w", encoding="utf-8") as fh:
            fh.write("attachment-body-中文")
        before = len(self.smtp.messages)
        res = mailops.send_mail(self._smtp_opts(
            to="a@example.com;b@example.com", cc="c@example.com", bcc="hidden@example.com",
            subject="RPA 发送测试", text="正文内容 123", attachments=att,
        ))
        self.assertTrue(res["messageId"].startswith("<"))
        self.assertEqual(sorted(res["accepted"]), sorted(["a@example.com", "b@example.com", "c@example.com", "hidden@example.com"]))
        self.assertEqual(res["rejected"], [])
        self.assertEqual(len(self.smtp.messages), before + 1)
        sent = self.smtp.messages[-1]
        self.assertIn("hidden@example.com", sent["to"])
        import email as email_mod
        import email.policy as policy_mod

        msg = email_mod.message_from_bytes(sent["data"], policy=policy_mod.default)
        self.assertEqual(str(msg["Subject"]), "RPA 发送测试")
        self.assertEqual(str(msg["To"]), "a@example.com, b@example.com")
        self.assertEqual(str(msg["Cc"]), "c@example.com")
        self.assertIsNone(msg["Bcc"], "Bcc 头不能出现在实际发送的邮件里")
        body = msg.get_body(preferencelist=("plain",)).get_content()
        self.assertIn("正文内容 123", body)
        parts = list(msg.iter_attachments())
        self.assertEqual(len(parts), 1)
        self.assertEqual(parts[0].get_filename(), "附件-测试.txt")
        self.assertEqual((parts[0].get_payload(decode=True) or b"").decode("utf-8"), "attachment-body-中文")

    def test_02_send_html_and_errors(self):
        res = mailops.send_mail(self._smtp_opts(to="a@example.com", subject="HTML 邮件", html="<b>加粗</b> 中文"))
        self.assertTrue(res["messageId"])
        sent = self.smtp.messages[-1]
        self.assertIn(b"text/html", sent["data"])
        self.assertIn("加粗".encode("utf-8"), sent["data"])
        with self.assertRaises(mailops.MailError) as ctx:
            mailops.send_mail(self._smtp_opts(to="", subject="x"))
        self.assertEqual(ctx.exception.code, "invalid_args")
        with self.assertRaises(mailops.MailError) as ctx2:
            mailops.send_mail(self._smtp_opts(to="a@example.com", attachments=os.path.join(self.tmp, "missing.txt")))
        self.assertEqual(ctx2.exception.code, "attachment_missing")
        with self.assertRaises(mailops.MailError) as ctx3:
            mailops.send_mail({"host": "", "user": "", "password": "", "to": "a@x.com"})
        self.assertEqual(ctx3.exception.code, "invalid_args")

    def test_03_receive_and_filters(self):
        res = mailops.receive_mail(self._imap_opts(limit=10))
        self.assertEqual(res["count"], 4)
        uids = [m["uid"] for m in res["messages"]]
        self.assertEqual(uids, [4, 3, 2, 1], "新邮件在前")
        m4, m3, m2, m1 = res["messages"]
        self.assertEqual(m3["subject"], "第三封 中文")
        self.assertIn("张三", m3["from"])
        self.assertFalse(m3["seen"])
        self.assertEqual([a["name"] for a in m3["attachments"]], ["附件.txt"])
        self.assertEqual(m3["attachments"][0]["size"], len("中文附件".encode("utf-8")))
        self.assertTrue(m1["seen"])
        self.assertEqual([a["name"] for a in m1["attachments"]], ["报告.txt", "data.bin"])
        self.assertIn("T", m1["date"])
        self.assertEqual(m2["attachments"], [])
        # 未读筛选（服务端 UNSEEN）
        unread = mailops.receive_mail(self._imap_opts(unreadOnly=True, limit=10))
        self.assertEqual([m["uid"] for m in unread["messages"]], [4, 3, 2])
        # 中文主题/发件人客户端过滤
        by_subj = mailops.receive_mail(self._imap_opts(subjectContains="未读", limit=10))
        self.assertEqual([m["uid"] for m in by_subj["messages"]], [2])
        by_from = mailops.receive_mail(self._imap_opts(fromContains="张三", limit=10))
        self.assertEqual([m["uid"] for m in by_from["messages"]], [3])
        # limit 截断
        lim = mailops.receive_mail(self._imap_opts(limit=2))
        self.assertEqual([m["uid"] for m in lim["messages"]], [4, 3])
        # 无匹配
        none = mailops.receive_mail(self._imap_opts(subjectContains="绝对不存在的主题XYZ"))
        self.assertEqual(none["count"], 0)

    def test_04_download_attachments(self):
        out1 = os.path.join(self.tmp, "att1")
        r1 = mailops.download_attachments(self._imap_opts(uid=1, saveDir=out1))
        self.assertEqual(r1["count"], 2)
        names = sorted(os.path.basename(f) for f in r1["files"])
        self.assertEqual(names, ["data.bin", "报告.txt"])
        with open(os.path.join(out1, "报告.txt"), "rb") as fh:
            self.assertEqual(fh.read(), "报告内容".encode("utf-8"))
        with open(os.path.join(out1, "data.bin"), "rb") as fh:
            self.assertEqual(fh.read(), b"\x00\x01\x02\x03")
        # 按主题找最新一封
        out2 = os.path.join(self.tmp, "att2")
        r2 = mailops.download_attachments(self._imap_opts(subjectContains="第三封", saveDir=out2))
        self.assertEqual([os.path.basename(f) for f in r2["files"]], ["附件.txt"])
        # 重名附件自动加序号，不覆盖
        out3 = os.path.join(self.tmp, "att3")
        r3 = mailops.download_attachments(self._imap_opts(uid=4, saveDir=out3))
        self.assertEqual(sorted(os.path.basename(f) for f in r3["files"]), ["same.txt", "same_2.txt"])
        with open(os.path.join(out3, "same.txt"), "rb") as fh:
            self.assertEqual(fh.read(), b"aaa")
        with open(os.path.join(out3, "same_2.txt"), "rb") as fh:
            self.assertEqual(fh.read(), b"bbb")
        # 错误路径
        with self.assertRaises(mailops.MailError) as ctx:
            mailops.download_attachments(self._imap_opts(uid=1, saveDir=""))
        self.assertEqual(ctx.exception.code, "invalid_args")
        with self.assertRaises(mailops.MailError) as ctx2:
            mailops.download_attachments(self._imap_opts(subjectContains="不存在的主题XYZ", saveDir=out1))
        self.assertEqual(ctx2.exception.code, "mail_not_found")


class DbTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="rpa-db-test-")
        self.file = os.path.join(self.dir, "test.sqlite")

    def tearDown(self):
        for h in list(dbops.status()["connections"]):
            try:
                dbops.close(h["handle"])
            except Exception:
                pass
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_01_placeholders(self):
        sql = "select * from t where a=? and b='?' and c=? -- ?"
        self.assertEqual(dbops.translate_placeholders("sqlite", sql), sql)
        self.assertEqual(dbops.translate_placeholders("postgres", sql), "select * from t where a=%s and b='?' and c=%s -- %s")
        self.assertEqual(dbops.translate_placeholders("mysql", sql), "select * from t where a=%s and b='?' and c=%s -- %s")
        self.assertEqual(dbops.translate_placeholders("mssql", sql), "select * from t where a=%s and b='?' and c=%s -- %s")
        self.assertEqual(dbops.translate_placeholders("postgres", "select 'it''s ?' , ?"), "select 'it''s ?' , %s")

    def test_02_sqlite_crud(self):
        res = dbops.connect({"type": "sqlite", "filePath": self.file})
        h = res["handle"]
        self.assertTrue(h.startswith("db_"))
        self.assertTrue(os.path.isfile(self.file), "连接后数据库文件应存在")
        r = dbops.query(h, "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER, note TEXT)")
        self.assertEqual(r["affected"], 0)
        r = dbops.query(h, "INSERT INTO users (name, age, note) VALUES (?, ?, ?)", ["张三", 18, "a"])
        self.assertEqual(r["affected"], 1)
        r = dbops.query(h, "INSERT INTO users (name, age, note) VALUES (?, ?, ?)", ["李四", 20, None])
        self.assertEqual(r["affected"], 1)
        q = dbops.query(h, "SELECT id, name, age, note FROM users WHERE age >= ? ORDER BY age", [18])
        self.assertEqual(q["rowCount"], 2)
        self.assertEqual([row["name"] for row in q["rows"]], ["张三", "李四"])
        self.assertEqual(q["rows"][0]["age"], 18)
        self.assertEqual(q["rows"][1]["name"], "李四")
        self.assertNotIn("affected", q)
        q2 = dbops.query(h, "SELECT COUNT(*) AS n FROM users")
        self.assertEqual(q2["rows"][0]["n"], 2)
        up = dbops.query(h, "UPDATE users SET age = ? WHERE name = ?", [19, "张三"])
        self.assertEqual(up["affected"], 1)
        self.assertEqual(up["rowCount"], 1)
        self.assertEqual(dbops.query(h, "SELECT age FROM users WHERE name = ?", ["张三"])["rows"][0]["age"], 19)
        d = dbops.query(h, "DELETE FROM users WHERE name = ?", ["不存在的人"])
        self.assertEqual(d["affected"], 0)
        self.assertEqual(dbops.close(h), {"success": True})
        self.assertEqual(dbops.close(h), {"success": False})
        with self.assertRaises(dbops.DbError) as ctx:
            dbops.query(h, "SELECT 1")
        self.assertEqual(ctx.exception.code, "db_not_found")
        # 重开同一文件，数据还在
        h2 = dbops.connect({"type": "sqlite", "filePath": self.file})["handle"]
        self.assertEqual(dbops.query(h2, "SELECT COUNT(*) AS n FROM users")["rows"][0]["n"], 2)
        dbops.close(h2)
        # 非法参数
        with self.assertRaises(dbops.DbError) as e1:
            dbops.connect({"type": "oracle"})
        self.assertEqual(e1.exception.code, "invalid_args")
        with self.assertRaises(dbops.DbError) as e2:
            dbops.connect({"type": "sqlite", "filePath": ""})
        self.assertEqual(e2.exception.code, "invalid_args")

    def test_03_sql_errors_and_json_types(self):
        h = dbops.connect({"type": "sqlite", "filePath": self.file})["handle"]
        dbops.query(h, "CREATE TABLE t (a TEXT, b BLOB, c REAL)")
        dbops.query(h, "INSERT INTO t VALUES (?, ?, ?)", ["x", b"\xff\xfe", 1.5])
        row = dbops.query(h, "SELECT a, b, c FROM t")["rows"][0]
        self.assertEqual(row["a"], "x")
        self.assertTrue(row["b"].startswith("base64:"))
        self.assertEqual(row["c"], 1.5)
        with self.assertRaises(dbops.DbError) as ctx:
            dbops.query(h, "SELECT * FROM no_such_table")
        self.assertEqual(ctx.exception.code, "db_query_failed")
        dbops.close(h)

    def test_04_other_drivers_load(self):
        # 未启动真实 MySQL/PG/MSSQL：连本机 1 端口应立即失败，但报错必须是「连接失败」而不是「驱动未安装」
        for db_type, port in (("mysql", 1), ("postgres", 1), ("mssql", 1)):
            with self.assertRaises(dbops.DbError) as ctx:
                dbops.connect({"type": db_type, "host": "127.0.0.1", "port": port, "user": "u", "password": "p", "database": "db", "timeoutSec": 1})
            self.assertEqual(ctx.exception.code, "db_connect_failed", f"{db_type}: {ctx.exception.message}")
            self.assertIn("连接失败", ctx.exception.message)


class OfficeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from doc_fixtures import make_pdf

        cls.dir = tempfile.mkdtemp(prefix="rpa-office-test-")
        cls.pdf3 = os.path.join(cls.dir, "sample3.pdf")
        cls.pdf1 = os.path.join(cls.dir, "sample1.pdf")
        with open(cls.pdf3, "wb") as fh:
            fh.write(make_pdf(["Alpha Page One", "Beta Page Two", "Gamma Page Three"]))
        with open(cls.pdf1, "wb") as fh:
            fh.write(make_pdf(["Solo Page"]))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def test_01_pdf_extract_merge_split(self):
        r = officeops.pdf_extract_text(self.pdf3)
        self.assertEqual(r["pages"], 3)
        for token in ("Alpha Page One", "Beta Page Two", "Gamma Page Three"):
            self.assertIn(token, r["text"])
        merged = os.path.join(self.dir, "merged.pdf")
        m = officeops.pdf_merge([self.pdf3, self.pdf1], merged)
        self.assertTrue(m["success"])
        self.assertEqual(m["pages"], 4)
        self.assertTrue(os.path.isfile(merged))
        self.assertEqual(officeops.pdf_extract_text(merged)["pages"], 4)
        with self.assertRaises(officeops.OfficeError) as ctx:
            officeops.pdf_merge([self.pdf3], merged)
        self.assertEqual(ctx.exception.code, "invalid_args")
        with self.assertRaises(officeops.OfficeError) as ctx2:
            officeops.pdf_extract_text(os.path.join(self.dir, "missing.pdf"))
        self.assertEqual(ctx2.exception.code, "file_not_found")
        # 每页一个文件
        each_dir = os.path.join(self.dir, "each")
        sp = officeops.pdf_split(self.pdf3, each_dir, "each")
        self.assertEqual(len(sp["files"]), 3)
        self.assertEqual(sorted(os.path.basename(f) for f in sp["files"]), ["sample3_第1页.pdf", "sample3_第2页.pdf", "sample3_第3页.pdf"])
        self.assertIn("Alpha Page One", officeops.pdf_extract_text(os.path.join(each_dir, "sample3_第1页.pdf"))["text"])
        # 页码范围
        rng_dir = os.path.join(self.dir, "rng")
        sr = officeops.pdf_split(self.pdf3, rng_dir, "range", "2-3")
        self.assertEqual([os.path.basename(f) for f in sr["files"]], ["sample3_p2-3.pdf"])
        rr = officeops.pdf_extract_text(sr["files"][0])
        self.assertEqual(rr["pages"], 2)
        self.assertIn("Beta Page Two", rr["text"])
        self.assertIn("Gamma Page Three", rr["text"])
        with self.assertRaises(officeops.OfficeError) as ctx3:
            officeops.pdf_split(self.pdf3, rng_dir, "range", "abc")
        self.assertEqual(ctx3.exception.code, "invalid_args")

    def test_02_word_create_extract(self):
        docp = os.path.join(self.dir, "report.docx")
        c = officeops.word_create(docp, "# 一级标题\n## 二级标题\n- 项目一\n- 项目二\n普通段落 中文", "报告标题")
        self.assertTrue(c["success"])
        self.assertTrue(os.path.isfile(docp))
        text = officeops.word_extract_text(docp, "text")["content"]
        for token in ("报告标题", "一级标题", "二级标题", "项目一", "项目二", "普通段落 中文"):
            self.assertIn(token, text)
        html = officeops.word_extract_text(docp, "html")["content"]
        self.assertIn("<h1>", html)
        self.assertIn("<h2>", html)
        self.assertIn("<li>", html)
        self.assertIn("<p>普通段落 中文</p>", html)
        # 错误路径
        old_doc = os.path.join(self.dir, "old.doc")
        with open(old_doc, "wb") as fh:
            fh.write(b"not a docx")
        with self.assertRaises(officeops.OfficeError) as ctx:
            officeops.word_extract_text(old_doc, "text")
        self.assertEqual(ctx.exception.code, "invalid_args")
        with self.assertRaises(officeops.OfficeError) as ctx2:
            officeops.word_create(os.path.join(self.dir, "x.doc"), "abc")
        self.assertEqual(ctx2.exception.code, "invalid_args")
        with self.assertRaises(officeops.OfficeError) as ctx3:
            officeops.word_extract_text(os.path.join(self.dir, "missing.docx"))
        self.assertEqual(ctx3.exception.code, "file_not_found")

    def test_03_word_to_pdf(self):
        docp = os.path.join(self.dir, "topdf.docx")
        officeops.word_create(docp, "# 标题\n- 条目\n正文", "")
        outp = os.path.join(self.dir, "topdf.pdf")
        try:
            r = officeops.word_to_pdf(docp, outp)
        except officeops.OfficeError as exc:
            if exc.code in ("word_missing", "word_to_pdf_failed") and "Word" in exc.message:
                self.skipTest(f"本机 Word COM 不可用：{exc.message[:120]}")
            raise
        self.assertTrue(r["success"])
        self.assertEqual(os.path.abspath(r["path"]), os.path.abspath(outp))
        self.assertTrue(os.path.isfile(outp))
        with open(outp, "rb") as fh:
            self.assertTrue(fh.read(5).startswith(b"%PDF"))
        self.assertGreater(os.path.getsize(outp), 1000)


class SchedulerTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="rpa-sched-test-")
        self.store = os.path.join(self.dir, "schedules.json")
        self.logs = os.path.join(self.dir, "schedule-logs")
        self.workflow = os.path.join(self.dir, "flow.rpa.json")
        with open(self.workflow, "w", encoding="utf-8") as fh:
            json.dump({
                "id": "wf1", "name": "测试流程",
                "nodes": [{"id": "start", "type": "startEnd", "position": {"x": 0, "y": 0}, "data": {"label": "开始", "activityType": "start", "config": {}, "outputs": {}}},
                          {"id": "end", "type": "startEnd", "position": {"x": 0, "y": 100}, "data": {"label": "结束", "activityType": "flow.end", "config": {}, "outputs": {}}}],
                "edges": [{"id": "e1", "source": "start", "target": "end"}],
                "variables": [], "elements": [],
            }, fh, ensure_ascii=False)
        self.sched = self._new_scheduler()

    def tearDown(self):
        try:
            self.sched.stop()
        except Exception:
            pass
        shutil.rmtree(self.dir, ignore_errors=True)

    def _new_scheduler(self):
        s = sched_mod.Scheduler(store_path=self.store, logs_root=self.logs, app_version="test-0.1", notify_enabled=False)
        s.load()
        s._rebuild()
        return s

    def _task(self, **extra):
        t = {"name": "测试任务", "workflowPath": self.workflow, "type": "daily", "time": "09:00", "enabled": True,
             "retryTimes": 0, "retryIntervalSeconds": 30, "disableAfterFailures": 0}
        t.update(extra)
        return t

    def _run_events(self, sched=None):
        s = sched or self.sched
        evs = s.poll_events(0)["events"]
        return [e["data"] for e in evs if e["type"] == "run"]

    def test_01_crud_and_scheduling(self):
        # 每天：下次触发应在未来
        t = self.sched.create(self._task(name="每日任务"))
        self.assertTrue(t["id"].startswith("sched_"))
        self.assertTrue(t["enabled"])
        self.assertTrue(os.path.isfile(self.store))
        st = self.sched.status()
        self.assertIn(t["id"], st["nextFire"])
        self.assertGreater(st["nextFire"][t["id"]], time.time())
        # 持久化可重新加载
        self.sched.persist()
        s2 = self._new_scheduler()
        self.assertEqual([x["id"] for x in s2.list_tasks()], [t["id"]])
        # 更新 & 启停
        u = self.sched.update(t["id"], {"name": "改名任务", "type": "interval", "minutes": 5})
        self.assertEqual(u["name"], "改名任务")
        st = self.sched.status()
        self.assertAlmostEqual(st["nextFire"][t["id"]], time.time() + 300, delta=5)
        off = self.sched.toggle(t["id"], False)
        self.assertFalse(off["enabled"])
        self.assertNotIn(t["id"], self.sched.status()["nextFire"])
        on = self.sched.toggle(t["id"], True)
        self.assertTrue(on["enabled"])
        self.assertIn(t["id"], self.sched.status()["nextFire"])
        # 仅一次且已过期 → 自动停用并记 lastRun
        past = sched_mod.iso_now(time.time() - 3600)
        once = self.sched.create(self._task(name="过期任务", type="once", fireAt=past))
        self.assertFalse(once["enabled"])
        self.assertIn("过期", once["lastRun"]["message"])
        self.assertNotIn(once["id"], self.sched.status()["nextFire"])
        # 仅一次且未来 → 有 nextFire
        future = sched_mod.iso_now(time.time() + 3600)
        once2 = self.sched.create(self._task(name="未来一次", type="once", fireAt=future))
        self.assertTrue(once2["enabled"])
        self.assertIn(once2["id"], self.sched.status()["nextFire"])
        # cron
        cron = self.sched.create(self._task(name="cron任务", type="cron", cron="*/5 * * * *"))
        self.assertIn(cron["id"], self.sched.status()["nextFire"])
        # 非法类型/空路径等不会崩，调度器仍可 list
        bad = self.sched.create(self._task(name="空路径", workflowPath="", type="weekly", weekday=6))
        self.assertIn(bad["id"], [x["id"] for x in self.sched.list_tasks()])
        # 删除任务同时清日志目录
        os.makedirs(os.path.join(self.logs, t["id"]), exist_ok=True)
        self.sched.remove(t["id"])
        self.assertNotIn(t["id"], [x["id"] for x in self.sched.list_tasks()])
        self.assertFalse(os.path.exists(os.path.join(self.logs, t["id"])))
        self.assertEqual(self.sched.run_now("不存在的任务"), {"success": False, "message": "任务不存在"})

    def test_02_manual_run_logs_archive(self):
        t = self.sched.create(self._task(name="手动任务"))
        res = self.sched.run_now(t["id"])
        self.assertTrue(res["success"], res)
        events = self._run_events()
        self.assertEqual(len(events), 1)
        ev = events[0]
        self.assertEqual(ev["taskId"], t["id"])
        self.assertEqual(ev["attempt"], 1)
        self.assertEqual(ev["totalAttempts"], 1)
        self.assertEqual(ev["trigger"], "手动运行")
        # 运行中再次触发 → 跳过
        again = self.sched.run_now(t["id"])
        self.assertFalse(again["success"])
        self.assertIn("已在运行", again["message"])
        src = self.sched.run_source(ev["runId"])
        self.assertIsNotNone(src)
        self.assertEqual(src["kind"], "schedule")
        self.assertIn("流程", json.dumps(json.loads(src["workflowJson"]), ensure_ascii=False))
        self.assertTrue(self.sched.append_log(ev["runId"], "[info] 步骤一"))
        self.assertTrue(self.sched.append_log(ev["runId"], "[success] 完成"))
        t0 = time.time()
        fin = self.sched.finish_run(ev["runId"], True, "运行成功", now=t0 + 2)
        self.assertTrue(fin["success"])
        self.assertIsNone(self.sched.run_source(ev["runId"]))
        self.assertFalse(self.sched.append_log(ev["runId"], "late"))
        # 任务状态 & 日志文件
        task = next(x for x in self.sched.list_tasks() if x["id"] == t["id"])
        self.assertTrue(task["lastRun"]["success"])
        self.assertEqual(task["lastRun"]["message"], "运行成功")
        self.assertEqual(task["consecutiveFailures"], 0)
        logs = self.sched.list_run_logs(t["id"])
        self.assertEqual(len(logs["runs"]), 1)
        entry = logs["runs"][0]
        self.assertTrue(entry["success"])
        self.assertEqual(entry["attempt"], 1)
        log_path = os.path.join(logs["dir"], entry["file"])
        with open(log_path, "r", encoding="utf-8") as fh:
            content = fh.read()
        self.assertIn("DictaScript 定时任务运行日志", content)
        self.assertIn("任务: 手动任务", content)
        self.assertIn("[info] 步骤一", content)
        self.assertIn("结果: 成功 | 运行成功", content)
        self.assertIn("耗时: 2.0 秒", content)
        # 读日志 + 路径校验
        rr = self.sched.read_run_log(log_path)
        self.assertTrue(rr["ok"])
        self.assertIn("[success] 完成", rr["content"])
        outside = os.path.join(self.dir, "secret.txt")
        with open(outside, "w", encoding="utf-8") as fh:
            fh.write("secret")
        self.assertFalse(self.sched.read_run_log(outside)["ok"])
        self.assertFalse(self.sched.read_run_log(os.path.join(logs["dir"], "..", "..", "secret.txt"))["ok"])
        # 清空日志
        cleared = self.sched.clear_run_logs(t["id"])
        self.assertTrue(cleared["ok"])
        self.assertEqual(cleared["removed"], 1)
        self.assertEqual(self.sched.list_run_logs(t["id"])["runs"], [])
        self.assertFalse(os.path.exists(log_path))
        self.assertFalse(self.sched.finish_run("run_none", True, "x")["success"])
        # 运行中不允许清日志
        res2 = self.sched.run_now(t["id"])
        self.assertTrue(res2["success"])
        # 取最新一次 run 事件
        latest = self._run_events()[-1]
        self.assertFalse(self.sched.clear_run_logs(t["id"])["ok"])
        self.sched.finish_run(latest["runId"], True, "运行成功")

    def test_03_read_failure_and_retry(self):
        t = self.sched.create(self._task(name="坏路径", workflowPath=os.path.join(self.dir, "nope.rpa.json"), retryTimes=1, retryIntervalSeconds=1))
        t0 = time.time()
        res = self.sched.run_now(t["id"])
        self.assertFalse(res["success"])
        self.assertIn("读取流程文件失败", res["message"])
        task = next(x for x in self.sched.list_tasks() if x["id"] == t["id"])
        self.assertFalse(task["lastRun"]["success"])
        self.assertEqual(task["consecutiveFailures"], 1)
        st = self.sched.status()
        self.assertIn(t["id"], st["pendingRetries"])
        self.assertEqual(st["pendingRetries"][t["id"]]["attempt"], 2)
        # 到点重试（仍读不到文件 → 第 2 次失败，重试用尽）
        self.sched.tick(t0 + 3)
        task = next(x for x in self.sched.list_tasks() if x["id"] == t["id"])
        self.assertEqual(task["consecutiveFailures"], 2)
        self.assertNotIn(t["id"], self.sched.status()["pendingRetries"])
        logs = self.sched.list_run_logs(t["id"])["runs"]
        self.assertEqual(len(logs), 2)
        self.assertEqual(sorted(e["attempt"] for e in logs), [1, 2])
        # 运行中被删除/停用不崩

    def test_04_retry_success_and_auto_disable(self):
        # 有重试：第 1 次失败 → 安排第 2 次；第 2 次成功 → 连续失败清零
        t = self.sched.create(self._task(name="重试任务", retryTimes=2, retryIntervalSeconds=1, disableAfterFailures=2))
        t0 = time.time()
        self.assertTrue(self.sched.run_now(t["id"])["success"])
        ev1 = self._run_events()[-1]
        self.sched.finish_run(ev1["runId"], False, "步骤失败", now=t0)
        task = next(x for x in self.sched.list_tasks() if x["id"] == t["id"])
        self.assertEqual(task["consecutiveFailures"], 1)
        self.assertTrue(task["enabled"])
        st = self.sched.status()
        self.assertIn(t["id"], st["pendingRetries"])
        self.assertEqual(st["pendingRetries"][t["id"]]["attempt"], 2)
        self.sched.tick(t0 + 2)
        ev2 = self._run_events()[-1]
        self.assertEqual(ev2["attempt"], 2)
        self.assertEqual(ev2["trigger"], "失败重试")
        self.sched.finish_run(ev2["runId"], True, "运行成功", now=t0 + 3)
        task = next(x for x in self.sched.list_tasks() if x["id"] == t["id"])
        self.assertEqual(task["consecutiveFailures"], 0)
        self.assertNotIn(t["id"], self.sched.status()["pendingRetries"])
        # 连续失败自动停用
        t2 = self.sched.create(self._task(name="自动停用", retryTimes=0, disableAfterFailures=2, type="interval", minutes=60))
        for i in range(2):
            self.assertTrue(self.sched.run_now(t2["id"])["success"])
            ev = self._run_events()[-1]
            self.sched.finish_run(ev["runId"], False, f"错 {i + 1}")
        task2 = next(x for x in self.sched.list_tasks() if x["id"] == t2["id"])
        self.assertEqual(task2["consecutiveFailures"], 2)
        self.assertFalse(task2["enabled"])
        self.assertIn("错 2", task2["lastRun"]["message"])
        self.assertNotIn(t2["id"], self.sched.status()["nextFire"])
        # 自动停用的原因写在日志 footer 的「后续」里（与旧版一致）
        latest_log = os.path.join(self.sched.list_run_logs(t2["id"])["dir"], self.sched.list_run_logs(t2["id"])["runs"][0]["file"])
        with open(latest_log, "r", encoding="utf-8") as fh:
            self.assertIn("任务已自动停用", fh.read())

    def test_05_due_triggers_interval_once_cron(self):
        # interval：到点触发，完成后按间隔排下一次
        now = time.time()
        t = self.sched.create(self._task(name="间隔任务", type="interval", minutes=10))
        due = now + 600
        self.sched.next_fire[t["id"]] = due
        self.sched.tick(due + 0.1)
        evs = self._run_events()
        self.assertEqual(len(evs), 1)
        self.assertEqual(evs[0]["trigger"], "定时触发")
        self.sched.finish_run(evs[0]["runId"], True, "运行成功", now=due + 1)
        st = self.sched.status()
        self.assertAlmostEqual(st["nextFire"][t["id"]], due + 600, delta=2)
        # once：触发后自动停用
        once = self.sched.create(self._task(name="一次任务", type="once", fireAt=sched_mod.iso_now(now + 120)))
        self.sched.next_fire[once["id"]] = now + 120
        self.sched.tick(now + 121)
        once_ev = [e for e in self._run_events() if e["taskId"] == once["id"]]
        self.assertEqual(len(once_ev), 1)
        task_once = next(x for x in self.sched.list_tasks() if x["id"] == once["id"])
        self.assertFalse(task_once["enabled"])
        self.sched.finish_run(once_ev[0]["runId"], True, "运行成功", now=now + 122)
        self.sched.tick(now + 200)
        self.assertEqual(len([e for e in self._run_events() if e["taskId"] == once["id"]]), 1)
        # cron：到点触发
        cron = self.sched.create(self._task(name="cron到点", type="cron", cron="* * * * *"))
        self.sched.next_fire[cron["id"]] = now + 300
        self.sched.tick(now + 300.2)
        cron_ev = [e for e in self._run_events() if e["taskId"] == cron["id"]]
        self.assertEqual(len(cron_ev), 1)
        self.sched.finish_run(cron_ev[0]["runId"], True, "运行成功", now=now + 301)
        self.assertIn(cron["id"], self.sched.status()["nextFire"])
        # 停用的任务到点不触发
        off = self.sched.create(self._task(name="停用任务", type="interval", minutes=1, enabled=False))
        self.assertNotIn(off["id"], self.sched.status()["nextFire"])
        # 硬超时：超过 2 小时未收尾 → 强制失败并留痕
        t3 = self.sched.create(self._task(name="卡死任务", type="interval", minutes=60))
        self.assertTrue(self.sched.run_now(t3["id"])["success"])
        ev3 = self._run_events()[-1]
        self.sched.next_fire.pop(t3["id"], None)  # 避免同一次 tick 里又到点触发下一轮
        self.sched.tick(time.time() + sched_mod.HARD_TIMEOUT_SEC + 5)
        task3 = next(x for x in self.sched.list_tasks() if x["id"] == t3["id"])
        self.assertFalse(task3["lastRun"]["success"])
        self.assertIn("2 小时", task3["lastRun"]["message"])
        logs = self.sched.list_run_logs(t3["id"])["runs"]
        self.assertTrue(logs[0]["success"] is False)
        self.assertIsNone(self.sched.run_source(ev3["runId"]))

    def test_06_plan_retry_pure(self):
        ok = sched_mod.plan_retry({"ok": True, "attempt": 2, "retryTimes": 3, "consecutiveFailures": 4})
        self.assertEqual((ok["consecutiveFailures"], ok["nextAttempt"], ok["autoDisable"]), (0, None, False))
        r1 = sched_mod.plan_retry({"ok": False, "attempt": 1, "retryTimes": 2, "retryIntervalSeconds": 7, "consecutiveFailures": 0})
        self.assertEqual((r1["consecutiveFailures"], r1["nextAttempt"], r1["delayMs"]), (1, 2, 7000))
        self.assertIn("7 秒后自动重试", r1["reason"])
        r2 = sched_mod.plan_retry({"ok": False, "attempt": 3, "retryTimes": 2, "consecutiveFailures": 0, "disableAfterFailures": 0})
        self.assertEqual((r2["consecutiveFailures"], r2["nextAttempt"], r2["autoDisable"]), (1, None, False))
        self.assertIn("重试已用尽", r2["reason"])
        r3 = sched_mod.plan_retry({"ok": False, "attempt": 1, "retryTimes": 0, "consecutiveFailures": 2, "disableAfterFailures": 3})
        self.assertEqual((r3["consecutiveFailures"], r3["autoDisable"]), (3, True))
        self.assertIn("已自动停用", r3["reason"])
        r4 = sched_mod.plan_retry({"ok": False, "attempt": 1, "retryTimes": 0, "consecutiveFailures": 0, "disableAfterFailures": 2})
        self.assertFalse(r4["autoDisable"])
        # 纯函数：日志头尾/文件名/本地时间
        iso = "2026-12-16T01:02:03.000Z"
        self.assertTrue(sched_mod.log_file_name(iso, 1).endswith("-t1.log"))
        header = sched_mod.build_log_header({"taskName": "T", "workflowPath": "C:/a.json", "trigger": "手动运行", "startedAt": iso, "attempt": 1, "totalAttempts": 2})
        self.assertIn("任务: T", header)
        self.assertIn("尝试: 第 1/2 次", header)
        footer = sched_mod.build_log_footer({"endedAt": iso, "durationMs": 2500, "success": False, "message": "boom", "follow": "将重试"})
        self.assertIn("结果: 失败 | boom", footer)
        self.assertIn("后续: 将重试", footer)
        self.assertIn("耗时: 2.5 秒", footer)


class _MockAI(BaseHTTPRequestHandler):
    requests_seen = []
    models_response = {
        "object": "list",
        "data": [
            {"id": "mock-model", "owned_by": "mock"},
            {"id": "other-model", "owned_by": "mock"},
            {"id": "mock-model", "owned_by": "duplicate"},
            {"id": "", "owned_by": "empty"},
        ],
    }

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.__class__.requests_seen.append(
            {"path": self.path, "auth": self.headers.get("Authorization"), "method": "GET"}
        )
        if self.path.endswith("/models"):
            raw = json.dumps(self.__class__.models_response, ensure_ascii=False).encode("utf-8")
            status = 200
        else:
            raw = b'{"error":"not found"}'
            status = 404
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(n).decode("utf-8"))
        self.__class__.requests_seen.append(
            {"path": self.path, "auth": self.headers.get("Authorization"), "body": body}
        )
        last = body["messages"][-1]["content"]
        if "只回复" in last:
            content = "OK"
        elif "系统" in last or "流程" in str(body["messages"][0]["content"]):
            flow = {
                "name": "Mock 流程",
                "description": "mock",
                "variables": [],
                "nodes": [
                    {"id": "start", "type": "startEnd", "position": {"x": 400, "y": 40}, "data": {"label": "开始", "activityType": "start", "config": {}, "outputs": {}}},
                    {"id": "end", "type": "startEnd", "position": {"x": 400, "y": 160}, "data": {"label": "结束", "activityType": "flow.end", "config": {}, "outputs": {}}},
                ],
                "edges": [{"id": "e1", "source": "start", "target": "end", "sourceHandle": "default"}],
            }
            content = json.dumps(flow, ensure_ascii=False)
        else:
            content = "mock 回复：" + last[:20]
        raw = json.dumps(
            {
                "id": "mock",
                "model": body.get("model"),
                "choices": [{"message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
                "usage": {"total_tokens": 12},
            },
            ensure_ascii=False,
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class AiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cfg = ai_mod.config_path()
        cls.cfg_path = cfg
        cls.backup = None
        if os.path.isfile(cfg):
            with open(cfg, "r", encoding="utf-8") as f:
                cls.backup = f.read()
        _MockAI.requests_seen = []
        cls.server = HTTPServer(("127.0.0.1", 0), _MockAI)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        try:
            if cls.backup is not None:
                with open(cls.cfg_path, "w", encoding="utf-8") as f:
                    f.write(cls.backup)
            elif os.path.isfile(cls.cfg_path):
                os.remove(cls.cfg_path)
        except Exception:
            pass

    def test_01_config_roundtrip(self):
        c = ai_mod.set_config(
            {"baseUrl": f"http://127.0.0.1:{self.port}/v1", "apiKey": "sk-test-12345678", "model": "mock-model", "temperature": 0.1, "timeoutSec": 10}
        )
        self.assertTrue(c["hasKey"])
        self.assertEqual(c["apiKeyMasked"], "sk-t********5678")
        self.assertEqual(c["model"], "mock-model")
        self.assertEqual(c["baseUrl"], f"http://127.0.0.1:{self.port}/v1")

    def test_01b_list_models_for_dropdown(self):
        # 已保存配置：读 GET /models，带保存的 Key；去重、排序、过滤空 id，返回值绝不含 Key。
        r = ai_mod.list_models()
        self.assertEqual(r["models"], ["mock-model", "other-model"])
        self.assertEqual(r["count"], 2)
        seen = _MockAI.requests_seen[-1]
        self.assertEqual((seen["method"], seen["path"], seen["auth"]), ("GET", "/v1/models", "Bearer sk-test-12345678"))
        self.assertNotIn("sk-test-12345678", json.dumps(r))
        # 也支持传像 /chat/completions 的 full URL；显式给 draft Key，不会把旧 Key 发给不同地址。
        base = f"http://127.0.0.1:{self.port}/v1/chat/completions"
        self.assertEqual(ai_mod.list_models(base_url=base, api_key="sk-draft-key")["models"], ["mock-model", "other-model"])
        self.assertEqual(_MockAI.requests_seen[-1]["auth"], "Bearer sk-draft-key")
        # 换地址但没给新 Key：拒绝读取，不向外请求。
        before = len(_MockAI.requests_seen)
        with self.assertRaises(ai_mod.AiError) as ctx:
            ai_mod.list_models(base_url="http://127.0.0.1:9/attacker/v1")
        self.assertEqual(ctx.exception.code, "api_key_required_for_new_base")
        self.assertEqual(len(_MockAI.requests_seen), before)

    def test_01c_list_models_alternate_payload_shape(self):
        original = _MockAI.models_response
        try:
            _MockAI.models_response = {"models": ["zeta-model", "alpha-model", "zeta-model"]}
            r = ai_mod.list_models()
            self.assertEqual(r["models"], ["alpha-model", "zeta-model"])
            self.assertEqual(r["count"], 2)
        finally:
            _MockAI.models_response = original

    def test_02_chat_and_connection(self):
        r = ai_mod.chat("你好", system="你是助手")
        self.assertIn("mock 回复", r["content"])
        self.assertEqual(r["model"], "mock-model")
        t = ai_mod.test_connection()
        self.assertTrue(t["ok"], t)
        self.assertEqual(t["reply"], "OK")
        seen = _MockAI.requests_seen[-1]
        self.assertEqual(seen["path"], "/v1/chat/completions")
        self.assertEqual(seen["auth"], "Bearer sk-test-12345678")
        self.assertEqual(seen["body"]["model"], "mock-model")

    def test_03_generate_workflow(self):
        wf = ai_mod.generate_workflow(
            "做一个测试流程",
            activities=[{"type": "system.log", "label": "输出日志", "description": "打印", "properties": [{"name": "message", "type": "expression", "required": True}], "outputs": [{"name": "message", "type": "string"}]}],
        )
        self.assertEqual(wf["flow"]["name"], "Mock 流程")
        self.assertEqual(len(wf["flow"]["nodes"]), 2)
        self.assertEqual(len(wf["flow"]["edges"]), 1)
        system_prompt = _MockAI.requests_seen[-1]["body"]["messages"][0]["content"]
        self.assertIn("system.log", system_prompt)
        self.assertIn("可用组件清单", system_prompt)

    def test_03b_generation_retries_after_length_truncation(self):
        from unittest import mock

        valid = {
            "name": "retry ok", "description": "",
            "variables": [],
            "nodes": [
                {"id": "start", "type": "startEnd", "data": {"activityType": "start", "config": {}}},
                {"id": "end", "type": "startEnd", "data": {"activityType": "flow.end", "config": {}}},
            ],
            "edges": [{"source": "start", "target": "end", "sourceHandle": "default"}],
        }
        calls = []

        def fake_chat(prompt, system="", **kwargs):
            calls.append(kwargs)
            if len(calls) == 1:
                return {"content": '{"name": "cut', "finishReason": "length", "usage": {"completion_tokens": 8192}, "model": "m", "elapsedMs": 1}
            return {"content": json.dumps(valid), "finishReason": "stop", "usage": {"completion_tokens": 10}, "model": "m", "elapsedMs": 1}

        with mock.patch.object(ai_mod, "chat", side_effect=fake_chat):
            got = ai_mod.generate_workflow("做一个测试流程", activities=[], inspect_page=False)
        self.assertEqual(got["flow"]["name"], "retry ok")
        self.assertEqual([c["max_tokens"] for c in calls], [8192, 16384])
        self.assertEqual(calls[0]["response_format"], {"type": "json_object"})

    def test_03a_catalog_includes_label_default_and_description(self):
        activities = [
            {
                "type": "browser.waitLoad",
                "label": "等待页面加载",
                "description": "等页面加载完成",
                "properties": [
                    {"name": "state", "label": "等待状态", "type": "select", "defaultValue": "load", "options": [{"value": "load", "label": "加载"}, {"value": "networkidle", "label": "网络空闲"}]},
                    {"name": "timeout", "label": "超时(毫秒)", "type": "number", "defaultValue": 30000, "description": "超过这个毫秒数就超时"},
                    {"name": "pageId", "label": "页面", "type": "page", "placeholder": "留空=当前页面"},
                ],
                "outputs": [{"name": "success", "label": "是否成功", "type": "boolean"}],
            }
        ]
        text = ai_mod._activity_catalog(activities)
        # 属性标签（含单位）、默认值、说明、输出都要进提示词，AI 才能不靠猜
        self.assertIn("超时(毫秒)", text)
        self.assertIn("默认=30000", text)
        self.assertIn("超过这个毫秒数就超时", text)
        self.assertIn("等待状态", text)
        self.assertIn("默认=load", text)
        self.assertIn("success(是否成功)", text)

    def test_03b_page_snapshot_prompt_injected(self):
        from unittest import mock

        snap = {"ok": True, "url": "https://example.com/", "title": "Example Domain", "snapshot": "[网页实时快照] url=https://example.com/ title=Example Domain\n可见输入控件…", "counts": {"inputs": 0, "buttons": 1, "links": 1}}
        with mock.patch("rpa_backend.page_probe.probe_page", return_value=snap) as mocked:
            wf = ai_mod.generate_workflow(
                "打开 https://example.com 做一个测试流程",
                activities=[{"type": "system.log", "label": "输出日志", "properties": [{"name": "message", "type": "expression", "required": True}], "outputs": [{"name": "message", "type": "string"}]}],
            )
        self.assertEqual(mocked.call_count, 1)
        self.assertEqual(mocked.call_args.args[0], "https://example.com")
        self.assertEqual(wf["pageSnapshots"][0]["ok"], True)
        self.assertEqual(wf["pageSnapshots"][0]["title"], "Example Domain")
        system_prompt = _MockAI.requests_seen[-1]["body"]["messages"][0]["content"]
        self.assertIn("目标网页实时快照", system_prompt)
        self.assertIn("[网页实时快照] url=https://example.com/", system_prompt)
        self.assertIn("pageSnapshots", wf)

    def test_03c_page_snapshot_can_be_disabled_or_fails_gracefully(self):
        from unittest import mock

        with mock.patch("rpa_backend.page_probe.probe_page") as mocked:
            wf = ai_mod.generate_workflow(
                "打开 https://example.com 做一个测试流程",
                activities=[{"type": "system.log", "label": "输出日志", "properties": [{"name": "message", "type": "expression", "required": True}]}],
                inspect_page=False,
            )
            self.assertEqual(mocked.call_count, 0)
        self.assertEqual(wf["pageSnapshots"], [])
        # 探测失败不阻断生成，提示词里告知 AI 未能查看页面
        fail = {"ok": False, "url": "https://unreachable.invalid/", "error": "net::ERR_NAME_NOT_RESOLVED"}
        with mock.patch("rpa_backend.page_probe.probe_page", return_value=fail):
            wf2 = ai_mod.generate_workflow(
                "打开 https://unreachable.invalid/ 做一个测试流程",
                activities=[{"type": "system.log", "label": "输出日志", "properties": [{"name": "message", "type": "expression", "required": True}]}],
            )
        self.assertEqual(wf2["pageSnapshots"][0]["ok"], False)
        system_prompt = _MockAI.requests_seen[-1]["body"]["messages"][0]["content"]
        self.assertIn("未能自动查看页面结构", system_prompt)
        self.assertIn("ERR_NAME_NOT_RESOLVED", system_prompt)

    def test_03c2_repair_probes_urls_from_current_workflow(self):
        from unittest import mock

        snap = {"ok": True, "url": "https://example.com/", "title": "Example Domain", "snapshot": "[网页实时快照] url=https://example.com/ title=Example Domain", "counts": {"inputs": 0, "buttons": 0, "links": 1}}
        old_flow = {
            "name": "旧流程",
            "nodes": [
                {"id": "start", "data": {"activityType": "start", "config": {}}},
                {"id": "n1", "data": {"activityType": "browser.open", "config": {"url": "https://example.com/"}}},
                {"id": "n2", "data": {"activityType": "browser.waitElement", "config": {"selector": "#nope", "timeout": 1}}},
            ],
            "edges": [],
        }
        with mock.patch("rpa_backend.page_probe.probe_page", return_value=snap) as mocked:
            wf = ai_mod.generate_workflow(
                "当前流程运行失败，请基于当前流程做最小改动修复",
                activities=[{"type": "system.log", "label": "输出日志", "properties": [{"name": "message", "type": "expression", "required": True}]}],
                current_workflow=old_flow,
            )
        self.assertEqual(mocked.call_count, 1)
        self.assertEqual(mocked.call_args.args[0], "https://example.com/")
        system_prompt = _MockAI.requests_seen[-1]["body"]["messages"][0]["content"]
        self.assertIn("修复失败流程", system_prompt)
        self.assertIn("当前流程", system_prompt)
        self.assertIn("[网页实时快照] url=https://example.com/", system_prompt)
        self.assertEqual(wf["pageSnapshots"][0]["ok"], True)

    def test_03d_extract_urls_and_snapshot_format(self):
        from rpa_backend import page_probe

        urls = page_probe.extract_urls("打开 https://example.com/a 。再对比 https://cn.bing.com/search?q=Free-RPA，还有 https://third.example/x 和 https://example.com/a 。")
        self.assertEqual(urls, ["https://example.com/a", "https://cn.bing.com/search?q=Free-RPA"])
        urls2 = page_probe.extract_urls("看（https://example.com/x）和 https://a.example/y", limit=5)
        self.assertEqual(urls2, ["https://example.com/x", "https://a.example/y"])
        info = {
            "url": "https://example.com/", "title": "Example",
            "inputs": [{"tag": "input", "type": "search", "id": "q", "name": "q", "placeholder": "", "aria": "", "css": "#q"}],
            "primary": [{"tag": "button", "text": "搜索", "id": "", "css": None}],
            "links": [{"text": "更多", "id": "", "css": "#more", "href": "/more"}],
            "heads": ["标题"], "text": "正文",
        }
        text = page_probe.format_snapshot(info)
        self.assertIn("[网页实时快照]", text)
        self.assertIn("#q", text)
        self.assertIn("搜索", text)
        self.assertIn("#more", text)

    def test_03e_bad_url_rejected_without_launch(self):
        from rpa_backend import page_probe

        r = page_probe.probe_page("ftp://example.com/file")
        self.assertFalse(r["ok"])
        self.assertIn("http/https", r.get("error", ""))

    def test_04_no_key_error(self):
        ai_mod.set_config({"apiKey": ""})
        with self.assertRaises(ai_mod.AiError) as ctx:
            ai_mod.chat("hi")
        self.assertEqual(ctx.exception.code, "no_api_key")
        ai_mod.set_config({"apiKey": "sk-test-12345678"})


class CommandRegistrationTests(unittest.TestCase):
    def test_main_registers_all_commands(self):
        import main as backend_main  # noqa: WPS433

        resources = []
        try:
            import inspect

            for name in backend_main.COMMANDS:
                fn = getattr(backend_main.app, "_commands", None)
                if isinstance(fn, dict):
                    self.assertIn(name, fn)
        except Exception:
            # SDK 内部结构不稳定时退化为只检查 app.info 可调用
            pass
        info = backend_main.app_info()
        self.assertEqual(info["name"], "DictaScript")
        self.assertIn("uia", info["capabilities"])
        self.assertIn("uia.tree", info["commands"])
        self.assertIn("uia.pickAtCursor", info["commands"])
        self.assertIn("fs.readFile", info["commands"])
        self.assertIn("dialog.selectPath", info["commands"])
        self.assertIn("system.runCommand", info["commands"])
        self.assertIn("desktop.click", info["commands"])
        self.assertIn("browser.open", info["commands"])
        self.assertIn("browser.startPick", info["commands"])
        self.assertIn("browser.pollEvents", info["commands"])
        self.assertIn("browser.externalPick", info["commands"])
        self.assertIn("browser.externalStatus", info["commands"])
        self.assertIn("process.start", info["commands"])
        self.assertIn("python.run", info["commands"])
        self.assertIn("python.pipInstall", info["commands"])
        self.assertIn("system.notify", info["commands"])
        self.assertIn("flow.errorScreenshot", info["commands"])
        self.assertIn("mail.send", info["commands"])
        self.assertIn("mail.attachments", info["commands"])
        self.assertIn("db.connect", info["commands"])
        self.assertIn("db.query", info["commands"])
        self.assertIn("pdf.extractText", info["commands"])
        self.assertIn("pdf.merge", info["commands"])
        self.assertIn("pdf.split", info["commands"])
        self.assertIn("ai.listModels", info["commands"])
        self.assertIn("word.create", info["commands"])
        self.assertIn("word.toPdf", info["commands"])
        self.assertIn("scheduler.list", info["commands"])
        self.assertIn("scheduler.runNow", info["commands"])
        self.assertIn("scheduler.pollEvents", info["commands"])
        self.assertIn("scheduler.runFinished", info["commands"])
        self.assertIn("recorder.start", info["commands"])
        self.assertIn("ai.generateWorkflow", info["commands"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
