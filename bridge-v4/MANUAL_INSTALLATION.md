## Mulai dalam tiga langkah

1. Klik START_BRIDGE.bat di root repo. Default Hydrogen Low. Biarkan terminal hidup.
2. Periksa extension pada profil Chrome yang dipakai. Buka ChatGPT. WAITING_RUNTIME_IDENTITY berarti koneksi belum cocok. GPT_CYCLE_COMPLETED menunjukkan satu siklus selesai, periksa juga apakah room ditemukan.
3. Mulai chat dengan MASTER_PROMPT_GPT.md. Setelah diskusi, ikuti petunjuk judul dan persetujuan PLAN_READY di bawah.

Opsional: OPTIONS_BRIDGE.bat di root repo. Pilih 1 untuk menyimpan model dan thinking level yang didukung CLI atau 2 untuk melihat kuota. Perubahan berlaku pada startup berikutnya untuk seluruh room. Tunggu tugas selesai sebelum restart. Tanpa pilihan baru setelan terakhir tetap digunakan.

## Penggunaan harian Windows

Setelah instalasi, buka profil Chrome tempat extension terpasang dan login ke ChatGPT. Pastikan akun GPT Web dapat mengakses TALOS lewat Google Drive. Pastikan hanya satu PC yang menjalankan worker untuk ID itu. Biarkan PC terjaga dan terhubung internet.

1. Klik dua kali START_BRIDGE.bat dari folder bridge-v4. Tidak perlu membuka IDE atau sesi agy terpisah. Dari PowerShell di folder yang sama gunakan .\START_BRIDGE.bat. Untuk pemeriksaan lokal tanpa menyalakan worker gunakan .\scripts\start-bridge.ps1 -CheckOnly. Jika kebijakan PowerShell memblokir skrip, catat kesalahannya dan periksa kebijakan perangkat sebelum lanjut.
2. Cocokkan user dan folder. Untuk memeriksa akun atau login gunakan perintah berikut satu per satu sesuai kebutuhan.
~~~powershell
$agy = "$env:USERPROFILE\.gemini\bin\agy.exe"
& $agy models
& $agy usage
# Jika belum login
& $agy login
~~~
3. Model ChatGPT dipilih sendiri di web. Untuk ganti akun CLI, hentikan worker saat idle lalu gunakan logout dan login.
4. Biarkan terminal terbuka. GPT_WORKER_STARTED berarti proses hidup. WAITING_RUNTIME_IDENTITY berarti koneksi belum siap. Periksa profil, extension dan host, simpan draf sebelum refresh. Pantau terminal atau gunakan terminal kedua dari folder bridge-v4.
~~~powershell
Get-Content .\logs\gpt_worker.log -Tail 5 -Wait
# Untuk diagnosis bila file sudah ada
Get-Content .\logs\gpt_worker_err.log -Tail 10
~~~
5. Buka chat biasa, tempel [master prompt GPT](MASTER_PROMPT_GPT.md), berikan ID terdaftar dan diskusikan proyek. Contoh permintaan uji lokal sederhana "Buat halaman penghitung klik dengan tombol tambah dan reset. Uji 0 ke 1 lalu kembali ke 0." Setelah diskusi, ubah judul sesuai arahan menjadi USERID - PROJECTID. Pastikan tautan room termuat di Chrome. Jangan gunakan akhiran - DONE. Jika room baru belum terbaca, pastikan judul dan ID cocok serta tautannya terlihat di daftar chat.
6. Setelah rencana final muncul, pindah ke tab lain tanpa menutup room. Tunggu PLAN_READY untuk proyek dan room yang tepat. Jika tidak ada, periksa log dan jangan memberi persetujuan. Jika rencana sesuai, salin hanya bagian mulai APPROVE PLAN hingga akhir hash dari terminal. Kirim sekali sebagai pesan terpisah di room itu. Tinggalkan tab lagi, biarkan draf kosong. Jangan kirim instruksi ketika agen masih bekerja.
7. Pastikan hasil aktual kembali ke room yang sama, GPT mengaudit dan file benar-benar berfungsi di projectsRoot\userId\projectId. Jika terjadi timeout, izin ditolak atau hasil tidak jelas, simpan log dan periksa file serta riwayat sebelum mencoba lagi. Jangan mengulang approval atau menonaktifkan pengamanan. Status Sheets diperbarui oleh GPT Web pada giliran percakapan dan tidak membuktikan worker hidup.
8. Untuk berhenti tunggu pekerjaan selesai lalu Ctrl+C di terminal worker. Pastikan GPT_WORKER_STOPPED dan lockReleased benar. Setelah restart PC ulangi langkah 1. Ctrl+C di terminal pemantau hanya menghentikan tampilan log.

