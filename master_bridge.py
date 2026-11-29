from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel
import asyncio
import subprocess
import shutil
import secrets
import sys
import time
import json
import pyautogui
import pyperclip
from pathlib import Path

app = FastAPI(title="Autonomous ChatGPT-Antigravity Bridge (MCP + REST - Versi 1)")

REPO_DIR = Path(__file__).parent.resolve()
WORKSPACE_ROOT = REPO_DIR.parent.resolve()
BASE_AGENTS_DIR = REPO_DIR / "base_agents"
CONFIG_FILE = REPO_DIR / f"ui_config_{sys.platform}.json"
ACTIVE_PROJECT_FILE = REPO_DIR / ".active_project.txt"
SECRET_FILE = REPO_DIR / ".bridge_secret.txt"

PAGINATION_CACHE = {}
PAGE_CHAR_LIMIT = 60000
SSE_QUEUES: list[asyncio.Queue] = []

def get_or_create_secret() -> str:
    if SECRET_FILE.exists():
        token = SECRET_FILE.read_text(encoding="utf-8").strip()
        if token:
            return token
    token = secrets.token_urlsafe(32)
    SECRET_FILE.write_text(token, encoding="utf-8")
    return token

BRIDGE_TOKEN = get_or_create_secret()

def is_authorized(request: Request) -> bool:
    auth_header = request.headers.get("Authorization", "")
    return auth_header == f"Bearer {BRIDGE_TOKEN}"

@app.middleware("http")
async def enforce_bearer_auth(request: Request, call_next):
    if request.url.path == "/mcp":
        return await call_next(request)
    if not is_authorized(request):
        return JSONResponse(
            status_code=401,
            headers={"WWW-Authenticate": "Bearer"},
            content={"detail": "Unauthorized: Invalid or missing Bearer token."}
        )
    return await call_next(request)

class OpenProjectInput(BaseModel):
    project_name: str
    create_if_missing: bool = True

class TaskDispatchInput(BaseModel):
    project_name: str
    task_id: str
    stage_label: str
    model_tier: str = "reasoning"
    prompt_instructions: str
    expected_report_paths: list[str] = []

def load_ui_config() -> dict:
    if not CONFIG_FILE.exists():
        return {}
    return json.loads(CONFIG_FILE.read_text(encoding="utf-8"))

def calibrate_ui():
    cfg = load_ui_config()
    print("=== KALIBRASI UI ANTIGRAVITY (15 DETIK) ===")
    print("Pastikan jendela Antigravity sudah terbuka di layar Anda.")
    
    input("1. Tekan ENTER di terminal ini, lalu arahkan kursor mouse ke TOMBOL DROPDOWN MODEL di Antigravity...")
    time.sleep(4)
    model_btn = pyautogui.position()
    cfg["model_dropdown"] = [model_btn.x, model_btn.y]
    print(f"   Terekam: {model_btn}")

    input("2. Klik dropdown model di Antigravity agar daftarnya terbuka. Tekan ENTER di sini, lalu arahkan kursor ke MODEL REASONING/THINKING andalan Anda...")
    time.sleep(4)
    reasoning_pos = pyautogui.position()
    cfg["model_reasoning"] = [reasoning_pos.x, reasoning_pos.y]
    print(f"   Terekam: {reasoning_pos}")

    input("3. Pastikan dropdown model masih terbuka. Tekan ENTER di sini, lalu arahkan kursor ke MODEL FAST/CEPAT andalan Anda...")
    time.sleep(4)
    fast_pos = pyautogui.position()
    cfg["model_fast"] = [fast_pos.x, fast_pos.y]
    print(f"   Terekam: {fast_pos}")

    input("4. Terakhir, tekan ENTER di sini, lalu arahkan kursor ke KOLOM KETIK CHAT di Antigravity...")
    time.sleep(4)
    chat_box = pyautogui.position()
    cfg["chat_input"] = [chat_box.x, chat_box.y]
    print(f"   Terekam: {chat_box}")

    CONFIG_FILE.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    print(f"\n[SUKSES] Kalibrasi tersimpan di {CONFIG_FILE.name}!")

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

