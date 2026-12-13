# TALOS untuk Windows • Paket pengembangan

Gunakan pada PC uji baru. Simpan folder permanen di Documents/TALOS/bridge-v4. Pemasangan lokal ini belum menghubungkan Google Sheets atau memverifikasi alur approval sebelum rename.

1. Pasang Chrome, Node.js 24 di `C:\Program Files\nodejs`, Git, dan Antigravity CLI di folder `.gemini\bin` pada profil Windows. Masuk ke akun masing-masing. Pastikan ID Anda terdaftar di tab Users TALOS.
2. Ambil atau perbarui repositori resmi (`https://github.com/jeje116/Autonomous-Vibe-Code-Agent.git`, branch `main`) di PowerShell:
   - Kloning pertama kali ke folder `agentic-core`:
     ```powershell
     git clone --branch main https://github.com/jeje116/Autonomous-Vibe-Code-Agent.git agentic-core
     cd agentic-core
     ```
   - Pembaruan berikutnya dari root `agentic-core` (periksa remote, branch, dan status sebelum pull):
     ```powershell
     git remote -v
     git branch --show-current
     git status --short
     git pull --ff-only
     ```
   - Pastikan `bridge-v4` dan `base_agents\AGENTS.md` ada, lalu masuk ke `bridge-v4`:
     ```powershell
     Test-Path .\bridge-v4
     Test-Path .\base_agents\AGENTS.md
     cd bridge-v4
     ```
3. Periksa prasyarat dan jalankan tes paket di folder `bridge-v4`:
   ```powershell
   node --version
   & "$env:USERPROFILE\.gemini\bin\agy.exe" --help
   npm.cmd test
   ```
4. Jalankan `.\INSTALL_WINDOWS.ps1 -UserId KODEANDA` untuk pratinjau (dry-run). Ganti `KODEANDA` dengan ID Anda. Jika host lama terdeteksi, periksa lokasi lama sebelum melanjutkan. Pada instalasi baru jalankan `.\INSTALL_WINDOWS.ps1 -UserId KODEANDA -Execute` (skrip menulis `config/allowed_room.json` dalam UTF-8 tanpa BOM dan mendaftarkan native host tanpa menimpa konfigurasi atau registrasi yang sudah ada).
5. Di profil Chrome yang digunakan untuk ChatGPT, buka `chrome://extensions`, aktifkan Developer mode, klik Load unpacked, masuk ke folder extension yang memuat `manifest.json` dan klik Select Folder. ID harus `oecdchnfnhjfnacfhmhjjdojgmndbmgl`. Refresh tab ChatGPT setelah menyimpan draf. Klik ikon extension untuk panduan judul.
6. Siapkan kredensial Google service account (Sheets API aktif, izin Editor pada spreadsheet TALOS). Simpan file JSON kunci privat di luar folder repo dan ZIP dengan akses terbatas, lalu atur `$env:TALOS_GOOGLE_KEY` ke path absolut file tersebut di terminal worker sebelum menjalankan worker berkelanjutan.
7. Pastikan hanya satu PC bertugas. Untuk uji terisolasi jalankan `node host/gpt_worker.mjs --once` lalu periksa `logs/gpt_worker.log`. Mode akun dapat memproses persetujuan. Hindari akun produksi selama uji. Untuk worker berkelanjutan jalankan `node host/gpt_worker.mjs` di terminal khusus. `Ctrl+C` menghentikannya.
8. Jika gagal, periksa versi, ID, profil dan lokasi host. Simpan bukti error tanpa memposting ulang approval. Untuk melepas extension, hentikan worker, keluarkan extension dari Chrome lalu lihat opsi `scripts/uninstall-native-host.ps1` sebelum menghapus registrasi milik paket.

## Heartbeat TALOS
Untuk worker mode account_rooms, gunakan akun layanan Google dengan Sheets API aktif dan izin Editor pada TALOS. Simpan JSON kunci privat di luar repo dan ZIP, dengan akses terbatas. Atur $env:TALOS_GOOGLE_KEY ke lokasi absolut file di terminal worker sebelum memulai worker berkelanjutan. Jangan kirim kunci ke chat. Worker memperbarui Users kolom G tiap menit jika ID unik. Mode --once melewati heartbeat. Periksa waktu di G setelah satu menit. UNKNOWN berarti belum ada bukti koneksi. OFFLINE menunjukkan heartbeat terlambat lebih dari tiga menit. Periksa koneksi, izin, serta log TALOS_HEARTBEAT. Status ini mengukur proses worker, bukan daya PC atau kesiapan Chrome.

## Registri untuk perangkat ini
Minta tautan spreadsheet TALOS milik pengguna. Untuk pemantauan, isi kedua variabel di PowerShell yang sama dengan worker. Ambil ID dari bagian antara /d/ dan /edit di URL Sheets. Simpan kunci di luar repo. Pastikan akun layanan memperoleh akses Editor langsung. Hindari akses tulis publik.

~~~powershell
$env:TALOS_SHEET_ID = Read-Host 'ID spreadsheet TALOS'
$env:TALOS_GOOGLE_KEY = Read-Host 'Path absolut JSON akun layanan'
node host/gpt_worker.mjs
~~~

Jalankan satu worker saja sesudah instalasi. Periksa Users kolom G sesudah satu menit. Kolom J sampai L pada Projects memerlukan pasangan user_id dan project_id yang sudah terdaftar. Tanpa kredensial, monitoring dinonaktifkan. Daftar room bergantung pada tautan yang dimuat oleh Chrome. Periksa konfirmasi PLAN_READY di terminal sebelum mengirim persetujuan di chat yang sesuai. Jika tidak muncul, periksa nama room, ID proyek dan hasil pembacaan, lalu hentikan uji sebelum persetujuan.
