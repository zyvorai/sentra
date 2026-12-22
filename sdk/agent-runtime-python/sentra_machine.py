# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Local Linux machines for trusted operators. QMP and QGA stay on private Unix sockets."""
import argparse
import base64
import fcntl
import json
import os
import re
import secrets
import signal
import shutil
import socket
import subprocess
import sys
import time
import webbrowser
from contextlib import contextmanager
from pathlib import Path

import sentra_oci
import sentra_recovery
from sentra_interactive import Computer, Preview, control
from sentra_projects import Templates, sync
from sentra_review import baseline, collect, review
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

    def launch_args(self, checkpoint=None, *, tablet=False):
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
        if tablet:
            args += ["-device", "qemu-xhci", "-device", "usb-tablet"]
        if checkpoint is not None:
            args += ["-loadvm", label(checkpoint)]
        return args

    def start(self, checkpoint=None, *, tablet=False):
        with self.offline():
            subprocess.run(self.launch_args(checkpoint, tablet=tablet), cwd=self.root, check=True)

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

    def exec(self, argv, timeout=30, *, stdin=None):
        require(isinstance(argv, list) and argv and all(isinstance(a, str) for a in argv),
                "supply command arguments")
        options = {"capture-output": True}
        if stdin is not None:
            require(isinstance(stdin, bytes) and len(stdin) <= 100000, "invalid stdin")
            options["input-data"] = base64.b64encode(stdin).decode()
        pid = self.guest("guest-exec", path=argv[0], arg=argv[1:], **options)["pid"]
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

    @property
    def computer(self):
        return Computer(self)

    def preview(self, port, ttl=300):
        return Preview(self, port, ttl)

    def review(self, directory, files, **options):
        return review(self, directory, files, **options)

    def sync(self, directory, files, **options):
        return sync(self, directory, files, **options)

    def desktop(self, port=6080, assets="/usr/share/novnc"):
        with control(self):
            self._desktop(port, assets)

    def _desktop(self, port, assets):
        require(type(port) is int and 1024 <= port <= 65535, "invalid browser port")
        require((Path(assets) / "vnc.html").is_file(), "install noVNC assets")
        password = secrets.token_urlsafe(6)
        url = f"http://127.0.0.1:{port}/vnc.html?autoconnect=1"
        with subprocess.Popen(["websockify", "--web", assets, "--unix-target",
                               str(self.root / "display.sock"), f"127.0.0.1:{port}"],
                              start_new_session=True) as proxy:
            try:
                time.sleep(.5)
                require(proxy.poll() is None, "desktop proxy failed")
                self.qmp("set_password", protocol="vnc", password=password)
                self.qmp("expire_password", protocol="vnc", time="never")
                print(url, "Temporary VNC password:", password, file=sys.stderr)
                webbrowser.open(url)
                proxy.wait()
            finally:
                # QEMU VNC only supports connected=keep. Stop the proxy's
                # worker processes as well as its listener before handback.
                try:
                    os.killpg(proxy.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                finally:
                    self.qmp("expire_password", protocol="vnc", time="now")

    def inspect(self, verify=False):
        with self.offline():
            return sentra_recovery.inventory(self.root, verify)

    def branch(self, destination, checkpoint, *, keep=1, dry_run=False):
        return sentra_recovery.branch(self, destination, checkpoint, keep, dry_run)

    def fanout(self, destination, checkpoint, count, **options):
        return sentra_recovery.fanout(self, destination, checkpoint, count, **options)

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
    fleet = sub.add_parser("fanout", help="plan or publish independent checkpoint copies")
    fleet.add_argument("directory")
    fleet.add_argument("destination")
    fleet.add_argument("checkpoint")
    fleet.add_argument("--count", type=int, required=True)
    fleet.add_argument("--keep", type=int, default=1)
    fleet.add_argument("--expect", help="publish only with this plan SHA-256")
    fleet.add_argument("--max-virtual-bytes", type=int)
    inspect = sub.add_parser("inspect", help="show offline disk and checkpoint inventory")
    inspect.add_argument("directory")
    inspect.add_argument("--verify", action="store_true")
    compare = sub.add_parser("compare", help="compare two stopped machines")
    compare.add_argument("directory")
    compare.add_argument("other")
    preview = sub.add_parser("preview")
    preview.add_argument("directory")
    preview.add_argument("port", type=int)
    preview.add_argument("--ttl", type=int, default=300)
    gather = sub.add_parser("collect", help="combine selected edits from running workers")
    capture = sub.add_parser("baseline", help="verify and save the shared starting files")
    capture.add_argument("workspace")
    capture.add_argument("files", nargs="+")
    capture.add_argument("--worker", action="append", required=True)
    capture.add_argument("--output", required=True)
    gather.add_argument("--base", nargs=2, metavar=("SNAPSHOT", "SHA256"))
    gather.add_argument("workspace")
    gather.add_argument("files", nargs="+")
    gather.add_argument("--worker", action="append", required=True, help="local machine directory")
    gather.add_argument("--take", action="append", nargs=2, metavar=("FILE", "WORKER"), default=[])
    gather.add_argument("--preview", action="store_true")
    gather.add_argument("--expect")
    gather.add_argument("--output")
    inspect_files = sub.add_parser("review", help="review guest changes and export a pinned Git patch")
    inspect_files.add_argument("directory")
    inspect_files.add_argument("workspace")
    inspect_files.add_argument("files", nargs="+")
    inspect_files.add_argument("--preview", action="store_true", help="include the patch in JSON")
    inspect_files.add_argument("--expect", help="review digest from a previous preview")
    inspect_files.add_argument("--output", help="new private patch file")
    inspect_files.add_argument("--check", action="store_true", help="exit 3 if changed")
    workspace = sub.add_parser("sync")
    workspace.add_argument("directory")
    workspace.add_argument("direction", choices=["push", "pull"])
    workspace.add_argument("workspace")
    workspace.add_argument("files", nargs="+")
    workspace.add_argument("--apply", action="store_true")
    workspace.add_argument("--replace", action="store_true")
    for op in ("template-list", "template-publish", "template-create"):
        cmd = sub.add_parser(op)
        cmd.add_argument("registry")
        if op != "template-list":
            cmd.add_argument("ref")
            cmd.add_argument("directory")
        if op == "template-create":
            cmd.add_argument("digest")
    for op in ("click", "keys", "scroll", "screenshot"):
        cmd = sub.add_parser(op)
        cmd.add_argument("directory")
        if op == "click":
            cmd.add_argument("x", type=int)
            cmd.add_argument("y", type=int)
        elif op == "keys":
            cmd.add_argument("codes", nargs="+")
        elif op == "scroll":
            cmd.add_argument("lines", type=int)
        else:
            cmd.add_argument("output")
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
            cmd.add_argument("--tablet", action="store_true")
        elif name == "ports":
            group = cmd.add_mutually_exclusive_group()
            group.add_argument("--publish", action="store_true")
            group.add_argument("--watch", action="store_true")
        elif name == "exec":
            cmd.add_argument("argv", nargs=argparse.REMAINDER)
        elif name == "desktop":
            cmd.add_argument("--port", type=int, default=6080)
    for name, handler, fields in [
            ("template-verify", sentra_oci.verify, ["digest"]),
            ("template-export", sentra_oci.export_layout, ["digest", "directory"]),
            ("template-import", sentra_oci.import_layout, ["directory", "pin"]),
            ("template-push", sentra_oci.push, ["digest", "repo", "tag"]),
            ("template-pull", sentra_oci.pull, ["repo", "pin"])]:
        cmd = sub.add_parser(name)
        cmd.add_argument("registry", help="private local catalog directory")
        cmd.add_argument("ref", help="local name@version")
        for field in fields:
            cmd.add_argument(field, help={"pin": "trusted sha256: manifest digest",
                                         "digest": "trusted bundle SHA-256 without prefix",
                                         "repo": "registry.example.org/team/image"}.get(field))
        cmd.set_defaults(oci=handler, fields=fields)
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
    if action.startswith("template-"):
        registry = Templates(args.registry)
        if hasattr(args, "oci"):
            receipt = args.oci(registry, args.ref, *(getattr(args, key) for key in args.fields))
            print(json.dumps(receipt))
        elif action == "template-list":
            print(json.dumps(registry.versions()))
        elif action == "template-publish":
            print(registry.publish(Machine(args.directory), args.ref))
        else:
            registry.instantiate(args.ref, args.directory, args.digest)
        return
    if action in ("baseline", "collect"):
        require(2 <= len(args.worker) <= 32, "select 2-32 workers")
        machines = [Machine(path) for path in args.worker]
        if action == "baseline":
            print(json.dumps(baseline(machines, args.workspace, args.files, args.output)))
            return 0
        choices = dict(args.take)
        require(len(choices) == len(args.take), "duplicate resolution")
        report = collect(machines, args.workspace, args.files, base=args.base,
                         take=choices, preview=args.preview, output=args.output, expect=args.expect)
        print(json.dumps(report))
        return 3 if report["conflicts"] else 0
    machine = Machine(args.directory)
    if action == "branch":
        print(json.dumps(machine.branch(args.destination, args.checkpoint,
                                        keep=args.keep, dry_run=args.dry_run)))
    elif action == "fanout":
        result = machine.fanout(args.destination, args.checkpoint, args.count, keep=args.keep,
                                expect=args.expect, max_virtual_bytes=args.max_virtual_bytes)
        print(json.dumps(result))
        return 0 if result["within_budget"] else 1
    elif action == "inspect":
        print(json.dumps(machine.inspect(args.verify)))
    elif action == "compare":
        print(json.dumps(machine.compare(Machine(args.other))))
    elif action == "start":
        machine.start(args.checkpoint, tablet=args.tablet)
    elif action == "preview":
        with machine.preview(args.port, args.ttl) as proxy:
            proxy.run()
    elif action == "review":
        report = machine.review(args.workspace, args.files, preview=args.preview,
                                output=args.output, expect=args.expect)
        print(json.dumps(report))
        if args.check and report["changed"]:
            return 3
    elif action == "sync":
        rows = machine.sync(args.workspace, args.files, direction=args.direction,
                            apply=args.apply, replace=args.replace)
        print(json.dumps(rows))
        return int(any(row["state"] in ("conflict", "missing") for row in rows))
    elif action == "click":
        machine.computer.click(args.x, args.y)
    elif action == "keys":
        machine.computer.keys(*args.codes)
    elif action == "scroll":
        machine.computer.scroll(args.lines)
    elif action == "screenshot":
        image = machine.computer.screenshot()
        with open(args.output, "xb", opener=lambda p, f: os.open(p, f, 0o600)) as dst:
            dst.write(image)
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
