import subprocess
import shutil
import tempfile
import hashlib
import re
import sys
import time
import json
import pyautogui
import pyperclip
from pathlib import Path

REPO_DIR = Path(__file__).parent.resolve()
WORKSPACE_ROOT = REPO_DIR.parent.resolve()
BASE_AGENTS_DIR = REPO_DIR / "base_agents"
CONFIG_FILE = REPO_DIR / f"ui_config_{sys.platform}.json"
ACTIVE_PROJECT_FILE = REPO_DIR / ".active_project.txt"
PROCESSED_TASKS_FILE = REPO_DIR / ".processed_dispatches.json"

DISPATCH_START = "@@ANTIGRAVITY_DISPATCH@@"
DISPATCH_END = "@@END_DISPATCH@@"
PAGE_CHAR_LIMIT = 60000

# === KONFIGURASI TIMER AMAN (SAFETY-FIRST TIMING) ===
POLL_CHATGPT_INTERVAL = 3.0      # Interval cek layar ChatGPT (detik)
STREAM_COOLDOWN_SEC = 2.5        # Jeda tenang setelah @@END_DISPATCH@@ terdeteksi
OPEN_PROJECT_WAIT_SEC = 5.0      # Jeda tunggu saat Antigravity membuka folder project baru
APP_ACTIVATE_WAIT_SEC = 1.5      # Jeda setelah aplikasi dibawa ke depan layar (focus)
UI_CLICK_WAIT_SEC = 1.2          # Jeda antar klik dropdown model di Antigravity
PASTE_SETTLE_WAIT_SEC = 1.5      # Jeda wajib setelah Cmd+V sebelum tekan Enter
POST_ENTER_WAIT_SEC = 1.0        # Jeda wajib setelah Enter sebelum mengosongkan clipboard
POLL_DISK_INTERVAL = 3.0         # Interval cek file ANTIGRAVITY_RESPONSE.md di disk
DISK_FLUSH_WAIT_SEC = 1.5        # Jeda tenang setelah EOF_TASK muncul agar file selesai ditulis utuh
MULTIPAGE_COOLDOWN_SEC = 8.0     # Jeda pengiriman antar-halaman jika laporan > 60.000 karakter

def load_ui_config() -> dict:
    if not CONFIG_FILE.exists():
        return {}
    return json.loads(CONFIG_FILE.read_text(encoding="utf-8"))

def save_ui_config(cfg: dict):
    CONFIG_FILE.write_text(json.dumps(cfg, indent=2), encoding="utf-8")

def load_processed_hashes() -> set:
    if not PROCESSED_TASKS_FILE.exists():
        return set()
    try:
        return set(json.loads(PROCESSED_TASKS_FILE.read_text(encoding="utf-8")))
    except Exception:
        return set()

def save_processed_hash(h: str, hashes: set):
    hashes.add(h)
    PROCESSED_TASKS_FILE.write_text(json.dumps(list(hashes)[-200:]), encoding="utf-8")

def calibrate_chatgpt_only():
    cfg = load_ui_config()
    print("\n=== KALIBRASI KOLOM CHAT APLIKASI CHATGPT (4 DETIK) ===")
    print("Pastikan jendela aplikasi ChatGPT Desktop (tab Chat) terlihat di layar.")
    input("Tekan ENTER di terminal ini, lalu arahkan kursor ke KOLOM KETIK PESAN di aplikasi ChatGPT...")
    time.sleep(4)
    pt = pyautogui.position()
    cfg["chatgpt_input"] = [pt.x, pt.y]
    save_ui_config(cfg)
    print(f"   Terekam: {pt}")
    print(f"\n[SUKSES] Koordinat fallback ChatGPT disimpan ke {CONFIG_FILE.name}!")

