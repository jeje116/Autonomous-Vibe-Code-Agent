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
- Siapkan file kunci JSON Google service account (Sheets API aktif, izin Editor pada TALOS) di luar repositori dan ZIP, lalu atur `$env:TALOS_GOOGLE_KEY` ke path absolut file tersebut di terminal worker sebelum menjalankan `node host/gpt_worker.mjs`.
- Jangan menyalin akun, token, database, log, atau profil perangkat asal.
- Jika profil Chrome tidak dapat diakses, pandu pengguna memuat folder extension dan periksa ID `oecdchnfnhjfnacfhmhjjdojgmndbmgl`.

Laporkan bukti versi, hasil `npm.cmd test`, koneksi host, identitas runtime, satu worker, room yang cocok, dan kendala. Jangan mengirim approval, mengerjakan proyek, atau mengubah percakapan pengguna untuk menguji instalasi. Rename room dilakukan secara manual setelah diskusi selesai; uji ulang rencana sebelum rename dan approval baru pada fixture terisolasi sebelum menyatakan sistem siap.

## Registri untuk perangkat ini
Minta tautan spreadsheet TALOS milik pengguna. Untuk pemantauan, isi kedua variabel di PowerShell yang sama dengan worker. Ambil ID dari bagian antara /d/ dan /edit di URL Sheets. Simpan kunci di luar repo. Pastikan akun layanan memperoleh akses Editor langsung. Hindari akses tulis publik.

~~~powershell
$env:TALOS_SHEET_ID = Read-Host 'ID spreadsheet TALOS'
$env:TALOS_GOOGLE_KEY = Read-Host 'Path absolut JSON akun layanan'
node host/gpt_worker.mjs
~~~

Jalankan satu worker saja sesudah instalasi. Periksa Users kolom G sesudah satu menit. Kolom J sampai L pada Projects memerlukan pasangan user_id dan project_id yang sudah terdaftar. Tanpa kredensial, monitoring dinonaktifkan. Daftar room bergantung pada tautan yang dimuat oleh Chrome. Periksa konfirmasi PLAN_READY di terminal sebelum mengirim persetujuan di chat yang sesuai. Jika tidak muncul, periksa nama room, ID proyek dan hasil pembacaan, lalu hentikan uji sebelum persetujuan.
