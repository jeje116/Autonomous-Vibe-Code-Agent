# Instruksi agen pemasangan TALOS di PC Windows baru

Sumber repositori resmi: `https://github.com/jeje116/Autonomous-Vibe-Code-Agent.git` (branch `main`).

## 1. Pengambilan & Pembaruan Repositori (PowerShell)

- **Kloning pertama kali ke folder `agentic-core`:**
  ```powershell
  git clone --branch main https://github.com/jeje116/Autonomous-Vibe-Code-Agent.git agentic-core
  cd agentic-core
  ```

- **Pembaruan berikutnya dari root repositori (`agentic-core`):**
  Periksa remote, branch aktif, dan status perubahan lokal terlebih dahulu:
  ```powershell
  git remote -v
  git branch --show-current
  git status --short
  ```
  Jika remote bukan `https://github.com/jeje116/Autonomous-Vibe-Code-Agent.git`, branch bukan `main`, atau ada perubahan lokal, **hentikan proses dan laporkan** (jangan pernah melakukan `git reset` atau membuang perubahan lokal). Jika semua sesuai, tarik pembaruan:
  ```powershell
  git pull --ff-only
  ```

- **Verifikasi kelengkapan paket sebelum setup:**
  Pastikan folder `bridge-v4` dan file `base_agents/AGENTS.md` tersedia di root repositori:
  ```powershell
  Test-Path .\bridge-v4
  Test-Path .\base_agents\AGENTS.md
  ```
  Jika salah satu tidak ada, **laporkan bahwa versi belum dipublikasikan dan hentikan proses**. Jika keduanya ada, masuk ke folder `bridge-v4` untuk memulai setup:
  ```powershell
  cd bridge-v4
  ```

## 2. Instruksi Pemasangan & Verifikasi

Gunakan paket `bridge-v4` yang sudah tersedia. Periksa manifest, Node.js 24 (`C:\Program Files\nodejs\node.exe`), Chrome, Antigravity CLI, konfigurasi, dan host lama. Jalankan `npm.cmd test` di folder `bridge-v4` untuk memverifikasi paket sebelum instalasi. Tanyakan `user_id` dan verifikasi di Users TALOS sebelum diskusi dimulai.

Pastikan perangkat ditunjuk sebagai eksekutor (model Gemini 4 Hydrogen Low, tanpa auto-approval) dan worker lama sudah berhenti sebelum aktivasi. Ikuti `MANUAL_INSTALLATION.md`:
- Uji instalasi terlebih dahulu dengan `.\INSTALL_WINDOWS.ps1 -UserId <USER_ID>` (dry-run), lalu jalankan `.\INSTALL_WINDOWS.ps1 -UserId <USER_ID> -Execute` pada instalasi baru.
- Pembacaan dan penulisan Google Sheets TALOS dilakukan hanya oleh GPT Web melalui Google Drive yang terhubung pada event percakapan yang benar-benar teramati (tanpa asumsi kehadiran/presence), dengan verifikasi dan pembacaan ulang (readback) setelah setiap penulisan. Hanya pengguna yang boleh menambahkan `user_id` di tab `Users`. Extension, worker, dan CLI (Bridge) hanya bertugas sebagai transport, tidak mengakses Sheets secara langsung, tidak menggunakan service account/cloud key, dan tidak menjalankan auto heartbeat.
- Jangan menyalin akun, token, database, log, atau profil perangkat asal.
- Jika profil Chrome tidak dapat diakses, pandu pengguna memuat folder extension dan periksa ID `oecdchnfnhjfnacfhmhjjdojgmndbmgl`.

Laporkan bukti versi, hasil `npm.cmd test`, koneksi host, identitas runtime, satu worker, room yang cocok, dan kendala. Jangan mengirim approval, mengerjakan proyek, atau mengubah percakapan pengguna untuk menguji instalasi. Rename room dilakukan secara manual setelah diskusi selesai; periksa konfirmasi `PLAN_READY` di terminal worker sebelum mengirim persetujuan di chat yang sesuai (jika GPT Web tidak memiliki akses terminal, minta pengguna mengirimkan baris persetujuan aktual dari `PLAN_READY`). Uji ulang rencana sebelum rename dan approval baru pada fixture terisolasi sebelum menyatakan sistem siap.
