# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Local Linux machines for trusted operators. QMP and QGA stay on private Unix sockets."""
import argparse
import base64
import fcntl
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import time
import webbrowser
from contextlib import contextmanager
from pathlib import Path

import sentra_recovery
from sentra_bundle import check_disk, load_spec, pack, require, unpack


def rpc(path, command, args=None, *, guest=False):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(30)
        sock.connect(str(path))
        with sock.makefile("rb") as reader:
            def receive():
                line = reader.readline(1 << 20)
                require(line.endswith(b"\n"), "invalid monitor response")
                return json.loads(line)

            def execute(name, arguments):
                tag = secrets.token_hex(8)
                sock.sendall(json.dumps(dict(execute=name, arguments=arguments, id=tag)).encode() + b"\n")
                for _ in range(128):
                    msg = receive()
                    if msg.get("id") != tag:
                        continue
                    if "error" in msg:
                        raise RuntimeError(msg["error"]["desc"])
                    return msg["return"]
                raise RuntimeError("monitor reply missing")

            if not guest:
                require("QMP" in receive(), "expected QMP")
                execute("qmp_capabilities", {})
            return execute(command, args or {})


def label(value):
    require(isinstance(value, str) and re.fullmatch("[a-zA-Z][a-zA-Z0-9_-]{0,47}", value),
            "invalid checkpoint label")
    return value


def listeners(text, allowed):
    found = set()
    for line in text.splitlines():
        fields = line.split()
        if len(fields) < 5 or fields[0] != "LISTEN":
            continue
        address, _, port = fields[3].rpartition(":")
        if address in ("*", "0.0.0.0", "10.0.2.15") and re.fullmatch("[0-9]{1,5}", port):
            if int(port) in allowed:
                found.add(int(port))
    return sorted(found)


