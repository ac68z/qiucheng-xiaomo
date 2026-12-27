# -*- coding: utf-8 -*-
"""小墨的汉字转英（小窗版）
   Ctrl+Alt+Q（或双击桌面「汉字转英」）呼出：
   在框里打中文（拼音候选照常用）→ 下面实时显示英文 → 按回车或点「发送」→ 英文填进你刚才那个窗口（QQ 输入框也行）
   Esc 关。
"""
import os, sys, socket, threading, time, queue
import ctypes
import ctypes.wintypes as wt
import tkinter as tk

APP_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP_DIR)
import translate_prompt as tp

PORT = 8789

user32 = ctypes.windll.user32
user32.GetForegroundWindow.restype = wt.HWND
user32.SetForegroundWindow.argtypes = [wt.HWND]
user32.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(ctypes.c_ulong)]
user32.GetAncestor.argtypes = [wt.HWND, ctypes.c_uint]
user32.GetAncestor.restype = wt.HWND
kernel32 = ctypes.windll.kernel32


def force_foreground(hwnd):
    try:
        fg = user32.GetForegroundWindow()
        if fg == hwnd:
            return
        tid_fg = user32.GetWindowThreadProcessId(fg, None)
        tid_self = kernel32.GetCurrentThreadId()
        user32.AttachThreadInput(tid_self, tid_fg, True)
        user32.ShowWindow(hwnd, 5)
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
        user32.SetFocus(hwnd)
        user32.AttachThreadInput(tid_self, tid_fg, False)
    except Exception:
        pass


class POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


class GUITHREADINFO(ctypes.Structure):
    _fields_ = [("cbSize", wt.DWORD), ("flags", wt.DWORD), ("hwndActive", wt.HWND),
                ("hwndFocus", wt.HWND), ("hwndCapture", wt.HWND), ("hwndMenuOwner", wt.HWND),
                ("hwndMoveSize", wt.HWND), ("hwndCaret", wt.HWND), ("rcCaret", RECT)]


def caret_screen_pos():
    try:
        gti = GUITHREADINFO()
        gti.cbSize = ctypes.sizeof(GUITHREADINFO)
        if user32.GetGUIThreadInfo(0, ctypes.byref(gti)) and gti.hwndCaret:
            pt = POINT(gti.rcCaret.left, gti.rcCaret.bottom)
            if user32.ClientToScreen(gti.hwndCaret, ctypes.byref(pt)):
                return (pt.x, pt.y)
    except Exception:
        pass
    return None


def same_process(hwnd):
    try:
        pid = ctypes.c_ulong()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return pid.value == os.getpid()
    except Exception:
        return False


IDC_IBEAM = 32513


def cursor_is_ibeam():
    try:
        h = user32.GetCursor()
        ib = user32.LoadCursorW(0, IDC_IBEAM)
        return bool(ib) and h == ib
    except Exception:
        return False


def uia_ok(line):
    try:
        parts = line.split("|")
        if len(parts) < 4:
            return False
        t, kb, val = parts[0], parts[1], parts[2]
        cls = "|".join(parts[3:])
        if t == "ControlType.Edit" and kb == "True":
            return True
        if t == "ControlType.Document" and val == "True":
            return True
        if ("ProseMirror" in cls) or ("ExEditor" in cls):
            return True
    except Exception:
        pass
    return False


def round_corners(hwnd):
    try:
        pref = ctypes.c_int(2)  # DWMWCP_ROUND
        ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, 33, ctypes.byref(pref), 4)
    except Exception:
        pass


def send_ctrl_v():
    user32.keybd_event(0x11, 0, 0, 0)
    user32.keybd_event(0x56, 0, 0, 0)
    user32.keybd_event(0x56, 0, 2, 0)
    user32.keybd_event(0x11, 0, 2, 0)


