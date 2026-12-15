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
6. Hubungkan Google Drive pada akun ChatGPT Web yang digunakan. Pembacaan dan penulisan spreadsheet TALOS dilakukan hanya oleh GPT Web melalui Google Drive (dengan verifikasi dan readback setelah setiap penulisan). Tidak perlu service account, cloud key, atau variabel lingkungan Google Sheets pada worker.
7. Pastikan hanya satu PC bertugas. Untuk uji terisolasi jalankan `node host/gpt_worker.mjs --once` lalu periksa `logs/gpt_worker.log`. Mode akun dapat memproses persetujuan. Hindari akun produksi selama uji. Untuk worker berkelanjutan jalankan `node host/gpt_worker.mjs` di terminal khusus. `Ctrl+C` menghentikannya.
8. Jika gagal, periksa versi, ID, profil dan lokasi host. Simpan bukti error tanpa memposting ulang approval. Untuk melepas extension, hentikan worker, keluarkan extension dari Chrome lalu lihat opsi `scripts/uninstall-native-host.ps1` sebelum menghapus registrasi milik paket.

## Akses TALOS & Transport Bridge
Pembacaan dan penulisan spreadsheet TALOS dilakukan hanya oleh GPT Web melalui Google Drive pada event percakapan yang benar-benar teramati (tanpa asumsi kehadiran/presence), disertai verifikasi dan pembacaan ulang (readback) pada setiap penulisan. Hanya pengguna yang boleh menambahkan `user_id` di tab `Users`. Bridge (extension, worker, dan CLI) hanya bertugas sebagai transport dan tidak mengakses Google Sheets secara langsung; tidak ada auto heartbeat, service account, maupun cloud key.

Pada spreadsheet TALOS, GPT Web memperbarui:
- Tab `Users`: kolom G (`last_gpt_update_at`) dan kolom H (`last_error`), tanpa mengubah kolom A:F.
- Tab `Projects`: kolom J (`activity_status`), kolom K (`status_updated_at`), dan kolom L (`last_gpt_update_at`) untuk pasangan `user_id` dan `project_id` yang sudah terdaftar.

Jalankan satu worker saja sesudah instalasi:
~~~powershell
node host/gpt_worker.mjs
~~~
Daftar room bergantung pada tautan yang dimuat oleh Chrome. Periksa konfirmasi `PLAN_READY` di terminal sebelum mengirim persetujuan di chat yang sesuai. Jika tidak muncul, periksa nama room, ID proyek dan hasil pembacaan, lalu hentikan uji sebelum persetujuan.
