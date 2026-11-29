"""Run one confirmed desktop-room dispatch and retain its reply across retries."""
import argparse
import json
import re
import sqlite3
import time
from pathlib import Path

from chat_bridge import focus_and_trigger_antigravity


def run(project, packet, confirmed_reply=None):
    source = packet["room_id"]
    message = packet["message_id"]
    data = packet["dispatch"]
    if not re.fullmatch(r"[A-Z0-9_]+", project) or packet["room_title"] != f"JMA - {project}" or data["project_name"] != project:
        raise ValueError("Identitas room/proyek tidak cocok.")
    task = data["task_id"]
    if not re.fullmatch(r"[A-Za-z0-9_-]+", task):
        raise ValueError("ID tugas tidak valid.")
    folder = Path(__file__).resolve().parent.parent / project / ".agents/bridge_io"
    if folder.resolve() != folder or not folder.is_dir():
        raise ValueError("Lokasi proyek belum terverifikasi.")
    db = sqlite3.connect(folder / "v3_turns.sqlite")
    db.execute("CREATE TABLE IF NOT EXISTS turns(room TEXT, msg TEXT, task TEXT, state TEXT, reply TEXT, PRIMARY KEY(room,msg))")
    db.execute("BEGIN IMMEDIATE")
    existing = db.execute("SELECT state,reply FROM turns WHERE room=? AND msg=?", (source,message)).fetchone()
    markers = set(re.findall(r"\bEOF_TASK_[A-Za-z0-9_-]+", data["prompt_instructions"]))
    if len(markers) > 1:
        raise ValueError("Penanda akhir giliran ambigu.")
    token = markers.pop() if markers else "EOF_TASK_" + task
    report = folder / "ANTIGRAVITY_RESPONSE.md"
    if confirmed_reply is not None:
        if not existing or existing[0] not in ("reply_ready", "delivered") or existing[1] != confirmed_reply.strip():
            raise ValueError("Balasan yang dikonfirmasi berbeda dari laporan giliran ini.")
        db.execute("UPDATE turns SET state='delivered' WHERE room=? AND msg=?", (source,message))
        db.commit()
        return
    if existing:
        if existing[0] == "pending":
            # A live worker may still be waiting. Never submit the input twice.
            db.rollback()
            print("pending", flush=True)
            return
        db.rollback()
        print(existing[0], existing[1] or "", flush=True)
        return
    pending = db.execute("SELECT msg FROM turns WHERE state!='delivered'").fetchone()
    if pending:
        raise RuntimeError("Giliran sebelumnya masih terbuka: " + pending[0])
    db.execute("INSERT INTO turns VALUES(?,?,?,'pending',NULL)", (source,message,task))
    db.commit()
    report.write_text("RUNNING_TASK_" + task + "\n")
    prompt = data["prompt_instructions"] + f"\nTulis jawaban aktual ke .agents/bridge_io/ANTIGRAVITY_RESPONSE.md dengan baris terakhir {token}. Setelah itu tunggu balasan GPT."
    (folder / "CURRENT_PROMPT.md").write_text(prompt)
    trigger = f"Dari {packet['room_title']}, task {task}. Baca dan jalankan .agents/bridge_io/CURRENT_PROMPT.md untuk giliran ini. Persetujuan pengguna di chat asal mencakup: {packet['scope']}. Gunakan laporan bridge untuk balasan aktual."
    if not focus_and_trigger_antigravity(project, data.get("model_tier","fast"),trigger):
        raise RuntimeError("Pengiriman belum terkonfirmasi; periksa room sebelum retry.")
    print("Menunggu jawaban", flush=True)
    while True:
        reply = report.read_text().strip()
        if reply.splitlines()[-1:] == [token]:
            time.sleep(1.5)
            if report.read_text().strip() == reply:
                break
        time.sleep(2)
    db.execute("UPDATE turns SET state='reply_ready',reply=? WHERE room=? AND msg=?", (reply,source,message))
    db.commit()
    print(reply, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("project")
    parser.add_argument("packet", type=Path)
    parser.add_argument("--confirmed-reply", type=Path)
    args = parser.parse_args()
    run(args.project, json.loads(args.packet.read_text()),
        args.confirmed_reply.read_text() if args.confirmed_reply else None)