class App:
    def __init__(self):
        self.root = tk.Tk()
        self.root.title("汉字转英")
        self.root.overrideredirect(True)
        self.root.attributes("-topmost", True)
        self.root.configure(bg="#202020")
        self.root.withdraw()
        self.prev = None
        self.q = queue.Queue()
        self.last_text = ""
        self.gen = 0
        self.result = ""
        self.result_for = ""
        self.enabled = True

        f = tk.Frame(self.root, bg="#202020", padx=9, pady=6, highlightbackground="#3a3a3a", highlightthickness=1)
        f.pack(fill="both")

        top = tk.Frame(f, bg="#202020")
        top.pack(fill="x")
        self.entry = tk.Entry(top, width=26, font=("Microsoft YaHei UI", 12), bg="#2c2c2c", fg="#ffffff",
                              insertbackground="#ffffff", relief="flat")
        self.entry.pack(side="left", ipady=4)
        self.send_btn = tk.Button(top, text="发送", command=self.on_send, bg="#3d3d3d", fg="#ffffff",
                                  font=("Microsoft YaHei UI", 9), relief="flat", padx=10, pady=2,
                                  activebackground="#505050", activeforeground="#ffffff", cursor="hand2")
        self.send_btn.pack(side="left", padx=(8, 0))
        self.toggle_btn = tk.Button(top, text="开", command=self.on_toggle, bg="#2e7d32", fg="#ffffff",
                                    font=("Microsoft YaHei UI", 9), relief="flat", padx=8, pady=2,
                                    activebackground="#3a8f40", activeforeground="#ffffff", cursor="hand2")
        self.toggle_btn.pack(side="left", padx=(6, 0))

        # 常驻右下角的小开关
        self.sw = tk.Toplevel(self.root)
        self.sw.title("汉字转英开关")
        self.sw.overrideredirect(True)
        self.sw.attributes("-topmost", True)
        self.sw.configure(bg="#202020")
        self.sw_btn = tk.Button(self.sw, text="译 ●", command=self.on_toggle, bg="#202020", fg="#4ade80",
                                font=("Microsoft YaHei UI", 10, "bold"), relief="flat", padx=10, pady=4,
                                activebackground="#333333", activeforeground="#4ade80", cursor="hand2")
        self.sw_btn.pack()
        try:
            rc = RECT()
            user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(rc), 0)
            self.sw.update_idletasks()
            sw_w = self.sw.winfo_reqwidth()
            sw_h = self.sw.winfo_reqheight()
            self.sw.geometry("+%d+%d" % (rc.right - sw_w - 12, rc.bottom - sw_h - 8))
        except Exception:
            pass

        # 右键菜单：打开 / 退出
        self.menu = tk.Menu(self.root, tearoff=0, bg="#2b2b2b", fg="#ffffff", activebackground="#0067c0")
        self.menu.add_command(label="打开", command=self.show_from_tray)
        self.menu.add_command(label="退出", command=self.quit_app)
        self.sw_btn.bind("<Button-3>", self.popup_menu)
        self.toggle_btn.bind("<Button-3>", self.popup_menu)
        self.sw.bind("<Button-3>", self.popup_menu)
        self.tray = None
        self._start_tray()

        self.out = tk.Label(f, text="", bg="#202020", fg="#ffffff", font=("Microsoft YaHei UI", 11, "bold"),
                            anchor="w", justify="left", wraplength=560, padx=2, pady=4)
        self.out.pack(fill="x", pady=(4, 0))
        self.hint = tk.Label(f, text="", bg="#202020", fg="#9a9a9a", font=("Microsoft YaHei UI", 9), anchor="w")

        self.entry.bind("<Return>", self.on_send)
        self.entry.bind("<Escape>", lambda e: self.hide())
        self.root.bind("<Escape>", lambda e: self.hide())

        self.root.after(100, self.poll_q)
        self.root.after(300, self.show)
        self.root.after(120, self.auto_watch)
        self.root.after(150, self.watch_focus)
        self.monitor_on = False
        self.top = None
        self.anchor = None
        self._mouse_was_down = False
        self.uia = self._start_uia()
        self.uia_lock = threading.Lock()
        for wdg in (f, self.hint, self.out):
            wdg.bind("<ButtonPress-1>", self.start_drag)
            wdg.bind("<B1-Motion>", self.do_drag)

    def start_drag(self, e):
        self._drag = (e.x_root - self.root.winfo_x(), e.y_root - self.root.winfo_y())

    def do_drag(self, e):
        try:
            ox, oy = self._drag
            self.root.geometry("+%d+%d" % (e.x_root - ox, e.y_root - oy))
        except Exception:
            pass

    def place_window(self):
        try:
            t = self.entry.get()
            w = max(300, min(760, 70 + len(t) * 15))
            h = 96 if self.result else 52
            sw = self.root.winfo_screenwidth()
            sh = self.root.winfo_screenheight()
            ax, ay = self.anchor or (0, 0)
            x = ax - 20
            y = ay + 20
            x = min(max(x, 0), max(sw - w - 10, 0))
            y = min(max(y, 0), max(sh - h - 60, 0))
            self.root.geometry("%dx%d+%d+%d" % (w, h, x, y))
        except Exception:
            pass

    def dbg(self, msg):
        try:
            with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "ime_debug.log"), "a", encoding="utf-8") as f:
                f.write(time.strftime("%H:%M:%S ") + msg + "\n")
        except Exception:
            pass

    def _start_uia(self):
        try:
            import subprocess
            ps = os.path.join(os.path.dirname(os.path.abspath(__file__)), "uia_check.ps1")
            p = subprocess.Popen(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 text=True, creationflags=0x08000000)
            p.stdout.readline()
            return p
        except Exception:
            return None

    def _uia_worker(self, fg, x, y):
        try:
            with self.uia_lock:
                self.uia.stdin.write("check\n")
                self.uia.stdin.flush()
                line = self.uia.stdout.readline().strip()
        except Exception:
            line = "ERR"
        self.dbg("uia -> %s" % line)
        self.q.put(("uia", (fg, x, y, line)))

    def popup_menu(self, e):
        try:
            self.menu.tk_popup(e.x_root, e.y_root)
        except Exception:
            pass

    def show_from_tray(self):
        try:
            self.show()
        except Exception:
            pass

    def quit_app(self):
        try:
            if getattr(self, "tray_proc", None):
                self.tray_proc.terminate()
        except Exception:
            pass
        try:
            self.root.destroy()
        except Exception:
            pass
        os._exit(0)

    def _start_tray(self):
        self.tray_proc = None
        try:
            import subprocess
            ps = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tray.ps1")
            if os.path.exists(ps):
                self.tray_proc = subprocess.Popen(
                    ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", ps],
                    creationflags=0x08000000)
        except Exception:
            self.tray_proc = None

    def on_toggle(self):
        self.enabled = not self.enabled
        if self.enabled:
            self.toggle_btn.config(text="开", bg="#2e7d32")
            self.sw_btn.config(text="译 ●", fg="#4ade80")
        else:
            self.toggle_btn.config(text="关", bg="#555555")
            self.sw_btn.config(text="译 ○", fg="#9a9a9a")
            self.hide()

    def watch_focus(self):
        if not self.enabled:
            self.root.after(40, self.watch_focus)
            return
        try:
            down = bool(user32.GetAsyncKeyState(0x01) & 0x8000)
            if self._mouse_was_down and not down:
                fg = user32.GetForegroundWindow()
                self.dbg("click fg=%s ours=%s ibeam=%s state=%s uia=%s" % (fg, same_process(fg), cursor_is_ibeam(), self.root.state(), bool(self.uia)))
                if fg and (not same_process(fg)):
                    if self.uia:
                        pt = POINT()
                        user32.GetCursorPos(ctypes.byref(pt))
                        threading.Thread(target=self._uia_worker, args=(fg, pt.x, pt.y), daemon=True).start()
                    else:
                        if self.root.state() != "withdrawn":
                            self.hide()
            self._mouse_was_down = down
        except Exception:
            pass
        self.root.after(40, self.watch_focus)

    def show(self):
        self.prev = user32.GetForegroundWindow()
        self.top = user32.GetAncestor(self.root.winfo_id(), 2) or self.root.winfo_id()
        self.monitor_on = True
        self.enabled = True
        self.toggle_btn.config(text="开", bg="#2e7d32")
        self.sw_btn.config(text="译 ●", fg="#4ade80")
        pt = POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        self.anchor = (pt.x, pt.y)
        self._mouse_was_down = bool(user32.GetAsyncKeyState(0x01) & 0x8000)
        self.root.deiconify()
        self.place_window()
        self.root.lift()
        self.root.attributes("-topmost", True)
        round_corners(self.top)
        self.entry.delete(0, "end")
        self.last_text = ""
        self.result = ""
        self.result_for = ""
        self.out.config(text="")
        self.place_window()
        self.gen += 1
        self.entry.focus_force()
        force_foreground(self.top)
        self.entry.focus_force()
        self.hint.config(text="打中文 → 下面显示英文 → 回车/点发送，英文填进刚才的窗口（Esc 关）", fg="#6b6b6b")

    def hide(self):
        self.monitor_on = False
        self.root.withdraw()

    # 实时预览（后台翻）
    def auto_watch(self):
        try:
            t = self.entry.get()
            if t != self.last_text:
                self.last_text = t
                self.gen += 1
                self.place_window()
                g = self.gen
                if t.strip():
                    self.root.after(450, lambda: self._kick(g, t))
        except Exception:
            pass
        self.root.after(100, self.auto_watch)

    def _kick(self, g, t):
        if g != self.gen:
            return
        threading.Thread(target=self._preview_worker, args=(g, t), daemon=True).start()

    def _preview_worker(self, g, t):
        try:
            if tp.has_cjk(t):
                en, note = tp.translate(t)
            else:
                en = tp.back(t) or t
            if en:
                self.q.put(("preview", (g, t, en)))
        except Exception:
            pass

    def poll_q(self):
        try:
            while True:
                kind, val = self.q.get_nowait()
                if kind == "show":
                    self.show()
                elif kind == "quit":
                    self.quit_app()
                elif kind == "preview":
                    g, t, en = val
                    if g == self.gen or t == self.entry.get().strip():
                        self.result = en
                        self.result_for = t
                        self.out.config(text="1  " + en)
                        self.place_window()
                elif kind == "uia":
                    fg, x, y, line = val
                    ok = uia_ok(line)
                    self.dbg("uia act ok=%s state=%s" % (ok, self.root.state()))
                    if ok:
                        if self.root.state() == "withdrawn":
                            self.show()
                        self.prev = fg
                        self.anchor = (x, y)
                        self.place_window()
                        force_foreground(self.top)
                        self.entry.focus_force()
                    else:
                        if self.root.state() != "withdrawn":
                            self.hide()
                elif kind == "insert":
                    self.insert_text(val)
                elif kind == "err":
                    self.hint.config(text="翻不了：%s" % val, fg="#f87171")
        except queue.Empty:
            pass
        self.root.after(100, self.poll_q)

    def on_send(self, e=None):
        t = self.entry.get().strip()
        if not t:
            return "break"
        self.gen += 1
        if self.result and self.result_for == t:
            self.insert_text(self.result)
        else:
            self.hint.config(text="正在翻……", fg="#0067c0")
            threading.Thread(target=self._send_worker, args=(t,), daemon=True).start()
        return "break"

    def _send_worker(self, t):
        try:
            if tp.has_cjk(t):
                en, note = tp.translate(t)
            else:
                en = tp.back(t) or t
            self.q.put(("insert", en or t))
        except Exception as ex:
            self.q.put(("err", str(ex)))

    def insert_text(self, out):
        old_clip = None
        try:
            old_clip = self.root.clipboard_get()
        except Exception:
            old_clip = None
        try:
            self.root.clipboard_clear()
            self.root.clipboard_append(out)
            self.root.update()
        except Exception:
            pass
        self.hide()
        time.sleep(0.12)
        h = self.prev
        if h:
            user32.ShowWindow(h, 9)
            user32.SetForegroundWindow(h)
            time.sleep(0.15)
        send_ctrl_v()
        if old_clip is not None:
            time.sleep(0.12)
            try:
                self.root.clipboard_clear()
                self.root.clipboard_append(old_clip)
                self.root.update()
            except Exception:
                pass


def single_instance_check():
    try:
        s = socket.create_connection(("127.0.0.1", PORT), timeout=0.4)
        s.sendall(b"show")
        s.close()
        return True
    except Exception:
        return False


def listen(app):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        srv.bind(("127.0.0.1", PORT))
        srv.listen(4)
    except Exception:
        return
    while True:
        try:
            c, _ = srv.accept()
            data = c.recv(16)
            c.close()
            if data.strip().startswith(b"quit"):
                app.q.put(("quit", None))
            else:
                app.q.put(("show", None))
        except Exception:
            time.sleep(0.5)


if __name__ == "__main__":
    if single_instance_check():
        sys.exit(0)
    app = App()
    threading.Thread(target=listen, args=(app,), daemon=True).start()
    app.root.mainloop()
