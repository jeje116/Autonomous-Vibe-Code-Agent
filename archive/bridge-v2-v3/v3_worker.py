"""macOS Bridge V3. Run from Terminal with an unlocked desktop."""
import argparse
import fcntl
import hashlib
import json
import re
import sqlite3
import subprocess
import time
from pathlib import Path

from chat_bridge import extract_dispatch_blocks, open_project_in_antigravity

ROOT = Path(__file__).resolve().parent
STATE = ROOT / ".v3-worker.sqlite"
PILOT_TASK_LIMIT = 4


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def receipt_matches(body, reply, key):
    # AX may flatten paragraph boundaries in long user messages. Match the
    # complete content while allowing only whitespace differences.
    def compact(text):
        text = re.sub(r"```(?:text|bash|python)?", "", text)
        return "".join(text.replace("`", "").split())
    return (reply.endswith("EOF_V3_" + key)
            and compact(body) == compact(reply))


def access(mode, title, payload=None):
    proc = subprocess.run([ROOT / "v3_access", mode, title], input=payload,
                          capture_output=True, text=True, timeout=30)
    if proc.returncode:
        raise RuntimeError(proc.stderr.strip() or "AX unavailable")
    return json.loads(proc.stdout) if payload is None else None


def room_rows(title):
    try:
        rows = access("chat", title)
    except RuntimeError:
        access("chat-select", title, "select")
        time.sleep(0.7)
        rows = access("chat", title)
    if [r.get("AXTitle") for r in rows if r["r"] == "AXWebArea"] != [title]:
        raise RuntimeError("Judul percakapan belum cocok")
    return rows


def conversation(rows):
    # Only text inside user bubbles or assistant response containers is eligible.
    owners, groups = [], []
    for row in rows:
        classes = row.get("classes", [])
        owner = owners[row["p"]] if row["p"] >= 0 else None
        if "bg-user-message" in classes or any(c.startswith("Renderer-") for c in classes):
            owner = len(groups)
            groups.append(["user" if "bg-user-message" in classes else "assistant", []])
        owners.append(owner)
        if owner is not None and row["r"] == "AXStaticText":
            groups[owner][1].append(row.get("AXValue", ""))
    return [(role, "".join(parts).strip()) for role, parts in groups]


def ide_idle(rows):
    labels = [r.get("AXDescription", "").lower() for r in rows if r["r"] == "AXButton"]
    return "send message" in labels and not any(x.startswith("stop") for x in labels)


def update(db, key, phase, reply=None):
    db.execute("UPDATE jobs SET phase=?, reply=coalesce(?,reply) WHERE key=?", (phase,reply,key))
    db.commit()


def local_evidence(folder, key, report):
    transport = folder / ".agents/bridge_io" / ("V3_" + key + ".md")
    evidence = {"transport_matches_receipt": transport.resolve() == transport and
                transport.is_file() and transport.read_text().strip() == report,
                "dispatch_ref": key,
                "jumlah_footer_di_laporan_asli": report.splitlines().count("EOF_V3_"+key),
                "dua_baris_terakhir_laporan_asli": report.splitlines()[-2:]}
    match = re.search(r"^(?:- )?(?:path_absolut|absolute_path)=(.+)$", report, re.M)
    if match:
        path = Path(match[1].strip())
        if path.is_absolute() and folder in path.parents and path.resolve() == path:
            evidence["file"] = str(path)
            evidence["exists"] = path.is_file()
            if path.is_file():
                checksum = hashlib.sha256()
                with path.open("rb") as stream:
                    for chunk in iter(lambda: stream.read(65536), b""):
                        checksum.update(chunk)
                evidence.update(bytes=path.stat().st_size, sha256=checksum.hexdigest())
                task_match = re.search(r"^task_id=([A-Za-z0-9_-]+)$", report, re.M)
                if task_match and path == folder / (task_match[1] + ".txt") and path.stat().st_size <= 1024:
                    evidence["readback"] = path.read_text(errors="replace")
    return evidence


