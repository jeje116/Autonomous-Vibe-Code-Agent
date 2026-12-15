# Instruksi agen pemasangan TALOS di PC Windows baru

Sumber repositori resmi: `https://github.com/jeje116/Autonomous-Vibe-Code-Agent.git` (branch `main`).

Pastikan Git tersedia. Tanyakan ID pengguna yang telah diverifikasi oleh GPT Web. Ganti <USER_ID> pada semua contoh sebelum menjalankan perintah. Jika memperbarui instalasi aktif, tunggu tugas selesai dan hentikan worker TALOS sebelum pull.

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

## 2. Prasyarat & Batasan Keamanan

Sebelum memulai pemasangan di folder `bridge-v4`, pastikan prasyarat berikut tersedia:
- **Node.js 24** (`C:\Program Files\nodejs\node.exe`)
- **Google Chrome**
- **Antigravity CLI**
- **Perangkat eksekutor**: model Gemini 4 Hydrogen Low, tanpa auto-approval.

Aturan ketat yang wajib dipatuhi:
- **Hanya GPT Web** yang memeriksa tab `Users` TALOS dan membaca/menulis Google Sheets melalui Google Drive yang terhubung (dengan verifikasi dan pembacaan ulang / *readback* setelah setiap penulisan). Hanya pengguna yang boleh menambahkan `user_id` di tab `Users`.
- **Agen setup** wajib menanyakan `user_id` yang sudah terverifikasi kepada pengguna sebelum diskusi/instalasi dimulai.
- **Tanpa kredensial Google**: Extension, worker, dan CLI (Bridge) hanya bertugas sebagai transport, tidak mengakses Sheets secara langsung, tidak menggunakan *service account* atau *cloud key*, dan tidak menjalankan *auto heartbeat*.
- **Jangan menyalin** akun, token, database, log, atau profil dari perangkat asal.
- **Tanpa aksi live (*No live actions*)**: Jangan mengirim approval, mengerjakan proyek, atau mengubah percakapan pengguna untuk menguji instalasi.

## 3. Verifikasi Paket (`npm.cmd test`)

Di dalam folder `bridge-v4`, jalankan pengujian paket untuk memastikan seluruh komponen siap sebelum instalasi:
```powershell
npm.cmd test
```
Pastikan seluruh tes lulus sebelum melanjutkan ke tahap instalasi.

## 4. Instalasi Baru (*Fresh Install*), Penanganan Host Lama & Upgrade

- **Penanganan Host Lama & Upgrade:**
  Periksa apakah ada host atau worker lama yang masih berjalan. **Pastikan worker TALOS sebelumnya selesai mengerjakan tugas aktif, lalu hentikan worker tersebut dengan Ctrl+C** sebelum aktivasi atau upgrade agar tidak terjadi konflik proses.
  - Untuk **instalasi baru (*fresh install*)**, gunakan skrip `INSTALL_WINDOWS.ps1`:
    1. Jalankan **dry-run** terlebih dahulu untuk memeriksa rencana pemasangan tanpa mengubah sistem:
       ```powershell
       .\INSTALL_WINDOWS.ps1 -UserId <USER_ID>
       ```
    2. Jika hasil dry-run sudah sesuai, jalankan eksekusi **instalasi baru saja**:
       ```powershell
       .\INSTALL_WINDOWS.ps1 -UserId <USER_ID> -Execute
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

- **Jalankan worker hanya satu kali:**
  Dari folder `bridge-v4`, jalankan perintah berikut **hanya satu kali** (pastikan hanya ada satu instance worker yang berjalan):
  ```powershell
  node host/gpt_worker.mjs
  ```
- **Menghentikan worker & memeriksa log:**
  - Untuk menghentikan worker dengan aman, tekan **`Ctrl+C`** di terminal tempat worker berjalan.
  - Pantau output log langsung di terminal worker untuk memverifikasi koneksi host, identitas runtime, kecocokan room, serta mendeteksi kendala.
- **Status Runtime & Persetujuan Manusia (*Human Approval*):**
  - Jika log menampilkan **`WAITING_RUNTIME_IDENTITY`**, artinya runtime **belum siap** dan sedang menunggu identitas runtime terhubung.
  - Sebelum eksekusi rencana, periksa konfirmasi **`PLAN_READY`** di terminal worker. `PLAN_READY` memerlukan **persetujuan manusia (*human approval*)** di chat yang sesuai (jika GPT Web tidak memiliki akses terminal, minta pengguna mengirimkan baris persetujuan aktual dari `PLAN_READY` yang muncul di terminal worker).

## 8. Pelaporan Akhir

Laporkan kepada pengguna bukti versi, hasil `npm.cmd test`, status koneksi host, identitas runtime, konfirmasi hanya satu worker yang berjalan, room yang cocok, serta kendala apa pun yang ditemukan. Rename room dilakukan secara manual setelah diskusi selesai. Uji ulang rencana pada *fixture* terisolasi sebelum menyatakan sistem siap, tanpa melakukan aksi live pada percakapan pengguna.