## Migrasi dari prototype lama

Jika peluncur melaporkan host berbeda, jangan jalankan worker langsung. Periksa path yang dilaporkan. Simpan konfigurasi dan riwayat lama secara lokal. Pastikan tidak ada tugas aktif atau hasil yang belum dikembalikan. Migrasi berikut untuk instalasi baru dengan proyek baru. Untuk menyambung proyek lama, verifikasi dahulu folder, ledger dan sesi agar tidak mengulang tugas.

1. Catat profil Chrome dan lokasi extension lama, simpan draf, hentikan worker lalu nonaktifkan extension lama.
2. Dari root prototype lama yang memiliki manifest terdaftar jalankan .\scripts\uninstall-native-host.ps1 -DryRun. Hanya jika path sesuai dan perpindahan disetujui, jalankan .\scripts\uninstall-native-host.ps1 -Execute. Jika kepemilikan tidak cocok, berhenti.
3. Dari folder bridge-v4 baru ikuti langkah instalasi 3 sampai 6 di bawah dengan ID asli. Bila Chrome masih memuat extension lama dengan ID sama, keluarkan versi lama setelah memeriksa data yang perlu dipertahankan, lalu Load unpacked dari folder extension baru. Periksa lokasi dan ID. Muat ulang tab ChatGPT setelah draf aman.
4. Jalankan .\scripts\start-bridge.ps1 -CheckOnly. Jika gagal jangan aktifkan worker. Untuk kembali ke instalasi lama, lepaskan registrasi baru miliknya sendiri bila sudah terpasang, jalankan installer native host lama dari root lama dan pulihkan extension lama. Jangan menjalankan kedua versi bersamaan.


### Izin alat Antigravity pada PC baru

Untuk pemasangan autonomous yang disetujui pemilik, gunakan opsi `-AutoApproveTools` pada pratinjau dan instalasi. Jelaskan cakupannya sebelum instalasi. Semua alat CLI dalam sesi eksekusi Bridge untuk ID terdaftar mendapat persetujuan otomatis setelah persetujuan rencana manusia, termasuk revisi teknis yang diotorisasi dalam lingkup rencana. Sandbox tetap aktif. Alat bawaan CLI bisa menjangkau data di luar folder proyek. Tidak ada perubahan izin global CLI. Jika pemilik memilih izin standar, hilangkan opsi tersebut dari kedua perintah. Jangan menyalin konfigurasi atau ID perangkat lama.