class Machine:
    def __init__(self, directory):
        self.root = Path(directory).resolve()
        require(self.root.is_dir() and self.root.stat().st_uid == os.getuid()
                and not self.root.stat().st_mode & 0o077, "expected private machine directory")
        self.spec = load_spec(self.root / "Sentrafile")

    @classmethod
    def create(cls, directory, image, spec="Sentrafile"):
        config = load_spec(spec)
        image = Path(image).resolve()
        require(image.is_file(), "expected raw disk file")
        root = Path(directory).absolute()
        root.mkdir(mode=0o700)
        try:
            subprocess.run(["qemu-img", "convert", "-f", "raw", "-O", "qcow2",
                            str(image), "disk.qcow2"], cwd=root, check=True)
            (root / "Sentrafile").write_text(json.dumps(config))
            return cls(root)
        except BaseException:
            shutil.rmtree(root)
            raise

    def qmp(self, command, **args):
        return rpc(self.root / "monitor.sock", command, args)

    def guest(self, command, **args):
        return rpc(self.root / "guest.sock", command, args, guest=True)

    @contextmanager
    def offline(self):
        with (self.root / ".operation").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self._check_offline()
            yield

    def _check_offline(self):
        require(not (self.root / "monitor.sock").exists(), "stop machine before offline operations")
        check_disk(self.root / "disk.qcow2")

    def launch_args(self, checkpoint=None):
        spec = self.spec
        args = ["qemu-system-x86_64", "-machine", "q35,accel=kvm:tcg", "-cpu", "qemu64",
                "-smp", str(spec["cpus"]), "-m", str(spec["memoryMiB"]),
                "-drive", "file=disk.qcow2,format=qcow2,if=virtio",
                "-qmp", "unix:monitor.sock,server=on,wait=off",
                "-device", "virtio-serial-pci",
                "-chardev", "socket,path=guest.sock,server=on,wait=off,id=ga",
                "-device", "virtserialport,chardev=ga,name=org.qemu.guest_agent.0",
                "-vnc", "unix:display.sock,password=on", "-daemonize"]
        if spec["network"] == "off":
            args += ["-nic", "none"]
        else:
            args += ["-netdev", "user,id=lan,restrict=on", "-device", "virtio-net-pci,netdev=lan"]
        if spec["gpu"] == "virgl":
            require(not checkpoint, "VirGL checkpoint restore unsupported")
            args += ["-vga", "none", "-device", "virtio-vga-gl", "-display", "egl-headless"]
        else:
            args += ["-display", "none"]
        if checkpoint is not None:
            args += ["-loadvm", label(checkpoint)]
        return args

    def start(self, checkpoint=None):
        with self.offline():
            subprocess.run(self.launch_args(checkpoint), cwd=self.root, check=True)

    def history(self):
        blocks = self.qmp("query-block")
        disks = [b["inserted"]["image"] for b in blocks if b.get("inserted", {}).get("drv") == "qcow2"]
        require(len(disks) == 1, "expected one qcow2 disk")
        return sorted(disks[0].get("snapshots", []), key=lambda s: (s["date-sec"], s["date-nsec"]))

    def hmp(self, line):
        output = self.qmp("human-monitor-command", **{"command-line": line})
        if line.startswith("hostfwd_remove lan ") and output.strip() == (
                "host forwarding rule for " + line.split()[-1] + " removed"):
            return
        if output.strip():
            raise RuntimeError(output)

    def checkpoint(self, name):
        require(self.spec["gpu"] == "off", "VirGL checkpoint unsupported")
        label(name)
        require(all(s["name"] != name for s in self.history()), "checkpoint exists")
        self.hmp("savevm " + name)
        require(any(s["name"] == name for s in self.history()), "checkpoint unconfirmed")

    def rewind(self, name):
        require(self.spec["gpu"] == "off", "VirGL rewind unsupported")
        history = self.history()
        if re.fullmatch(r"~[0-9]{1,4}", name):
            index = int(name[1:])
            require(index < len(history), "generation unavailable")
            name = history[-1-index]["name"]
        require(any(s["name"] == name for s in history), "unknown checkpoint")
        self.hmp("loadvm " + label(name))

    def exec(self, argv, timeout=30):
        require(isinstance(argv, list) and argv and all(isinstance(a, str) for a in argv),
                "supply command arguments")
        pid = self.guest("guest-exec", path=argv[0], arg=argv[1:], **{"capture-output": True})["pid"]
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            status = self.guest("guest-exec-status", pid=pid)
            if status["exited"]:
                require(not status.get("out-truncated") and not status.get("err-truncated"),
                        "guest output truncated")
                return dict(code=status.get("exitcode", -1), **{
                    key: base64.b64decode(status.get(field, ""), validate=True).decode(errors="replace")
                    for key, field in [("stdout", "out-data"), ("stderr", "err-data")]})
            time.sleep(.1)
        raise TimeoutError("guest command may still be running")

    def ports(self, publish=False):
        require(self.spec["network"] == "restricted", "network disabled")
        result = self.exec(["ss", "-H", "-4", "-ltn"])
        require(result["code"] == 0, "cannot enumerate guest TCP listeners")
        ports = listeners(result["stdout"], self.spec["ports"])
        if publish:
            for port in ports:
                self.hmp(f"hostfwd_add lan tcp:127.0.0.1:{port}-:{port}")
        return ports

    def watch_ports(self, interval=2):
        """Keep only this invoker's loopback forwards in sync until interrupted."""
        owned = set()
        def remove(port):
            self.hmp(f"hostfwd_remove lan tcp:127.0.0.1:{port}")
            owned.remove(port)
        try:
            while True:
                active = set(self.ports())
                for port in sorted(owned - active):
                    remove(port)
                for port in sorted(active - owned):
                    self.hmp(f"hostfwd_add lan tcp:127.0.0.1:{port}-:{port}")
                    owned.add(port)
                yield sorted(owned)
                time.sleep(interval)
        finally:
            for port in sorted(owned):
                try:
                    remove(port)
                except (RuntimeError, OSError, ValueError):
                    print(f"Check loopback forward {port} before reuse", file=sys.stderr)

    def desktop(self, port=6080, assets="/usr/share/novnc"):
        require(type(port) is int and 1024 <= port <= 65535, "invalid browser port")
        require((Path(assets) / "vnc.html").is_file(), "install noVNC assets")
        password = secrets.token_urlsafe(6)
        self.qmp("set_password", protocol="vnc", password=password)
        url = f"http://127.0.0.1:{port}/vnc.html?autoconnect=1"
        with subprocess.Popen(["websockify", "--web", assets, "--unix-target",
                               str(self.root / "display.sock"), f"127.0.0.1:{port}"]) as proxy:
            try:
                time.sleep(.5)
                require(proxy.poll() is None, "desktop proxy failed")
                print(url, "Temporary VNC password:", password, file=sys.stderr)
                webbrowser.open(url)
                proxy.wait()
            finally:
                proxy.terminate()
                self.qmp("expire_password", protocol="vnc", time="now")

    def inspect(self, verify=False):
        with self.offline():
            return sentra_recovery.inventory(self.root, verify)

    def branch(self, destination, checkpoint, *, keep=1, dry_run=False):
        return sentra_recovery.branch(self, destination, checkpoint, keep, dry_run)

    def compare(self, other):
        return sentra_recovery.compare(self, other)

    def export(self, output):
        with self.offline():
            return pack(self.root, output)


