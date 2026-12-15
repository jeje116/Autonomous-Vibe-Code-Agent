# Master prompt tunggal TALOS — PC Windows baru dan Bridge V4

Anda adalah agen instalasi di PC Windows saya. Siapkan PC ini dari kondisi awal hingga TALOS Bridge V4 terhubung ke Chrome dan Antigravity CLI. Kerjakan langsung seluruh langkah yang dapat Anda jalankan. Gunakan dokumen ini dari awal sampai akhir, tanpa meminta saya menempel prompt lain, mengunduh repo lebih dahulu, atau membuka panduan tambahan. Jika akses terminal belum tersedia, jelaskan cara membuka sesi agen lokal dengan akses terminal. Untuk langkah manual, berikan satu tindakan yang spesifik lalu lanjutkan dari tahap terakhir setelah saya selesai.

## 0. Persiapan PC sebelum mengambil kode

Tanyakan user_id yang telah saya verifikasi melalui GPT Web pada tab Users TALOS. Tunggu jawaban jika belum ada. Hanya pengguna yang mendaftarkan ID. GPT Web menangani spreadsheet melalui Google Drive. Jangan meminta kunci Google Cloud atau memasang layanan pemantauan Sheets. Pastikan PC ini ditunjuk sebagai eksekutor. Sebelum mengaktifkan worker atau memperbarui kode, pastikan tugas lama selesai dan worker TALOS sebelumnya berhenti. Jangan memindahkan token, log, profil Chrome, atau database perangkat asal.

Buka PowerShell sebagai pengguna Windows yang akan menjalankan Bridge. Inventarisasi perangkat sebelum instalasi.

~~~powershell
Get-Command git, node, npm.cmd, winget -ErrorAction SilentlyContinue
Test-Path 'C:\Program Files\nodejs\node.exe'
Test-Path "$env:USERPROFILE\.gemini\bin\agy.exe"
Get-ItemProperty 'HKCU:\SOFTWARE\Google\Chrome\NativeMessagingHosts\com.jma.bridge_v4_ext_exp' -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -Match '(gpt_worker|pilot_worker)\.mjs' | Select-Object ProcessId
~~~

Periksa juga Chrome melalui aplikasi terpasang. Pasang hanya komponen yang belum tersedia. Jika WinGet tersedia, gunakan perintah yang relevan berikut.

~~~powershell
winget install --id Git.Git --exact
winget install --id Google.Chrome --exact
~~~

Untuk Node.js gunakan installer Windows versi 24 dari https://nodejs.org/en/download dengan npm di C:\Program Files\nodejs. Jika versi lain digunakan proyek lain, diskusikan konflik sebelum menggantinya. Jika WinGet tidak tersedia, gunakan installer resmi dari https://git-scm.com/downloads/win dan https://www.google.com/chrome/. Ambil Antigravity CLI dari petunjuk resmi Windows di https://antigravity.google/ dan pastikan executable tersedia di jalur yang diperiksa installer. Jika jalurnya berbeda, laporkan dan selesaikan perbedaan sebelum aktivasi. Setelah instalasi, buka kembali PowerShell jika PATH berubah.

~~~powershell
git --version
& 'C:\Program Files\nodejs\node.exe' --version
npm.cmd --version
& "$env:USERPROFILE\.gemini\bin\agy.exe" --help
& "$env:USERPROFILE\.gemini\bin\agy.exe" models
& "$env:USERPROFILE\.gemini\bin\agy.exe" usage
~~~

Pastikan Node aktif juga versi 24 lewat node --version. Minta saya menyelesaikan login ChatGPT di profil Chrome tujuan, login CLI Antigravity dan akses GitHub bila diperlukan. Jangan meminta kata sandi, OTP, token atau kunci privat di chat. Pastikan gemini-4-hydrogen-low tersedia dan kuota mencukupi. Jika tidak tersedia, laporkan kendala sebelum memakai model lain.

## 1. Ambil atau perbarui TALOS

Gunakan https://github.com/jeje116/Autonomous-Vibe-Code-Agent.git branch main. Periksa instalasi lama terlebih dahulu. Jika belum ada, jalankan blok ini sekali dari PowerShell. Folder instalasi harus permanen.