def focus_and_trigger_antigravity(model_tier: str, trigger_text: str):
    if sys.platform == "darwin":
        subprocess.run(["osascript", "-e", 'tell application "Antigravity" to activate'])
        subprocess.run(["afplay", "/System/Library/Sounds/Glass.aiff"])
    elif sys.platform == "win32":
        import winsound
        winsound.MessageBeep()

    time.sleep(1.0)
    cfg = load_ui_config()
    pyperclip.copy(trigger_text)

    if "model_dropdown" in cfg:
        pyautogui.click(cfg["model_dropdown"][0], cfg["model_dropdown"][1])
        time.sleep(0.6)
        target_key = "model_reasoning" if model_tier.lower() == "reasoning" else "model_fast"
        pyautogui.click(cfg[target_key][0], cfg[target_key][1])
        time.sleep(0.6)
        pyautogui.click(cfg["chat_input"][0], cfg["chat_input"][1])
        time.sleep(0.4)

    paste_key = "command" if sys.platform == "darwin" else "ctrl"
    pyautogui.hotkey(paste_key, "v")
    time.sleep(0.4)
    pyautogui.press("enter")
    time.sleep(0.2)
    pyperclip.copy("")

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

def build_paginated_bundle(project_dir: Path, task_id: str, since_epoch: float, expected_paths: list[str]):
    resp_file = project_dir / ".agents" / "bridge_io" / "ANTIGRAVITY_RESPONSE.md"
    main_response = resp_file.read_text(encoding="utf-8", errors="replace")
    recent_files = scan_recent_files(project_dir, since_epoch)
    bundled_reports = extract_listed_reports(project_dir, main_response, expected_paths)

    full_package = (
        f"# LAPORAN EKSEKUSI TASK: {task_id}\n\n"
        f"## 1. BUKTI FISIK FILE YANG BERUBAH DI DISK (TANPA GIT)\n"
        + ("\n".join(f"- {f}" for f in recent_files) if recent_files else "- Tidak ada file yang berubah.")
        + f"\n\n## 2. JAWABAN UTAMA ANTIGRAVITY\n{main_response}"
        + f"\n\n## 3. LAMPIRAN ISI FILE REPORT TERPISAH\n{bundled_reports if bundled_reports else 'Tidak ada file report terpisah.'}"
    )

    pages = [
        full_package[i : i + PAGE_CHAR_LIMIT]
        for i in range(0, max(1, len(full_package)), PAGE_CHAR_LIMIT)
    ]
    PAGINATION_CACHE[task_id] = {
        "total_pages": len(pages),
        "pages": pages,
        "since_epoch": since_epoch,
        "expected_paths": expected_paths
    }
    return format_page_response(task_id, 1)

def format_page_response(task_id: str, page_num: int):
    cache = PAGINATION_CACHE.get(task_id)
    if not cache:
        return {"status": "ERROR", "message": "Data task tidak ditemukan di cache."}
    total = cache["total_pages"]
    idx = max(0, min(page_num - 1, total - 1))
    has_next = (idx + 1) < total

    return {
        "status": "COMPLETED" if not has_next else "PARTIAL_PAGE",
        "task_id": task_id,
        "current_page": idx + 1,
        "total_pages": total,
        "has_more_pages": has_next,
        "content": cache["pages"][idx],
        "next_action_for_chatgpt": (
            f"PENTING: Masih ada halaman berikutnya! Segera panggil getReportPage dengan task_id='{task_id}' dan page={idx + 2} sekarang juga sebelum melakukan audit."
            if has_next else
            "Seluruh halaman telah diterima 100%. Lakukan audit mendalam sekarang. Jika sesuai Master Plan, langsung kirim tahap berikutnya via dispatchTask. Jika hasil mengharuskan perubahan Master Plan, BERHENTI dan tampilkan status [HOLD] ke user."
        )
    }

def wait_for_eof(resp_file: Path, eof_token: str, timeout_sec: int = 35) -> bool:
    start = time.time()
    while (time.time() - start) < timeout_sec:
        if resp_file.exists():
            txt = resp_file.read_text(encoding="utf-8", errors="replace")
            if eof_token in txt:
                return True
        time.sleep(2)
    return False

@app.get("/projects")
def list_projects():
    folders = [
        p.name for p in WORKSPACE_ROOT.iterdir()
        if p.is_dir() and not p.name.startswith(".") and p.name != REPO_DIR.name
    ]
    active = ACTIVE_PROJECT_FILE.read_text(encoding="utf-8").strip() if ACTIVE_PROJECT_FILE.exists() else "None"
    return {"workspace_root": str(WORKSPACE_ROOT), "active_project": active, "projects": folders}

@app.post("/open-project")
def open_project(data: OpenProjectInput):
    target = (WORKSPACE_ROOT / data.project_name).resolve()
    if not target.exists():
        if data.create_if_missing:
            target.mkdir(parents=True, exist_ok=True)
        else:
            return {"status": "ERROR", "message": "Folder project tidak ditemukan."}

    bootstrap_agents_folder(target)
    ACTIVE_PROJECT_FILE.write_text(data.project_name, encoding="utf-8")

    if sys.platform == "darwin":
        subprocess.run(["open", "-a", "Antigravity", str(target)])
    elif sys.platform == "win32":
        subprocess.Popen(["antigravity", str(target)], shell=True)
    time.sleep(3)
    return {"status": "OPENED", "project_name": data.project_name, "agents_initialized": True}