def transfer(bundle, digest, host, destination):
    """Send an offline bundle to an existing, trusted SSH host alias."""
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", host), "invalid SSH alias")
    label(destination)
    require(re.fullmatch("[0-9a-f]{64}", digest), "invalid digest")
    with open(bundle, "rb") as stream:
        subprocess.run(["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", host,
                        "sentra-machine", "import", destination, "-", digest], stdin=stream, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    branch = sub.add_parser("branch", help="restore a stopped machine into a new directory")
    branch.add_argument("directory")
    branch.add_argument("destination")
    branch.add_argument("checkpoint")
    branch.add_argument("--keep", type=int, default=1)
    branch.add_argument("--dry-run", action="store_true")
    inspect = sub.add_parser("inspect", help="show offline disk and checkpoint inventory")
    inspect.add_argument("directory")
    inspect.add_argument("--verify", action="store_true")
    compare = sub.add_parser("compare", help="compare two stopped machines")
    compare.add_argument("directory")
    compare.add_argument("other")
    create = sub.add_parser("create")
    create.add_argument("directory")
    create.add_argument("raw")
    create.add_argument("--spec", default="Sentrafile")
    restore = sub.add_parser("import")
    restore.add_argument("directory")
    restore.add_argument("bundle")
    restore.add_argument("digest")
    send = sub.add_parser("transfer")
    for field in ("bundle", "digest", "host", "destination"):
        send.add_argument(field)
    for name in ("start", "status", "stop", "poweroff", "history", "checkpoint", "rewind",
                 "ports", "desktop", "export", "exec"):
        cmd = sub.add_parser(name)
        cmd.add_argument("directory")
        if name in ("checkpoint", "rewind", "export"):
            cmd.add_argument("value")
        elif name == "start":
            cmd.add_argument("--checkpoint")
        elif name == "ports":
            group = cmd.add_mutually_exclusive_group()
            group.add_argument("--publish", action="store_true")
            group.add_argument("--watch", action="store_true")
        elif name == "exec":
            cmd.add_argument("argv", nargs=argparse.REMAINDER)
        elif name == "desktop":
            cmd.add_argument("--port", type=int, default=6080)
    args = parser.parse_args()
    action = args.action
    if action == "create":
        Machine.create(args.directory, args.raw, args.spec)
        return
    if action == "import":
        if args.bundle == "-":
            unpack(sys.stdin.buffer, args.directory, args.digest)
        else:
            with open(args.bundle, "rb") as src:
                unpack(src, args.directory, args.digest)
        return
    if action == "transfer":
        transfer(args.bundle, args.digest, args.host, args.destination)
        return
    machine = Machine(args.directory)
    if action == "branch":
        print(json.dumps(machine.branch(args.destination, args.checkpoint,
                                        keep=args.keep, dry_run=args.dry_run)))
    elif action == "inspect":
        print(json.dumps(machine.inspect(args.verify)))
    elif action == "compare":
        print(json.dumps(machine.compare(Machine(args.other))))
    elif action == "start":
        machine.start(args.checkpoint)
    elif action == "stop":
        machine.qmp("system_powerdown")
    elif action == "poweroff":
        machine.qmp("quit")
    elif action == "status":
        print(json.dumps(machine.qmp("query-status")))
    elif action == "desktop":
        machine.desktop(args.port)
    elif action == "history":
        print(json.dumps(machine.history()))
    elif action == "ports":
        if args.watch:
            for active in machine.watch_ports():
                print(json.dumps(active), flush=True)
        else:
            print(json.dumps(machine.ports(args.publish)))
    elif action == "exec":
        result = machine.exec(args.argv)
        print(result["stdout"], end="")
        print(result["stderr"], end="", file=sys.stderr)
        return result["code"]
    elif action == "export":
        print(machine.export(args.value))
    elif action == "checkpoint":
        machine.checkpoint(args.value)
    elif action == "rewind":
        machine.rewind(args.value)


if __name__ == "__main__":
    sys.exit(main())