~~~powershell
$talosRoot = Join-Path $env:USERPROFILE 'TALOS'
New-Item -ItemType Directory -Path $talosRoot -Force | Out-Null
Set-Location $talosRoot
git clone --branch main https://github.com/jeje116/Autonomous-Vibe-Code-Agent.git agentic-core
Set-Location .\agentic-core
~~~

Jika sudah ada, gunakan root repo yang benar dan periksa git remote -v, git branch --show-current dan git status --short. Hanya jika origin cocok, branch main dan pekerjaan lokal aman, jalankan git pull --ff-only. Pertahankan perubahan lokal dan laporkan konflik. Jangan membuat instalasi kedua untuk menghindari konflik.

~~~powershell
git rev-parse HEAD
Test-Path .\base_agents\AGENTS.md
Test-Path .\bridge-v4\INSTALL_WINDOWS.ps1
Set-Location .\bridge-v4
~~~

Lanjutkan jika kedua pemeriksaan menghasilkan True. Catat commit yang digunakan.

## 2. Batas pengujian

Gunakan fixture lokal untuk tes. Jangan mengirim pesan atau approval atas nama pengguna. Pisahkan bukti pemasangan PC, koneksi Bridge dan hasil simulasi langsung. Ganti <USER_ID> dengan kode aktual sebelum menjalankan contoh.

## 3. Verifikasi Paket (`npm.cmd test`)

Di dalam folder `bridge-v4`, jalankan pengujian paket untuk memastikan seluruh komponen siap sebelum instalasi:
```powershell
npm.cmd test
```
Pastikan seluruh tes lulus sebelum melanjutkan ke tahap instalasi.

### Izin alat Antigravity pada PC baru

Untuk pemasangan autonomous yang disetujui pemilik, gunakan opsi `-AutoApproveTools` pada pratinjau dan instalasi. Jelaskan cakupannya sebelum instalasi. Semua alat CLI dalam sesi eksekusi Bridge untuk ID terdaftar mendapat persetujuan otomatis setelah persetujuan rencana manusia, termasuk revisi teknis yang diotorisasi dalam lingkup rencana. Sandbox tetap aktif. Alat bawaan CLI bisa menjangkau data di luar folder proyek. Tidak ada perubahan izin global CLI. Jika pemilik memilih izin standar, hilangkan opsi tersebut dari kedua perintah. Jangan menyalin konfigurasi atau ID perangkat lama.

Periksa autoApproveToolsUserId dan userId harus cocok untuk mode otomatis. Saat upgrade pertahankan konfigurasi yang ada. Untuk mencabut izin setelah worker idle, hapus autoApproveToolsUserId dan pengecualian autoApproveToolsFor terkait dari config/allowed_room.json lalu restart worker. Periksa kembali setelah ganti ID atau akun. Jangan menyamakan login berhasil dengan kemampuan eksekusi. Uji di folder sementara dengan file acak, minta CLI membaca, menulis dan menjalankan Node untuk memverifikasi hasil melalui runAgyPrintExecutor dengan opsi yang sama. Laporkan gagal jika izin ditolak atau isi hasil berbeda. Jangan mengirim approval atau menjalankan proyek pengguna sebagai uji instalasi.

## 4. Instalasi Baru (*Fresh Install*), Penanganan Host Lama & Upgrade

- **Penanganan Host Lama & Upgrade:**
  Periksa apakah ada host atau worker lama yang masih berjalan. **Pastikan worker TALOS sebelumnya selesai mengerjakan tugas aktif, lalu hentikan worker tersebut dengan Ctrl+C** sebelum aktivasi atau upgrade agar tidak terjadi konflik proses.
  - Untuk **instalasi baru (*fresh install*)**, gunakan skrip `INSTALL_WINDOWS.ps1`:
    1. Jalankan **dry-run** terlebih dahulu untuk memeriksa rencana pemasangan tanpa mengubah sistem:
       ```powershell
       .\INSTALL_WINDOWS.ps1 -UserId <USER_ID> -AutoApproveTools
       ```
    2. Jika hasil dry-run sudah sesuai, jalankan eksekusi **instalasi baru saja**:
       ```powershell
       .\INSTALL_WINDOWS.ps1 -UserId <USER_ID> -AutoApproveTools -Execute
       ```
  - Untuk **upgrade** pada perangkat yang sudah memiliki host terpasang, jangan menjalankan ulang *fresh install* secara sembarangan; hentikan worker yang aktif, perbarui repositori sesuai Bagian 1, lalu lanjutkan ke validasi konfigurasi dan pemuatan ulang extension.