Periksa autoApproveToolsUserId dan userId harus cocok untuk mode otomatis. Saat upgrade pertahankan konfigurasi yang ada. Untuk mencabut izin setelah worker idle, hapus autoApproveToolsUserId dan pengecualian autoApproveToolsFor terkait dari config/allowed_room.json lalu restart worker. Periksa kembali setelah ganti ID atau akun. Jangan menyamakan login berhasil dengan kemampuan eksekusi. Uji di folder sementara dengan file acak, minta CLI membaca, menulis dan menjalankan Node untuk memverifikasi hasil melalui runAgyPrintExecutor dengan opsi yang sama. Laporkan gagal jika izin ditolak atau isi hasil berbeda. Jangan mengirim approval atau menjalankan proyek pengguna sebagai uji instalasi.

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
4. Jalankan `.\INSTALL_WINDOWS.ps1 -UserId KODEANDA -AutoApproveTools` untuk pratinjau (dry-run). Ganti `KODEANDA` dengan ID Anda. Jika host lama terdeteksi, periksa lokasi lama sebelum melanjutkan. Pada instalasi baru jalankan `.\INSTALL_WINDOWS.ps1 -UserId KODEANDA -AutoApproveTools -Execute` (skrip menulis `config/allowed_room.json` dalam UTF-8 tanpa BOM dan mendaftarkan native host tanpa menimpa konfigurasi atau registrasi yang sudah ada).
5. Di profil Chrome yang digunakan untuk ChatGPT, buka `chrome://extensions`, aktifkan Developer mode, klik Load unpacked, masuk ke folder extension yang memuat `manifest.json` dan klik Select Folder. ID harus `oecdchnfnhjfnacfhmhjjdojgmndbmgl`. Refresh tab ChatGPT setelah menyimpan draf. Klik ikon extension untuk panduan judul.
6. Hubungkan Google Drive pada akun ChatGPT Web yang digunakan. Pembacaan dan penulisan spreadsheet TALOS dilakukan hanya oleh GPT Web melalui Google Drive (dengan verifikasi dan readback setelah setiap penulisan). Tidak perlu service account, cloud key, atau variabel lingkungan Google Sheets pada worker.
7. Pastikan hanya satu PC bertugas. Untuk uji terisolasi jalankan `node host/gpt_worker.mjs --once` lalu periksa `logs/gpt_worker.log`. Mode akun dapat memproses persetujuan. Hindari akun produksi selama uji. Untuk worker berkelanjutan jalankan `node host/gpt_worker.mjs` di terminal khusus. `Ctrl+C` menghentikannya.
8. Jika gagal, periksa versi, ID, profil dan lokasi host. Simpan bukti error tanpa memposting ulang approval. Untuk melepas extension, hentikan worker, keluarkan extension dari Chrome lalu lihat opsi `scripts/uninstall-native-host.ps1` sebelum menghapus registrasi milik paket.

## Akses TALOS & Transport Bridge
Pembacaan dan penulisan spreadsheet TALOS dilakukan hanya oleh GPT Web melalui Google Drive pada event percakapan yang benar-benar teramati (tanpa asumsi kehadiran/presence), disertai verifikasi dan pembacaan ulang (readback) pada setiap penulisan. Hanya pengguna yang boleh menambahkan `user_id` di tab `Users`. Bridge (extension, worker, dan CLI) hanya bertugas sebagai transport dan tidak mengakses Google Sheets secara langsung; tidak ada auto heartbeat, service account, maupun cloud key.

Pada spreadsheet TALOS, GPT Web memperbarui:
- Tab `Users`: kolom C:D berdasarkan bukti kondisi terakhir, G (`last_gpt_update_at`) dan H (`last_error`). Identitas A:B dipertahankan. E:F berisi formula ringkasan aktivitas dan jumlah proyek ACTIVE, independen dari online/offline.
- Tab `Projects`: kolom J (`activity_status`), kolom K (`status_updated_at`), dan kolom L (`last_gpt_update_at`) untuk pasangan `user_id` dan `project_id` yang sudah terdaftar.

Jalankan satu worker saja sesudah instalasi:
~~~powershell
node host/gpt_worker.mjs
~~~
Daftar room bergantung pada tautan yang dimuat oleh Chrome. Periksa konfirmasi `PLAN_READY` di terminal sebelum mengirim persetujuan di chat yang sesuai. Jika tidak muncul, periksa nama room, ID proyek dan hasil pembacaan, lalu hentikan uji sebelum persetujuan.