def bootstrap_agents_folder(project_dir: Path):
    target_agents = project_dir / ".agents"
    target_agents.mkdir(parents=True, exist_ok=True)
    (target_agents / "bridge_io").mkdir(parents=True, exist_ok=True)

    if BASE_AGENTS_DIR.exists():
        for item in BASE_AGENTS_DIR.iterdir():
            if item.name == ".DS_Store":
                continue
            dest = target_agents / item.name
            if item.is_dir():
                shutil.copytree(item, dest, dirs_exist_ok=True)
            elif not dest.exists():
                shutil.copy2(item, dest)

    for doc_name in ["CONTEXT.md", "TASKS.md", "DECISIONS.md"]:
        doc_path = target_agents / doc_name
        if not doc_path.exists():
            doc_path.write_text(f"# {doc_name.replace('.md', '')}\n\n", encoding="utf-8")

def open_project_in_antigravity(project_name: str, *, preserve_existing: bool = False) -> Path:
    if not isinstance(project_name, str) or not re.fullmatch(r"[\w][\w .-]*", project_name):
        raise ValueError("project_name harus berupa satu nama folder proyek.")
    target = (WORKSPACE_ROOT / project_name).resolve()
    if target.parent != WORKSPACE_ROOT:
        raise ValueError("Folder proyek harus berada langsung di Desktop.")
    target.mkdir(parents=True, exist_ok=True)
    if not preserve_existing or not (target / ".agents").exists():
        bootstrap_agents_folder(target)
    res = subprocess.run(["open", "-a", "Antigravity IDE", str(target)], capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"Gagal membuka {target}: {res.stderr.strip()}")
    ACTIVE_PROJECT_FILE.write_text(project_name, encoding="utf-8")
    time.sleep(OPEN_PROJECT_WAIT_SEC)
    return target

def focus_antigravity_project_window(project_name: str) -> tuple[bool, list[int], list[int]]:
    script = """
    function run(argv) {
        const project = argv[0];
        const se = Application('System Events');
        const apps = se.applicationProcesses.whose({bundleIdentifier: 'com.google.antigravity-ide'})();
        if (!apps.length) return 'Proses Antigravity IDE belum terlihat.';
        const app = apps[0];
        app.frontmost = true;
        delay(0.4);
        const windows = app.windows();
        const titles = windows.map(w => w.name() || '');
        const matches = title => title === project || title.startsWith(project + ' — ')
            || title.endsWith(' — ' + project);
        const index = titles.findIndex(matches);
        if (index < 0) return 'Judul yang terlihat: ' + JSON.stringify(titles);
        if (index !== 0) windows[index].actions.byName('AXRaise').perform();
        delay(0.3);
        const front = app.windows[0];
        if (!app.frontmost() || !matches(front.name()))
            return 'Fokus belum terkonfirmasi. Jendela pertama: ' + front.name();
        return JSON.stringify({position: front.position(), size: front.size()});
    }
    """
    for _ in range(8):
        result = subprocess.run(
            ["osascript", "-l", "JavaScript", "-e", script, "--", project_name],
            capture_output=True, text=True,
        )
        detail = result.stderr.strip() or result.stdout.strip()
        if result.returncode == 0 and detail.startswith("{"):
            bounds = json.loads(detail)
            return True, bounds["position"], bounds["size"]
        if result.returncode != 0:
            break
        time.sleep(1.0)

    print(f"[GAGAL FOKUS] {project_name}: {detail}")
    return False, [0, 0], [0, 0]

def verify_project(project_name):
    check = subprocess.run([str(REPO_DIR / "ax_reader"), "--check-project", project_name, ""],
                           capture_output=True, text=True)
    if check.returncode:
        print("[INPUT]", check.stdout.strip() or check.stderr.strip())
    return check.returncode == 0