def audit_status(db, project, task, turns):
    latest = db.execute("SELECT task,key,reply,phase FROM jobs WHERE project=? ORDER BY rowid DESC LIMIT 1",
                        (project,)).fetchone()
    if not latest or (task and latest[0] != task) or latest[3] != "done" or len(turns) < 2:
        return None
    task, key, report, _ = latest
    (role, body), (author, audit) = turns[-2:]
    if role != "user" or author != "assistant":
        return None
    attempts = db.execute("SELECT attempt,payload FROM audit_retries WHERE ref=? ORDER BY attempt DESC", (key,)).fetchall()
    audit = audit.replace("\\_", "_")
    own_report = receipt_matches(body,report,key)
    own_retry = bool(attempts and receipt_matches(body,attempts[0][1],key))
    if not own_retry and not own_report:
        return None
    if own_retry:
        for pos in re.finditer(r"\{", audit):
            try:
                verdict, _ = json.JSONDecoder().raw_decode(audit[pos.start():])
            except ValueError:
                continue
            if verdict.get("ref") != key or verdict.get("task_id") != task:
                continue
            if verdict.get("status") == "PASS":
                return "PASS"
            if verdict.get("status") == "PLAN_CHANGE_REQUIRED":
                proof = verdict.get("failure_quote")
                if (isinstance(proof,str) and proof.strip() and proof in report
                    and re.search(r"\b(?:FAIL(?:ED|URE)?|ERROR|GAGAL|exit(?:_code| code)?[=: ]+[1-9]\d*)\b", proof,re.I)
                    and all(isinstance(verdict.get(k),str) and verdict[k].strip()
                            for k in ("failed_plan_step","required_change","why_original_plan_cannot_continue"))):
                    return "HOLD"
    elif task in audit and re.search(r"(audit akhir|final audit)",audit,re.I):
        if re.search(r"(?:audit akhir|final audit).{0,180}?PASS\s*[—–-]",audit,re.I|re.S) and not re.search(r"\bHOLD\b",audit,re.I):
            return "PASS"
    if attempts and not own_retry:
        return None  # Wait for readback of the already submitted audit request.
    # Earlier evidence envelopes accidentally repeated the transport footer.
    # Preserve their ledger entries, but give the corrected evidence its own attempts.
    repeated_footer = ("EOF_V3_" + key + "\n") * 2
    number = 1 + sum(not (payload + "\n").endswith(repeated_footer) for _,payload in attempts)
    sequence = attempts[0][0]+1 if attempts else 1
    if number > 2:
        if db.execute("INSERT OR IGNORE INTO audit_alerts VALUES(?)",(key,)).rowcount:
            db.commit()
            message = f"{project} / {task}: AUDIT_TEKNIS. Dua pembacaan ulang belum menghasilkan putusan yang dapat diverifikasi. Bukti lokal tersimpan. Periksa respons auditor."
            print(message,flush=True)
            subprocess.run(["osascript","-e","on run argv\n display notification (item 1 of argv) with title \"Bridge V3 — Audit teknis\"\nend run",message],check=False)
        return None
    evidence = local_evidence(ROOT.parent/project,key,report)
    payload = (f"Permintaan baca ulang audit {number}/2 untuk {project} / {task}. Periksa final plan dan laporan sebelumnya. "
               "Worker Mac sudah membaca bukti lokal berikut. Audit saja, tanpa dispatch atau eksekusi ulang. "
               "Balas satu JSON dengan ref, task_id dan status PASS jika bukti memenuhi rencana, AUDIT_TEKNIS jika bukti belum cukup, "
               "atau PLAN_CHANGE_REQUIRED hanya jika kegagalan eksekusi mengharuskan perubahan final plan. "
               "Untuk perubahan sertakan failed_plan_step, failure_quote persis dari laporan, required_change dan why_original_plan_cannot_continue. "
               "Jelaskan sebab dan tindakan berikut di room. Gunakan field ref berisi dispatch_ref.\n"
               +json.dumps(evidence,ensure_ascii=False)+"\nDua baris terakhir di atas adalah metadata hasil pemeriksaan. "
               "Berikut salinan lengkap berkas transport asli hingga akhir pesan. Hitung footer hanya di dalam salinan ini.\n"+report)
    db.execute("INSERT INTO audit_retries VALUES(?,?,?)",(key,sequence,payload))
    db.commit()
    try:
        access("chat-send","JMA - "+project,payload)
    except RuntimeError as exc:
        if str(exc) in ("Focus not confirmed","Composer unavailable or busy","Composer has another draft","Draft not verified"):
            db.execute("DELETE FROM audit_retries WHERE ref=? AND attempt=?",(key,sequence))
            db.commit()
        raise
    print(project,task,"meminta audit ulang",number,flush=True)
    return None


