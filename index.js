const express = require('express');
const cors = require('cors');
const fs = require('fs');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode');
const { Boom } = require('@hapi/boom');

const app = express();
app.use(cors()); // Mengizinkan request dari Laravel
app.use(express.json());

let sock;
let qrString = ''; // Menyimpan QR sementara

async function connectToWhatsApp() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
        const { version, isLatest } = await fetchLatestWaWebVersion().then((res) =>
            res.isLatest ? res : fetchLatestBaileysVersion()
        );

        console.log(`Menggunakan WA v${version.join('.')}, isLatest: ${isLatest}`);

        sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['API Laravel', 'Chrome', '1.0.0']
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                qrString = await qrcode.toDataURL(qr);
                console.log('QR Code siap di-scan via web Laravel atau di /api/qr ...');
            }

            if (connection === 'close') {
                const statusCode = new Boom(lastDisconnect?.error).output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                console.log('Koneksi terputus. Kode Status:', statusCode);

                if (shouldReconnect) {
                    qrString = '';
                    console.log('Mencoba menghubungkan kembali...');
                    setTimeout(connectToWhatsApp, 3000);
                } else {
                    console.log('Perangkat telah di-logout dari WhatsApp!');
                    console.log('Menghapus folder sesi dan menginisialisasi ulang...');

                    // Hapus folder sesi secara otomatis
                    if (fs.existsSync('auth_info_baileys')) {
                        fs.rmSync('auth_info_baileys', { recursive: true, force: true });
                    }

                    qrString = '';

                    // Tunggu 2 detik, lalu jalankan ulang koneksi untuk memunculkan QR baru
                    setTimeout(connectToWhatsApp, 2000);
                }
            } else if (connection === 'open') {
                console.log('WhatsApp terhubung!');
                qrString = ''; // Reset QR karena sudah terhubung
            }
        });
    } catch (error) {
        console.error('Gagal menginisialisasi koneksi WhatsApp:', error);
        setTimeout(connectToWhatsApp, 5000);
    }
}

// Mulai koneksi WhatsApp
connectToWhatsApp();

// ==========================================
// ENDPOINT API UNTUK LARAVEL (YANG SEBELUMNYA HILANG)
// ==========================================

// 1. Endpoint untuk mendapatkan QR Code
app.get('/api/qr', (req, res) => {
    if (qrString) {
        // Jika QR tersedia, kirimkan image base64
        res.json({ status: 'pending', qr: qrString });
    } else if (sock && sock.user) {
        // Jika sock.user ada, berarti sudah berhasil login
        res.json({ status: 'connected' });
    } else {
        // Sedang loading atau generate ulang
        res.json({ status: 'loading', message: 'Sistem sedang menyiapkan QR Code...' });
    }
});

// 2. Endpoint untuk mengirim pesan dari Controller Laravel
app.post('/api/send', async (req, res) => {
    const { number, message } = req.body || {};

    if (!sock || !sock.user) {
        return res.status(500).json({ status: 'error', message: 'WhatsApp belum terhubung' });
    }

    if (!number || !message) {
        return res.status(400).json({ status: 'error', message: 'Nomor dan pesan wajib diisi' });
    }

    try {
        // Format nomor HP agar sesuai standar WhatsApp (harus ada @s.whatsapp.net)
        const jid = number.includes('@s.whatsapp.net') ? number : `${number}@s.whatsapp.net`;
        await sock.sendMessage(jid, { text: message });

        res.json({ status: 'success', message: 'Pesan terkirim' });
    } catch (error) {
        res.status(500).json({ status: 'error', error: error.toString() });
    }
});

app.listen(3000, () => {
    console.log('Service WhatsApp berjalan di port 3000');
});

app.post('/api/logout', async (req, res) => {
    try {
        if (sock && sock.user) {
            // Memberi tahu server WhatsApp bahwa kita log out
            await sock.logout();
            console.log('Berhasil logout via API/Web');
            res.json({ status: 'success', message: 'Berhasil logout' });
            // Catatan: sock.logout() akan memicu event 'connection.update' dengan status close,
            // sehingga penghapusan folder dan pembuatan QR baru akan ditangani otomatis
            // oleh blok kode connection === 'close' di atas.
        } else {
            res.status(400).json({ status: 'error', message: 'WhatsApp belum terhubung' });
        }
    } catch (error) {
        console.error('Error saat logout:', error);
        res.status(500).json({ status: 'error', error: error.toString() });
    }
});