def paste_using_visible_composer(project_name, pos, size, trigger_text):
    width, height = size[0] // 2, min(240, size[1])
    left, top = pos[0] + size[0] - width, pos[1] + size[1] - height
    with tempfile.TemporaryDirectory() as directory:
        image = str(Path(directory) / "panel.png")
        capture = subprocess.run(["/usr/sbin/screencapture", "-x",
                                  f"-R{left},{top},{width},{height}", image],
                                 capture_output=True, text=True)
        if capture.returncode or not Path(image).is_file():
            print("[INPUT] Gagal membaca layar. Periksa izin perekaman layar Terminal.",
                  capture.stderr.strip())
            return False
        locate = subprocess.run([str(REPO_DIR / "ax_reader"), "--locate-placeholder", image],
                                capture_output=True, text=True)
    if locate.returncode:
        print("[INPUT]", locate.stdout.strip() or locate.stderr.strip())
        return False
    x, y = json.loads(locate.stdout)
    if not verify_project(project_name):
        return False
    pyautogui.click(left + x * width, top + y * height)
    time.sleep(0.3)
    pyperclip.copy(trigger_text)
    pyautogui.hotkey("command", "v")
    time.sleep(PASTE_SETTLE_WAIT_SEC)
    if not verify_project(project_name):
        return False
    pyperclip.copy("")
    pyautogui.hotkey("command", "a")
    pyautogui.hotkey("command", "c")
    for _ in range(10):
        time.sleep(0.1)
        if pyperclip.paste() == trigger_text:
            pyautogui.press("right")
            return verify_project(project_name)
    print("[INPUT] Teks yang disalin kembali tidak cocok. Enter dibatalkan.")
    return False


def focus_and_trigger_antigravity(project_name: str, model_tier: str, trigger_text: str) -> bool:
    ok, pos, sz = focus_antigravity_project_window(project_name)
    if not ok:
        return False

    # The editor is above the model selector and the send-button row.
    pyautogui.click(pos[0] + sz[0] - 200, pos[1] + sz[1] - 105)
    time.sleep(0.4)
    for expected in ("", trigger_text):
        result = subprocess.run([str(REPO_DIR / "ax_reader"), "--check-composer",
                                 project_name, expected], capture_output=True, text=True)
        if result.returncode or result.stdout.strip() != "OK":
            if not expected and verify_project(project_name):
                print("[INPUT] Mencari kolom Ask anything melalui OCR.")
                if paste_using_visible_composer(project_name, pos, sz, trigger_text):
                    break
                return False
            print("[INPUT] " + (result.stderr.strip() or result.stdout.strip()))
            return False
        if not expected:
            pyperclip.copy(trigger_text)
            pyautogui.hotkey("command", "v")
            time.sleep(PASTE_SETTLE_WAIT_SEC)
    pyautogui.press("enter")
    print("[INPUT] Teks terverifikasi dan Enter ditekan.")
    time.sleep(POST_ENTER_WAIT_SEC)
    pyperclip.copy("")
    return True

def send_task_trigger(project_name, model_tier, eof_token, approved_scope=None):
    trigger_cmd = (
        f"Baca dan kerjakan seluruh instruksi di `.agents/bridge_io/CURRENT_PROMPT.md` sekarang. "
        f"Tulis seluruh hasilnya ke `.agents/bridge_io/ANTIGRAVITY_RESPONSE.md` dan pastikan baris paling akhir ditutup persis dengan `{eof_token}`."
    )
    if approved_scope:
        task_id = eof_token.removeprefix("EOF_TASK_")
        trigger_cmd += (
            f" Persetujuan pengguna dari chat asal untuk {project_name}, task {task_id}: "
            f"{approved_scope}. Jalankan rencana dalam lingkup ini sekarang. "
            "Jika perlu perubahan lingkup, tulis HOLD dan alasannya dalam laporan dengan token akhir yang sama."
        )
    return focus_and_trigger_antigravity(project_name, model_tier, trigger_cmd)


