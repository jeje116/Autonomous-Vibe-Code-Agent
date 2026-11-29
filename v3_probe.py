"""Observe JMA project room controls together in one macOS accessibility snapshot."""
import argparse
import json
import os
import tempfile
from pathlib import Path
import re
import subprocess
import time


def record_pair(project, messages):
    proofs = set()
    for message in messages:
        lines = [line.strip() for line in message.splitlines()]
        if lines.count("task_id=PAIR_001") != 1:
            continue
        for line in lines:
            match = re.fullmatch(r"bukti=([\w-]{1,80})", line)
            if match:
                proofs.add(match[1])
    if not proofs:
        return {"status": "MENUNGGU_PESAN_UJI"}
    if len(proofs) != 1:
        return {"status": "HOLD_BUKTI_BERBEDA"}
    folder = Path(__file__).resolve().parent.parent / project / ".agents" / "bridge_io"
    if not folder.is_dir() or folder.resolve() != folder:
        raise RuntimeError(f"Folder bridge tidak valid untuk {project}")
    record = dict(user_id="JMA", project_id=project, task_id="PAIR_001", bukti=proofs.pop())
    target = folder / "PAIR_001.receipt.json"
    with tempfile.NamedTemporaryFile(dir=folder, mode="w", delete=False) as out:
        tmp = Path(out.name)
        json.dump(record, out)
    try:
        try:
            os.link(tmp, target)
        except FileExistsError:
            if target.is_symlink() or json.loads(target.read_text()) != record:
                return {"status": "HOLD_RECEIPT_KONFLIK"}
    finally:
        tmp.unlink()
    return {"status": "DITERIMA", **record}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project_ids", nargs="+")
    parser.add_argument("--visit", action="store_true", help="Visit each pilot room once and restore the initial room.")
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--open-projects", action="store_true",
                        help="Open each detected pilot project once per worker session.")
    args = parser.parse_args()
    if not all(re.fullmatch(r"[A-Z0-9_]{1,64}", p) for p in args.project_ids):
        parser.error("project_id harus terdiri dari A–Z, 0–9 atau garis bawah.")
    rooms = {f"JMA - {project}": project for project in args.project_ids}
    reader = Path(__file__).with_name("ax_reader").resolve()
    if args.visit:
        def snapshot():
            data = json.loads(subprocess.check_output([str(reader)], timeout=30, text=True))
            if len(data.get("windows", [])) != 1:
                raise SystemExit("Uji pindah room memerlukan satu jendela ChatGPT.")
            return data["windows"][0]

        def select(title, restore=False):
            current = snapshot()
            if current["title"] == title:
                return current
            press = subprocess.run([str(reader), "--select-room", title], capture_output=True, text=True, timeout=30)
            if press.returncode:
                if not restore:
                    raise SystemExit(press.stdout.strip() or press.stderr.strip())
                subprocess.run([str(reader), "--back-from", current["title"]], check=True, timeout=30)
            for _ in range(20):
                time.sleep(0.4)
                current = snapshot()
                if current["title"] == title:
                    return current
            raise SystemExit("Judul room tujuan belum terkonfirmasi.")

        initial = snapshot()["title"]
        if initial not in rooms:
            raise SystemExit("Mulai uji dari salah satu room pilot.")
        try:
            for title, project in rooms.items():
                win = select(title)
                for _ in range(10):
                    detail = json.loads(subprocess.check_output([str(reader), "--pilot-messages"], text=True, timeout=30))
                    if detail.get("title") == title:
                        break
                    time.sleep(0.5)
                else:
                    raise SystemExit("Isi percakapan belum cocok dengan " + title)
                print(json.dumps({"visited": title, **record_pair(project, detail["messages"])}), flush=True)
        finally:
            select(initial, restore=True)
        return
    previous = None
    opened = set()
    while True:
        proc = subprocess.run([str(reader), "--probe-room", *rooms], text=True,
                              capture_output=True, timeout=30, check=True)
        record = json.loads(proc.stdout)
        findings = {}
        for title, project in rooms.items():
            hits = [m for m in record.get("matches", []) if m.get("room") == title]
            findings[project] = hits
            if (args.open_projects and project not in opened and record["status"] == "OK"
                    and any(hit["role"] == "AXButton" for hit in hits)):
                from chat_bridge import open_project_in_antigravity
                folder = open_project_in_antigravity(project, preserve_existing=True)
                opened.add(project)
                print(f"[V3] {title} -> {folder} (permintaan buka diterima)", flush=True)
        report = {"user_id": "JMA", "status": record["status"], "projects": findings}
        if report != previous:
            print(json.dumps(report, ensure_ascii=False), flush=True)
            previous = report
        if args.once:
            return
        time.sleep(3)


if __name__ == "__main__":
    main()