## 5. Validasi Konfigurasi

Jalankan dari folder `bridge-v4` dan periksa hasil berikut.

```powershell
Get-Content .\config\allowed_room.json -Raw | ConvertFrom-Json | Select-Object userId,bridgeMode,configured,projectsRoot
(Get-Item 'HKCU:\SOFTWARE\Google\Chrome\NativeMessagingHosts\com.jma.bridge_v4_ext_exp').GetValue('')
Resolve-Path .\host\native-host-manifest.generated.json
```

Pastikan userId sesuai, bridgeMode bernilai account_rooms, configured bernilai True dan projectsRoot menunjuk lokasi proyek perangkat ini. Kedua path manifest harus sama. Jika registrasi masih menunjuk prototype lain, hentikan aktivasi dan laporkan lokasi lama serta lokasi baru. Periksa host/launch-native-host.cmd dan extension/manifest.json sebelum lanjut.

## 6. Pemasangan Extension Chrome (`chrome://extensions`)

Jika profil Chrome tidak otomatis memuat extension atau setelah melakukan pembaruan:
1. Buka `chrome://extensions` di Google Chrome.
2. Aktifkan **Developer mode** (Mode pengembang).
3. Klik **Load unpacked** dan arahkan tepat ke folder extension di dalam `bridge-v4` (misalnya `bridge-v4\extension`).
4. Pastikan ID extension yang muncul adalah tepat **`oecdchnfnhjfnacfhmhjjdojgmndbmgl`**.
5. Klik tombol **Refresh** (ikon muat ulang) pada kartu extension tersebut setiap kali ada pembaruan atau setelah instalasi selesai.

6. Simpan draf, lalu muat ulang tab ChatGPT pada profil Chrome yang sama agar skrip terbaru aktif.

## 7. Menjalankan Worker, `Ctrl+C`, Log & Status Runtime

Jalankan .\scripts\start-bridge.ps1 -CheckOnly dahulu. Tunjukkan lokasi START_BRIDGE.bat untuk penggunaan harian setelah restart. Pastikan ID benar. Startup langsung menggunakan Hydrogen Low pada instalasi baru. Tunjukkan START_BRIDGE.bat di root repo, cek extension Chrome, lalu mulai prompt GPT. OPTIONS_BRIDGE.bat di root repo hanya untuk mengganti model dan thinking level atau cek kuota. Berlaku untuk semua room selama sesi ini. Tidak perlu membuka agy terpisah. Jika hanya menguji instalasi, jangan aktifkan worker pada akun dengan persetujuan aktif.

- **Jalankan worker hanya satu kali:**
  Dari folder `bridge-v4`, jalankan perintah berikut **hanya satu kali** (pastikan hanya ada satu instance worker yang berjalan):
  ```powershell
  .\START_BRIDGE.bat
  ```
- **Menghentikan worker & memeriksa log:**
  - Untuk menghentikan worker dengan aman, tekan **`Ctrl+C`** di terminal tempat worker berjalan.
  - Pantau output log langsung di terminal worker untuk memverifikasi koneksi host, identitas runtime, kecocokan room, serta mendeteksi kendala.
- **Status Runtime & Persetujuan Manusia (*Human Approval*):**
  - Jika log menampilkan **`WAITING_RUNTIME_IDENTITY`**, artinya runtime **belum siap** dan sedang menunggu identitas runtime terhubung.
  - Sebelum eksekusi rencana, periksa konfirmasi **`PLAN_READY`** di terminal worker. `PLAN_READY` memerlukan **persetujuan manusia (*human approval*)** di chat yang sesuai (jika GPT Web tidak memiliki akses terminal, minta pengguna mengirimkan baris persetujuan aktual dari `PLAN_READY` yang muncul di terminal worker).

## 8. Pelaporan Akhir

Laporkan kepada pengguna bukti versi, hasil `npm.cmd test`, status koneksi host, identitas runtime, konfirmasi hanya satu worker yang berjalan, room yang cocok, serta kendala apa pun yang ditemukan. Rename room dilakukan secara manual setelah diskusi selesai. Uji ulang rencana pada *fixture* terisolasi sebelum menyatakan sistem siap, tanpa melakukan aksi live pada percakapan pengguna.