def focus_chatgpt_input_dynamically(win_index: int = 0):
    """Mencari koordinat kolom input ChatGPT secara dinamis berdasarkan posisi window saat itu."""
    script = """
    function run(argv) {
        const se = Application('System Events');
        const proc = se.applicationProcesses.whose({bundleIdentifier:'com.openai.codex'})()[0];
        proc.frontmost = true;
        delay(0.5);
        const wins = proc.windows();
        const target = wins[Number(argv[0])];
        const title = target.name();
        if (Number(argv[0]) !== 0) target.actions.byName('AXRaise').perform();
        delay(0.3);
        const front = proc.windows[0];
        if (!proc.frontmost() || front.name() !== title) throw Error('Fokus jendela berubah');
        const pos = front.position(), size = front.size();
        return JSON.stringify({x:Math.round(pos[0]+size[0]/2),y:pos[1]+size[1]-55});
    }
    """
    result = subprocess.run(["osascript", "-l", "JavaScript", "-e", script, "--", str(win_index)],
                            capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError("Fokus ChatGPT gagal: " + result.stderr.strip())
    coords = json.loads(result.stdout)
    pyautogui.click(coords["x"], coords["y"])
    time.sleep(0.8)

def sanitize_report_text(text: str) -> str:
    """Mencegah laporan Antigravity memicu ulang dirinya sendiri jika mengandung kata kunci tag."""
    return text.replace(DISPATCH_START, "[DISPATCH_TAG_SANITIZED]").replace(DISPATCH_END, "[END_TAG_SANITIZED]")

def send_report_to_chatgpt(full_package: str, task_id: str, win_index: int = 0):
    safe_package = sanitize_report_text(full_package)
    pages = [
        safe_package[i : i + PAGE_CHAR_LIMIT]
        for i in range(0, max(1, len(safe_package)), PAGE_CHAR_LIMIT)
    ]
    total_pages = len(pages)

    for idx, page_content in enumerate(pages):
        page_num = idx + 1
        if total_pages > 1:
            header = f"[AUTO-REPORT TASK {task_id} - HALAMAN {page_num}/{total_pages}]\n"
            footer = (
                "\n\n[TUNGGU HALAMAN BERIKUTNYA SEBELUM AUDIT]"
                if page_num < total_pages
                else "\n\n[SELURUH HALAMAN SELESAI - LAKUKAN AUDIT KETAT SEKARANG]"
            )
            payload = header + page_content + footer
        else:
            payload = (
                f"{page_content}\n\n"
                f"---\n"
                f"**INSTRUKSI AUDITOR:** Seluruh laporan eksekusi `{task_id}` telah diterima 100%. "
                f"Lakukan audit mendalam sekarang. Jika sesuai Master Plan, langsung keluarkan blok dispatch tahap berikutnya secara otomatis. "
                f"Jika ditemukan anomali/perubahan rencana, tampilkan `⚠️ [HOLD - MENUNGGU KEPUTUSAN ANDA]`."
            )

        focus_chatgpt_input_dynamically(win_index)
        pyperclip.copy(payload)
        time.sleep(0.5)
        pyautogui.hotkey("command", "v")
        time.sleep(PASTE_SETTLE_WAIT_SEC)
        pyperclip.copy("")
        pyautogui.hotkey("command", "a")
        pyautogui.hotkey("command", "c")
        for _ in range(10):
            time.sleep(0.1)
            if pyperclip.paste() == payload:
                break
        else:
            raise RuntimeError(f"Isi kolom ChatGPT belum cocok untuk {task_id}, halaman {page_num}. Enter dibatalkan.")
        pyautogui.press("right")
        pyautogui.press("enter")
        time.sleep(POST_ENTER_WAIT_SEC)
        pyperclip.copy("")

        if page_num < total_pages:
            time.sleep(MULTIPAGE_COOLDOWN_SEC)

def scan_recent_files(project_dir: Path, since_epoch: float) -> list[str]:
    modified = []
    for p in project_dir.rglob("*"):
        if p.is_file() and ".git" not in p.parts and "__pycache__" not in p.parts:
            mtime = p.stat().st_mtime
            if mtime >= since_epoch:
                rel_path = p.relative_to(project_dir)
                size_kb = round(p.stat().st_size / 1024, 2)
                stamp = time.strftime("%H:%M:%S", time.localtime(mtime))
                modified.append(f"{rel_path} (Diperbarui: {stamp}, Ukuran: {size_kb} KB)")
    return modified

def extract_listed_reports(project_dir: Path, response_text: str, extra_paths: list[str]) -> str:
    collected_paths = list(extra_paths)
    for line in response_text.splitlines():
        if line.strip().startswith("REPORT_FILE:"):
            raw_path = line.replace("REPORT_FILE:", "").strip()
            if raw_path and raw_path not in collected_paths:
                collected_paths.append(raw_path)

    bundled_text = ""
    for rel in collected_paths:
        full_p = (project_dir / rel).resolve()
        if full_p.exists() and full_p.is_file():
            content = full_p.read_text(encoding="utf-8", errors="replace")
            bundled_text += f"\n\n========================================\n"
            bundled_text += f"ISI FILE REPORT: {rel}\n"
            bundled_text += f"========================================\n{content}\n"
    return bundled_text

def is_response_fresh_and_complete(resp_file: Path, eof_token: str, dispatch_epoch: float) -> bool:
    """
    4 Lapis Validasi:
    1. File harus ada di disk.
    2. Waktu modifikasi file (st_mtime) harus lebih baru dari waktu pengiriman tugas.
    3. Isi file tidak boleh hanya status RUNNING_TASK awal.
    4. Baris terakhir yang tidak kosong wajib sama persis dengan eof_token.
    """
    if not resp_file.exists():
        return False
    stat = resp_file.stat()
    if stat.st_mtime < dispatch_epoch:
        return False
    txt = resp_file.read_text(encoding="utf-8", errors="replace").strip()
    if not txt or txt.startswith("RUNNING_TASK_"):
        return False
    lines = [line.strip() for line in txt.splitlines() if line.strip()]
    if not lines:
        return False
    return lines[-1] == eof_token

def execute_autonomous_cycle(data: dict, source_win_index: int = 0):
    project_name = data["project_name"]
    task_id = data["task_id"]
    stage_label = data.get("stage_label", "Execution")
    model_tier = data.get("model_tier", "reasoning")
    prompt_instructions = data["prompt_instructions"]
    expected_paths = data.get("expected_report_paths", [])

    print(f"\n[ZERO-CLICK] Menjalankan Task '{task_id}' pada project '{project_name}' (Model: {model_tier.upper()})...")
    project_dir = open_project_in_antigravity(project_name)
    bridge_dir = project_dir / ".agents" / "bridge_io"

    prompt_file = bridge_dir / "CURRENT_PROMPT.md"
    resp_file = bridge_dir / "ANTIGRAVITY_RESPONSE.md"
    eof_token = f"EOF_TASK_{task_id}"

    # Lapis 1: Hapus/timpa isi lama sebelum eksekusi dimulai
    resp_file.write_text(f"RUNNING_TASK_{task_id}\n", encoding="utf-8")
    time.sleep(0.5)
    dispatch_epoch = time.time()

    prompt_content = f"""# TASK ID: {task_id} ({stage_label})
Mode Model yang Dipilih: {model_tier.upper()}

## INSTRUKSI KERJA DARI AUDITOR (CHATGPT)
{prompt_instructions}

## PROTOKOL WAJIB PENUTUP TUGAS (JANGAN DILEWATI)
1. Tulis SELURUH jawaban, analisis lengkap, dan ringkasan eksekusi kamu ke dalam file `.agents/bridge_io/ANTIGRAVITY_RESPONSE.md` (timpa seluruh isi file tersebut).
2. Jika kamu membuat atau memperbarui file report `.md` atau `.json` terpisah, cantumkan path relatifnya di dalam `.agents/bridge_io/ANTIGRAVITY_RESPONSE.md` dengan format:
   `REPORT_FILE: path/ke/file_report.md`
3. Pada baris paling akhir dari file `.agents/bridge_io/ANTIGRAVITY_RESPONSE.md`, kamu WAJIB menulis persis token penanda selesai ini:
{eof_token}
"""
    prompt_file.write_text(prompt_content, encoding="utf-8")

    if not send_task_trigger(project_name, model_tier, eof_token, data.get("approved_scope")):
        print(f"[BATAL] Instruksi '{task_id}' belum dikirim. Periksa jendela proyek, lalu gunakan task_id baru untuk mencoba kembali.")
        return

    wait_and_return_report(project_dir, task_id, dispatch_epoch, expected_paths, source_win_index)


def wait_and_return_report(project_dir, task_id, dispatch_epoch, expected_paths, source_win_index):
    resp_file = project_dir / ".agents/bridge_io/ANTIGRAVITY_RESPONSE.md"
    eof_token = f"EOF_TASK_{task_id}"
    print(f"[ZERO-CLICK] Menunggu Antigravity menyelesaikan '{task_id}' (memantau baris akhir '{eof_token}')...")
    while True:
        if is_response_fresh_and_complete(resp_file, eof_token, dispatch_epoch):
            time.sleep(DISK_FLUSH_WAIT_SEC)
            if is_response_fresh_and_complete(resp_file, eof_token, dispatch_epoch):
                break
        time.sleep(POLL_DISK_INTERVAL)

    print(f"[ZERO-CLICK] Task '{task_id}' terverifikasi selesai! Mengirim laporan ke ChatGPT...")
    main_response = resp_file.read_text(encoding="utf-8", errors="replace")
    recent_files = scan_recent_files(project_dir, dispatch_epoch)
    bundled_reports = extract_listed_reports(project_dir, main_response, expected_paths)

    full_package = (
        f"# LAPORAN EKSEKUSI TASK: {task_id}\n\n"
        f"## 1. BUKTI FISIK FILE YANG BERUBAH DI DISK (TANPA GIT)\n"
        + ("\n".join(f"- {f}" for f in recent_files) if recent_files else "- Tidak ada file yang berubah.")
        + f"\n\n## 2. JAWABAN UTAMA ANTIGRAVITY\n{main_response}"
        + f"\n\n## 3. LAMPIRAN ISI FILE REPORT TERPISAH\n{bundled_reports if bundled_reports else 'Tidak ada file report terpisah.'}"
    )

    send_report_to_chatgpt(full_package, task_id, source_win_index)
    print(f"[ZERO-CLICK] Isi laporan '{task_id}' terverifikasi di kolom ChatGPT dan Enter ditekan. Menunggu balasan audit.")

def scan_all_chatgpt_windows(verbose: bool = False) -> list[dict]:
    reader_bin = REPO_DIR / "ax_reader"
    if not reader_bin.exists():
        return []
    res = subprocess.run([str(reader_bin)], capture_output=True, text=True)
    raw_out = res.stdout.strip()
    if not raw_out:
        return []
    try:
        parsed = json.loads(raw_out)
        if parsed.get("status") != "OK" and verbose:
            print("[DIAGNOSTIK STATUS]:", parsed.get("status"))
        return parsed.get("windows", [])
    except Exception:
        return []

def extract_dispatch_blocks(raw_text: str) -> list[tuple[str, dict]]:
    pattern = re.compile(re.escape(DISPATCH_START) + r"\s*(.*?)\s*" + re.escape(DISPATCH_END), re.DOTALL)
    blocks = []
    for match in pattern.finditer(raw_text):
        candidate = match.group(1).strip()
        # Bersihkan pembungkus markdown ```json ... ``` jika ada
        candidate = re.sub(r"^```(?:json|text)?\s*", "", candidate, flags=re.IGNORECASE)
        candidate = re.sub(r"\s*```$", "", candidate)
        candidate = candidate.strip()
        try:
            payload = json.loads(candidate)
            if (
                isinstance(payload, dict)
                and "project_name" in payload
                and "task_id" in payload
                and "prompt_instructions" in payload
                and payload["project_name"] not in ("NAMA_FOLDER_PROJECT", "NAMA_FOLDER_PROJECT_DI_DESKTOP")
            ):
                blocks.append((candidate, payload))
        except Exception:
            continue
    return blocks

def check_test_windows() -> bool:
    windows = scan_all_chatgpt_windows(verbose=True)
    print("ChatGPT:", [w["title"] for w in windows])
    chat_ok = any(w["text"].strip() for w in windows)
    script = '''
    tell application "System Events"
        set apps to every application process whose bundle identifier is "com.google.antigravity-ide"
        if (count of apps) = 0 then return ""
        set titles to name of every window of (item 1 of apps)
        set AppleScript's text item delimiters to linefeed
        return titles as text
    end tell
    '''
    result = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
    titles = result.stdout.splitlines()
    print("Antigravity IDE:", result.stderr.strip() or titles)
    if chat_ok and result.returncode == 0:
        print("[LULUS] Chat terbaca. Proyek akan dibuka saat dispatch diterima.")
        return True
    print("[BELUM LULUS] Periksa judul jendela dan status akses di atas.")
    return False

def run_test_read_mode():
    print("\n================================================================")
    print("MODE UJI BACA UI CHATGPT DESKTOP (--test-read)")
    print("Memindai proses aplikasi 'ChatGPT' di macOS...")
    print("================================================================\n")
    windows = scan_all_chatgpt_windows(verbose=True)
    if not windows:
        print("[HASIL]: Tidak ditemukan jendela aplikasi 'ChatGPT' yang terbuka.")
        print("Pastikan aplikasi ChatGPT Desktop sedang terbuka di layar (bukan ter-minimize) dan Terminal memiliki izin Accessibility.")
        return

    print(f"[SUKSES]: Ditemukan {len(windows)} jendela aktif milik aplikasi ChatGPT Desktop!\n")
    for w in windows:
        idx = w["win_index"]
        title = w["title"]
        pos = w["position"]
        sz = w["size"]
        raw_text = w["text"]
        lines = [line.strip() for line in raw_text.splitlines() if line.strip()]
        blocks = extract_dispatch_blocks(raw_text)

        print(f"--- JENDELA #{idx} ---")
        print(f"Judul Jendela  : {title}")
        print(f"Posisi & Ukuran: Posisi ({pos[0]}, {pos[1]}), Ukuran ({sz[0]} x {sz[1]})")
        print(f"Total Baris UI : {len(lines)} elemen teks terbaca")
        print(f"Blok Dispatch  : {len(blocks)} blok terdeteksi")
        print("Cuplikan 8 Elemen Teks Terakhir di Ruang Chat Ini:")
        for sample in lines[-8:]:
            short_sample = (sample[:110] + "...") if len(sample) > 110 else sample
            print(f"  > {short_sample}")
        print()

def watch_autonomous_loop(resume=None):
    processed_hashes = load_processed_hashes()
    windows = scan_all_chatgpt_windows()
    for w in windows:
        for raw_json, _ in extract_dispatch_blocks(w["text"]):
            h = hashlib.sha256(raw_json.encode("utf-8")).hexdigest()
            save_processed_hash(h, processed_hashes)

    print("\n================================================================")
    print("VERSI 2 AKTIF: ZERO-CLICK AUTONOMOUS WATCHER (MODE TIMER AMAN)")
    print(f"- Interval pantau ChatGPT : setiap {POLL_CHATGPT_INTERVAL} detik")
    print(f"- Jeda tenang streaming   : {STREAM_COOLDOWN_SEC} detik setelah {DISPATCH_END}")
    print(f"- Validasi respons 4 lapis: Aktif")
    print("================================================================\n")

    if resume:
        project_name, task_id, title = resume
        if not re.fullmatch(r"[\w][\w .-]*", project_name):
            sys.exit("Nama proyek tidak valid.")
        sources = [w for w in windows if w["title"] == title]
        if len(sources) != 1:
            sys.exit(f"Buka satu jendela chat berjudul {title!r}. Terbaca: {[w['title'] for w in windows]}")
        project = WORKSPACE_ROOT / project_name
        prompt = project / ".agents/bridge_io/CURRENT_PROMPT.md"
        if prompt.read_text().rstrip().splitlines()[-1:] != [f"EOF_TASK_{task_id}"]:
            sys.exit("ID tugas berbeda dari CURRENT_PROMPT.md.")
        wait_and_return_report(project, task_id, prompt.stat().st_mtime, [], sources[0]["win_index"])

    while True:
        try:
            for w in scan_all_chatgpt_windows():
                win_idx = w["win_index"]
                blocks = extract_dispatch_blocks(w["text"])
                for raw_json, payload in blocks:
                    h = hashlib.sha256(raw_json.encode("utf-8")).hexdigest()
                    if h not in processed_hashes:
                        print(f"\n[DETEKSI] Blok baru '{payload.get('task_id')}' terdeteksi! Menunggu {STREAM_COOLDOWN_SEC} detik untuk memastikan streaming selesai...")
                        time.sleep(STREAM_COOLDOWN_SEC)
                        save_processed_hash(h, processed_hashes)
                        execute_autonomous_cycle(payload, source_win_index=win_idx)
        except Exception as e:
            print(f"[ERROR ZERO-CLICK]: {e}")
        time.sleep(POLL_CHATGPT_INTERVAL)

if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] == "--resume-wait":
        watch_autonomous_loop(sys.argv[2:])
    elif sys.argv[1:] == ["--check-windows"]:
        sys.exit(0 if check_test_windows() else 1)
    elif ((len(sys.argv) == 4 and sys.argv[1] == "--retry-input") or
          (len(sys.argv) == 5 and sys.argv[1] == "--relay-approval")):
        project_name, task_id = sys.argv[2:4]
        if not re.fullmatch(r"[\w][\w .-]*", project_name):
            sys.exit("Nama proyek tidak valid.")
        io_dir = WORKSPACE_ROOT / project_name / ".agents/bridge_io"
        prompt = (io_dir / "CURRENT_PROMPT.md").read_text()
        response = (io_dir / "ANTIGRAVITY_RESPONSE.md").read_text().strip()
        token = f"EOF_TASK_{task_id}"
        if response != f"RUNNING_TASK_{task_id}" or prompt.rstrip().splitlines()[-1:] != [token]:
            sys.exit("Tugas ini sudah berubah atau selesai.")
        scope = sys.argv[4] if sys.argv[1] == "--relay-approval" else None
        sys.exit(0 if send_task_trigger(project_name, "", token, scope) else 1)
    elif len(sys.argv) == 3 and sys.argv[1] == "--test-focus":
        ok, _, _ = focus_antigravity_project_window(sys.argv[2])
        if ok:
            print(f"[LULUS] Fokus proyek terkonfirmasi: {sys.argv[2]}")
        sys.exit(0 if ok else 1)
    elif sys.argv[1:] == ["--test-new-project"]:
        project = open_project_in_antigravity(f"BRIDGE_TEST_{time.time_ns()}")
        ok, _, _ = focus_antigravity_project_window(project.name)
        print(f"Folder uji: {project}")
        if not ok:
            sys.exit(1)
        print("[LULUS] Folder proyek baru dibuat dan jendela proyek ditemukan.")
    elif "--calibrate-chatgpt" in sys.argv:
        calibrate_chatgpt_only()
    elif "--test-read" in sys.argv:
        run_test_read_mode()
    elif len(sys.argv) == 1:
        watch_autonomous_loop()
    else:
        sys.exit("Opsi tersedia: --check-windows, --test-focus NAMA_PROYEK, --test-new-project, --test-read, --calibrate-chatgpt")
