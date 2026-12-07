import os
import sys
import subprocess
import threading
import webbrowser
import socket
import tkinter as tk
from tkinter import ttk, messagebox

HERE = os.path.dirname(os.path.abspath(__file__))
DOOM_DIR = os.path.join(HERE, "doom-js")
DEVSERVER = os.path.join(DOOM_DIR, "devserver.py")
WEBSITE_DIR = os.path.join(DOOM_DIR, "website")
DEFAULT_PORT = 8080


def port_in_use(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", port)) == 0


class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("DoomSeek")
        self.resizable(False, False)
        self.configure(padx=14, pady=14)
        self.proc = None

        tk.Label(self, text="DoomSeek", font=("Segoe UI", 14, "bold")).grid(
            row=0, column=0, columnspan=4, sticky="w"
        )
        tk.Label(self, text="Can an AI escape Hell? — alpha", font=("Segoe UI", 9), fg="#555").grid(
            row=1, column=0, columnspan=4, sticky="w", pady=(2, 10)
        )
        tk.Label(self, text=f"Game dir: {DOOM_DIR}", font=("Segoe UI", 9), fg="#555").grid(
            row=2, column=0, columnspan=4, sticky="w", pady=(0, 10)
        )

        tk.Label(self, text="Port:").grid(row=3, column=0, sticky="w")
        self.port_var = tk.StringVar(value=str(DEFAULT_PORT))
        self.port_spin = tk.Spinbox(self, from_=1, to=65535, textvariable=self.port_var, width=8)
        self.port_spin.grid(row=3, column=1, sticky="w", padx=(4, 12))

        self.status_var = tk.StringVar(value="Stopped")
        self.status_lbl = tk.Label(self, textvariable=self.status_var, font=("Segoe UI", 10, "bold"), fg="#b00020")
        self.status_lbl.grid(row=3, column=2, columnspan=2, sticky="e")

        btns = tk.Frame(self)
        btns.grid(row=4, column=0, columnspan=4, sticky="we", pady=(10, 8))
        self.start_btn = ttk.Button(btns, text="Start server", command=self.start_server)
        self.start_btn.pack(side="left", padx=(0, 6))
        self.stop_btn = ttk.Button(btns, text="Stop server", command=self.stop_server, state="disabled")
        self.stop_btn.pack(side="left", padx=(0, 6))
        self.open_btn = ttk.Button(btns, text="Open in browser", command=self.open_browser)
        self.open_btn.pack(side="left")

        tk.Label(self, text="Log:").grid(row=5, column=0, columnspan=4, sticky="w")
        self.log = tk.Text(self, width=76, height=12, state="disabled", font=("Consolas", 9))
        self.log.grid(row=6, column=0, columnspan=4, sticky="we")

        self.protocol("WM_DELETE_WINDOW", self.on_close)
        self.after(1000, self.poll)

    def ui_log(self, msg):
        self.log.configure(state="normal")
        self.log.insert("end", msg + "\n")
        self.log.see("end")
        self.log.configure(state="disabled")

    def set_status(self, running):
        if running:
            self.status_var.set("Running")
            self.status_lbl.configure(fg="#1b7f3a")
            self.start_btn.configure(state="disabled")
            self.stop_btn.configure(state="normal")
            self.port_spin.configure(state="disabled")
        else:
            self.status_var.set("Stopped")
            self.status_lbl.configure(fg="#b00020")
            self.start_btn.configure(state="normal")
            self.stop_btn.configure(state="disabled")
            self.port_spin.configure(state="normal")

    def get_port(self):
        try:
            port = int(self.port_var.get().strip())
            if not (1 <= port <= 65535):
                raise ValueError
            return port
        except ValueError:
            messagebox.showerror("Invalid port", "Port must be a number between 1 and 65535.")
            return None

    def start_server(self):
        if self.proc and self.proc.poll() is None:
            return
        port = self.get_port()
        if port is None:
            return
        if not os.path.isfile(DEVSERVER):
            messagebox.showerror("Missing file", f"devserver.py not found:\n{DEVSERVER}")
            return
        if port_in_use(port):
            messagebox.showerror(
                "Port in use",
                f"Port {port} is already in use.\nStop the other server or choose a different port.",
            )
            return
        cmd = [sys.executable, DEVSERVER, "--port", str(port), "--root", WEBSITE_DIR]
        creationflags = 0
        startupinfo = None
        if os.name == "nt":
            creationflags = subprocess.CREATE_NO_WINDOW
            startupinfo = subprocess.STARTUPINFO()
            startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        try:
            self.proc = subprocess.Popen(
                cmd,
                cwd=DOOM_DIR,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
                creationflags=creationflags,
                startupinfo=startupinfo,
            )
        except Exception as e:
            messagebox.showerror("Failed to start", str(e))
            self.proc = None
            return
        self.ui_log(f"> starting on port {port}")
        self.ui_log(f"> { ' '.join(cmd) }")
        self.set_status(True)
        threading.Thread(target=self._read_output, args=(self.proc,), daemon=True).start()

    def _read_output(self, proc):
        try:
            for line in proc.stdout:
                self.after(0, self.ui_log, line.rstrip())
        except Exception:
            pass

    def stop_server(self):
        proc = self.proc
        if not proc or proc.poll() is not None:
            self.proc = None
            self.set_status(False)
            return
        self.ui_log("> stopping server...")
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        self.proc = None
        self.set_status(False)
        self.ui_log("> server stopped.")

    def open_browser(self):
        port = self.get_port()
        if port is None:
            return
        url = f"http://127.0.0.1:{port}/"
        webbrowser.open(url)
        self.ui_log(f"> opened {url}")

    def poll(self):
        if self.proc and self.proc.poll() is not None:
            code = self.proc.returncode
            self.ui_log(f"> server exited (code {code}).")
            self.proc = None
            self.set_status(False)
        self.after(1000, self.poll)

    def on_close(self):
        if self.proc and self.proc.poll() is None:
            if not messagebox.askyesno("Server running", "The server is still running. Stop it and exit?"):
                return
            self.stop_server()
        self.destroy()


if __name__ == "__main__":
    app = App()
    app.mainloop()