def process(db, project, close_after=None):
    title = "JMA - " + project
    rows = room_rows(title)
    turns = conversation(rows)
    if not turns:
        return
    active = db.execute("SELECT * FROM jobs WHERE project=? AND phase!='done'", (project,)).fetchone()
    folder = ROOT.parent / project
    if folder.resolve() != folder:
        raise RuntimeError("Lokasi proyek berbeda")
    if active:
        key, _, source, task, phase, trigger, reply = active
        if not any(role=="user" and digest(body)==source for role,body in turns):
            raise RuntimeError("Room asal tugas belum terkonfirmasi")
        if phase in ("returning","ready"):
            if any(role=="user" and receipt_matches(body,reply,key) for role,body in turns):
                update(db,key,"done")
                print(title,task,"laporan diterima",flush=True)
            elif phase=="ready":
                update(db,key,"returning")
                try:
                    access("chat-send",title,reply)
                except RuntimeError as exc:
                    if str(exc) != "Send not confirmed":
                        update(db,key,"ready")
                    raise
            return
        ide = access("ide",project)
        if not ide_idle(ide):
            return
        report = folder / ".agents/bridge_io" / ("V3_" + key + ".md")
        if report.is_file() and not report.is_symlink():
            value = report.read_text().strip()
            if value.splitlines()[-1:] == ["EOF_V3_"+key]:
                update(db,key,"ready",value)
                return
        visible = [r.get("AXValue","") for r in ide if r["r"]=="AXStaticText"]
        indices = [i for i,s in enumerate(visible) if trigger in s]
        if indices:
            after = "".join(visible[indices[-1]+1:])
            if re.search(r"(?:balas|reply|persetujuan|approve this plan)",after,re.I) and "approved" in after.lower():
                update(db,key,"ready","Review Antigravity untuk "+task+" di "+title+"\n"+after[:18000]+"\nEOF_V3_"+key)
        return
    if turns[-1][0] != "assistant":
        # A delivered report can remain the last message if the auditor never
        # answers. Wait for an idle composer before requesting another read.
        if any(r.get("AXDescription","").lower().startswith("stop") for r in rows):
            return
        last = db.execute("SELECT key,reply,task FROM jobs WHERE project=? AND phase='done' ORDER BY rowid DESC LIMIT 1",
                          (project,)).fetchone()
        if not last or (close_after and last[2] != close_after):
            return
        retry = db.execute("SELECT payload FROM audit_retries WHERE ref=? ORDER BY attempt DESC LIMIT 1",
                           (last[0],)).fetchone()
        expected = retry[0] if retry else last[1]
        if not receipt_matches(turns[-1][1], expected, last[0]):
            return
        observation = digest(expected)
        db.execute("INSERT OR IGNORE INTO audit_wait VALUES(?,?)",(observation,time.time()))
        db.commit()
        since = db.execute("SELECT since FROM audit_wait WHERE ref=?", (observation,)).fetchone()[0]
        if time.time() - since >= 120:
            audit_status(db,project,close_after,turns + [("assistant","")])
        return
    # A reply to an audit-only question must never enqueue IDE work.
    latest_user = next((body for role, body in reversed(turns) if role == "user"), "")
    audit_only = latest_user.startswith("Permintaan baca ulang audit ") and "EOF_V3_" in latest_user
    blocks = [] if audit_only else extract_dispatch_blocks(turns[-1][1])
    if len(blocks)!=1:
        if not blocks and not any(r.get("AXDescription","").lower().startswith("stop") for r in rows):
            status = audit_status(db,project,close_after,turns)
            if status and close_after:
                subprocess.run([ROOT/"v3_access","chat-rename",title,"DONE" if status == "PASS" else "HOLD"],check=True,timeout=30)
                print(title,close_after,"ditutup:",status,flush=True)
                return True
        return
    _, data = blocks[0]
    task = data["task_id"]
    if close_after and task != close_after:
        return
    if data["project_name"]!=project or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}",task):
        return
    sources = [body for role,body in turns if role=="user" and not re.search(r"EOF_V3_[a-f0-9]{64}",body) and
               all(line in body.splitlines() for line in ("user_id=JMA","project_id="+project,"task_id="+task))]
    if not sources:
        return
    source = digest(sources[-1])
    key = digest(title+source+json.dumps(data,sort_keys=True,ensure_ascii=False))
    if db.execute("SELECT 1 FROM jobs WHERE key=?", (key,)).fetchone():
        return
    completed_steps = db.execute(
        "SELECT count(*) FROM jobs WHERE project=? AND source=? AND task=?",
        (project, source, task),
    ).fetchone()[0]
    if task == "DUAL_2120" and completed_steps >= PILOT_TASK_LIMIT:
        raise RuntimeError("Batas empat instruksi uji DUAL_2120 tercapai; pengiriman dihentikan")
    # Wait for the assistant to finish streaming before taking its final instruction.
    if any(r.get("AXDescription","").lower().startswith("stop") for r in rows if r["r"]=="AXButton"):
        return
    try:
        ide = access("ide",project)
    except RuntimeError:
        open_project_in_antigravity(project,preserve_existing=True)
        ide = access("ide",project)
    if not ide_idle(ide):
        return
    trigger = f"Bridge V3 {title} task {task} ref {key}"
    payload = (trigger+"\n"+data["prompt_instructions"]+"\n\nTransport balasan untuk giliran ini: tulis hasil aktual ke "
               +".agents/bridge_io/V3_"+key+".md dengan baris akhir EOF_V3_"+key
               +". Jika menunggu review, kembalikan rencana aktual melalui laporan yang sama. Berhenti setelah membalas.")
    db.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?,NULL)", (key,project,source,task,"submitted",trigger))
    db.commit()
    try:
        access("ide-send",project,payload)
    except RuntimeError as exc:
        if str(exc) != "Send not confirmed":
            db.execute("DELETE FROM jobs WHERE key=?", (key,))
            db.commit()
        raise
    print(title,task,"instruksi dikirim",flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("projects",nargs="+")
    parser.add_argument("--close-after", metavar="TASK_ID",
                        help="Tandai judul DONE atau HOLD setelah audit terakhir tugas ini, lalu akhiri pemantauan.")
    args = parser.parse_args()
    if not all(re.fullmatch(r"[A-Z0-9_]{1,64}",p) for p in args.projects):
        parser.error("ID proyek tidak valid")
    with open(ROOT/".v3-worker.lock","a") as lock, sqlite3.connect(STATE) as db:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        db.execute("CREATE TABLE IF NOT EXISTS jobs(key TEXT PRIMARY KEY,project TEXT,source TEXT,task TEXT,phase TEXT,trigger TEXT,reply TEXT)")
        db.execute("CREATE TABLE IF NOT EXISTS audit_retries(ref TEXT,attempt INTEGER,payload TEXT,PRIMARY KEY(ref,attempt))")
        db.execute("CREATE TABLE IF NOT EXISTS audit_alerts(ref TEXT PRIMARY KEY)")
        db.execute("CREATE TABLE IF NOT EXISTS audit_wait(ref TEXT PRIMARY KEY,since REAL)")
        errors = {}
        remaining = list(dict.fromkeys(args.projects))
        while remaining:
            for project in remaining.copy():
                try:
                    if process(db,project,args.close_after):
                        remaining.remove(project)
                    errors.pop(project,None)
                except (RuntimeError,OSError,subprocess.SubprocessError,ValueError) as exc:
                    if errors.get(project)!=str(exc):
                        print(project,exc,flush=True)
                        errors[project]=str(exc)
            if remaining:
                time.sleep(3)


if __name__ == "__main__":
    main()