@app.post("/dispatch-task")
def dispatch_task(data: TaskDispatchInput):
    project_dir = (WORKSPACE_ROOT / data.project_name).resolve()
    bootstrap_agents_folder(project_dir)
    bridge_dir = project_dir / ".agents" / "bridge_io"

    prompt_file = bridge_dir / "CURRENT_PROMPT.md"
    resp_file = bridge_dir / "ANTIGRAVITY_RESPONSE.md"
    eof_token = f"EOF_TASK_{data.task_id}"
    dispatch_epoch = time.time()

    resp_file.write_text(f"RUNNING_TASK_{data.task_id}\n", encoding="utf-8")

    prompt_content = f"""# TASK ID: {data.task_id} ({data.stage_label})
Mode Model yang Dipilih: {data.model_tier.upper()}

## INSTRUKSI KERJA DARI AUDITOR (CHATGPT)
{data.prompt_instructions}

## PROTOKOL WAJIB PENUTUP TUGAS (JANGAN DILEWATI)
1. Tulis SELURUH jawaban, analisis lengkap, dan ringkasan eksekusi kamu ke dalam file `.agents/bridge_io/ANTIGRAVITY_RESPONSE.md`.
2. Jika kamu membuat atau memperbarui file report `.md` atau `.json` terpisah, cantumkan path relatifnya di dalam `.agents/bridge_io/ANTIGRAVITY_RESPONSE.md` dengan format:
   `REPORT_FILE: path/ke/file_report.md`
3. Pada baris paling akhir dari file `.agents/bridge_io/ANTIGRAVITY_RESPONSE.md`, kamu WAJIB menulis persis token penanda selesai ini:
{eof_token}
"""
    prompt_file.write_text(prompt_content, encoding="utf-8")

    PAGINATION_CACHE[data.task_id] = {
        "since_epoch": dispatch_epoch,
        "expected_paths": data.expected_report_paths
    }

    trigger_cmd = (
        f"Baca dan kerjakan seluruh instruksi di `.agents/bridge_io/CURRENT_PROMPT.md` sekarang. "
        f"Pastikan seluruh hasil ditulis ke `.agents/bridge_io/ANTIGRAVITY_RESPONSE.md` dan diakhiri dengan `{eof_token}`."
    )
    focus_and_trigger_antigravity(data.model_tier, trigger_cmd)

    if wait_for_eof(resp_file, eof_token, timeout_sec=35):
        return build_paginated_bundle(project_dir, data.task_id, dispatch_epoch, data.expected_report_paths)

    return {
        "status": "RUNNING",
        "task_id": data.task_id,
        "next_action_for_chatgpt": f"Antigravity sedang memproses tugas. Segera panggil pollTask dengan project_name='{data.project_name}' dan task_id='{data.task_id}' sekarang tanpa bertanya ke user."
    }

@app.get("/poll-task")
def poll_task(project_name: str, task_id: str):
    project_dir = (WORKSPACE_ROOT / project_name).resolve()
    resp_file = project_dir / ".agents" / "bridge_io" / "ANTIGRAVITY_RESPONSE.md"
    eof_token = f"EOF_TASK_{task_id}"
    meta = PAGINATION_CACHE.get(task_id, {"since_epoch": time.time() - 300, "expected_paths": []})

    if wait_for_eof(resp_file, eof_token, timeout_sec=35):
        return build_paginated_bundle(project_dir, task_id, meta["since_epoch"], meta["expected_paths"])

    return {
        "status": "RUNNING",
        "task_id": task_id,
        "next_action_for_chatgpt": f"Masih berjalan di Antigravity. Panggil kembali pollTask untuk task_id='{task_id}' sekarang."
    }

@app.get("/get-page")
def get_report_page(task_id: str, page: int):
    return format_page_response(task_id, page)

MCP_TOOLS = [
    {
        "name": "listProjects",
        "description": "Melihat daftar project di PC/Mac lokal pengguna.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}
    },
    {
        "name": "openProject",
        "description": "Membuka folder project tertentu di aplikasi Antigravity.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_name": {"type": "string"},
                "create_if_missing": {"type": "boolean", "default": True}
            },
            "required": ["project_name"]
        }
    },
    {
        "name": "dispatchTask",
        "description": "Mengirim prompt ke Antigravity, memilih model AI secara dinamis, dan menunggu laporan balik.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_name": {"type": "string"},
                "task_id": {"type": "string"},
                "stage_label": {"type": "string"},
                "model_tier": {"type": "string", "enum": ["reasoning", "fast"]},
                "prompt_instructions": {"type": "string"},
                "expected_report_paths": {"type": "array", "items": {"type": "string"}}
            },
            "required": ["project_name", "task_id", "stage_label", "model_tier", "prompt_instructions"]
        }
    },
    {
        "name": "pollTask",
        "description": "Melanjutkan pemantauan otomatis jika Antigravity masih memproses tugas.",
        "inputSchema": {
            "type": "object",
            "properties": {"project_name": {"type": "string"}, "task_id": {"type": "string"}},
            "required": ["project_name", "task_id"]
        }
    },
    {
        "name": "getReportPage",
        "description": "Mengambil halaman lanjutan (Page 2, 3, dst) jika laporan dan file report sangat panjang.",
        "inputSchema": {
            "type": "object",
            "properties": {"task_id": {"type": "string"}, "page": {"type": "integer"}},
            "required": ["task_id", "page"]
        }
    }
]

async def handle_mcp_message(msg: dict, authorized: bool) -> dict | None:
    method = msg.get("method", "")
    msg_id = msg.get("id")
    params = msg.get("params") or {}

    if msg_id is None:
        return None
    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": params.get("protocolVersion", "2025-03-26"),
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "Jasons-Mac-AntigravityExec", "version": "4.1.0"}
            }
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": MCP_TOOLS}}
    if method == "tools/call":
        if not authorized:
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {"code": -32001, "message": "Unauthorized: Valid Bearer token required."}
            }
        tool_name = params.get("name")
        args = params.get("arguments") or {}
        try:
            if tool_name == "listProjects":
                res = await run_in_threadpool(list_projects)
            elif tool_name == "openProject":
                res = await run_in_threadpool(open_project, OpenProjectInput(**args))
            elif tool_name == "dispatchTask":
                res = await run_in_threadpool(dispatch_task, TaskDispatchInput(**args))
            elif tool_name == "pollTask":
                res = await run_in_threadpool(poll_task, args["project_name"], args["task_id"])
            elif tool_name == "getReportPage":
                res = await run_in_threadpool(get_report_page, args["task_id"], int(args["page"]))
            else:
                return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"Unknown tool: {tool_name}"}}
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {"content": [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}], "isError": False}
            }
        except Exception as e:
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {"content": [{"type": "text", "text": f"Error executing {tool_name}: {str(e)}"}], "isError": True}
            }
    return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}

@app.post("/mcp")
async def mcp_post_endpoint(request: Request):
    authorized = is_authorized(request)
    body = await request.json()
    if isinstance(body, dict) and body.get("method") == "tools/call" and not authorized:
        return JSONResponse(status_code=401, headers={"WWW-Authenticate": "Bearer"}, content={"detail": "Unauthorized"})
    if isinstance(body, list):
        responses = [r for item in body if (r := await handle_mcp_message(item, authorized)) is not None]
        if not responses:
            return Response(status_code=202, headers={"Mcp-Session-Id": "antigravity-mcp-session"})
        for q in list(SSE_QUEUES):
            await q.put(json.dumps(responses))
        return JSONResponse(content=responses, headers={"Mcp-Session-Id": "antigravity-mcp-session"})
    resp = await handle_mcp_message(body, authorized)
    if resp is None:
        return Response(status_code=202, headers={"Mcp-Session-Id": "antigravity-mcp-session"})
    for q in list(SSE_QUEUES):
        await q.put(json.dumps(resp))
    return JSONResponse(content=resp, headers={"Mcp-Session-Id": "antigravity-mcp-session"})

@app.get("/mcp")
async def mcp_sse_endpoint(request: Request):
    queue: asyncio.Queue = asyncio.Queue()
    SSE_QUEUES.append(queue)
    async def event_generator():
        try:
            yield "event: endpoint\ndata: /mcp\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    msg = await asyncio.wait_for(queue.get(), timeout=15.0)
                    yield f"event: message\ndata: {msg}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            if queue in SSE_QUEUES:
                SSE_QUEUES.remove(queue)
    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "Mcp-Session-Id": "antigravity-mcp-session"}
    )

@app.delete("/mcp")
async def mcp_delete_endpoint():
    return Response(status_code=200)

if __name__ == "__main__":
    if "--calibrate" in sys.argv:
        calibrate_ui()
    else:
        print("\n========================================================")
        print("VERSI 1 AKTIF: MCP + REST SERVER (UNTUK CODEX / WORK / ASTRA)")
        print(f"BRIDGE BEARER TOKEN: {BRIDGE_TOKEN}")
        print("========================================================\n")
        import uvicorn
        uvicorn.run(app, host="127.0.0.1", port=8000)
