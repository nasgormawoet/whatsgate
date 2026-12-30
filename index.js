const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Muat file .env jika tersedia (Node.js v20.12+ / v24 native) sebelum membaca env & auth-store
const envPath = path.join(__dirname, '.env');
if (typeof process.loadEnvFile === 'function' && fs.existsSync(envPath)) {
    process.loadEnvFile(envPath);
}

const express = require('express');
const cors = require('cors');
const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode');
const { Boom } = require('@hapi/boom');
const {
    AUTH_DB_PATH,
    initSqliteAuthState,
    removeSqliteAuthFiles
} = require('./auth-store');

function parsePort(rawPort, fallback = 3000) {
    const parsed = Number.parseInt(String(rawPort || ''), 10);
    return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

function getConfig(env = process.env) {
    return {
        host: (env.HOST || '').trim() || '127.0.0.1',
        port: parsePort(env.PORT, 3000),
        apiKey: (env.API_KEY || '').trim(),
        corsOrigin: (env.CORS_ORIGIN || '').trim(),
        defaultCountryCode: (env.DEFAULT_COUNTRY_CODE || '62').replace(/\D/g, '') || '62',
        logLevel: (env.LOG_LEVEL || '').trim() || 'silent'
    };
}

function secureEquals(a, b) {
    const hashA = crypto.createHash('sha256').update(String(a)).digest();
    const hashB = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function extractApiKeyFromRequest(req) {
    const headerKey = req.get('x-api-key');
    if (headerKey && headerKey.trim()) {
        return headerKey.trim();
    }

    const authHeader = req.get('authorization');
    if (authHeader) {
        const match = authHeader.match(/^Bearer\s+(.+)$/i);
        if (match && match[1].trim()) {
            return match[1].trim();
        }
    }

    return '';
}

function createApiKeyMiddleware(apiKey) {
    const expectedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!expectedKey) {
        return (req, res, next) => next();
    }

    return (req, res, next) => {
        const providedKey = extractApiKeyFromRequest(req);
        if (!providedKey || !secureEquals(providedKey, expectedKey)) {
            return res.status(401).json({
                status: 'error',
                message: 'Unauthorized: API key tidak valid'
            });
        }
        return next();
    };
}

function createCorsOptions(corsOriginRaw) {
    const allowedOrigins = String(corsOriginRaw || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);

    if (allowedOrigins.length === 0 || allowedOrigins.includes('*')) {
        return {};
    }

    return {
        origin(origin, callback) {
            // Izinkan request server-to-server (seperti Laravel Http client / curl) tanpa header Origin
            if (!origin || allowedOrigins.includes(origin)) {
                return callback(null, true);
            }
            const err = new Error('Origin tidak diizinkan oleh CORS');
            err.status = 403;
            return callback(err);
        }
    };
}

function formatWhatsAppJid(rawNumber, defaultCountryCode = '62') {
    if (typeof rawNumber !== 'string' && typeof rawNumber !== 'number') {
        return null;
    }

    const trimmed =
        typeof rawNumber === 'number'
            ? Number.isSafeInteger(rawNumber) && rawNumber > 0
                ? String(rawNumber)
                : ''
            : rawNumber.trim();

    if (!trimmed) {
        return null;
    }

    if (trimmed.includes('@')) {
        const atIndex = trimmed.indexOf('@');
        const localPart = trimmed.slice(0, atIndex);
        const domain = trimmed.slice(atIndex + 1).toLowerCase();

        if (domain === 's.whatsapp.net' && /^\d{7,15}$/.test(localPart)) {
            return `${localPart}@s.whatsapp.net`;
        }
        if (domain === 'g.us' && /^\d+(?:-\d+)?$/.test(localPart)) {
            return `${localPart}@g.us`;
        }
        if ((domain === 'lid' || domain === 'newsletter') && /^\d+$/.test(localPart)) {
            return `${localPart}@${domain}`;
        }
        return null;
    }

    // Tolak karakter alfabet atau simbol tak dikenal pada nomor telepon
    if (/[^\d+\-().\s]/.test(trimmed)) {
        return null;
    }

    let digits = trimmed.replace(/\D/g, '');
    const countryCode = String(defaultCountryCode || '').replace(/\D/g, '');

    if (digits.startsWith('00')) {
        digits = digits.slice(2);
    } else if (digits.startsWith('0') && countryCode) {
        digits = `${countryCode}${digits.slice(1)}`;
    }

    if (digits.length < 7 || digits.length > 15) {
        return null;
    }

    return `${digits}@s.whatsapp.net`;
}

function isWhatsAppReady(waState) {
    return waState.connectionStatus === 'open' && Boolean(waState.sock && waState.sock.user);
}

function createApp(waState, config = getConfig()) {
    const app = express();
    app.disable('x-powered-by');
    app.use(cors(createCorsOptions(config.corsOrigin)));
    app.use(express.json({ limit: '1mb' }));

    // Proteksi seluruh endpoint /api dengan API key (jika API_KEY diset)
    app.use('/api', createApiKeyMiddleware(config.apiKey));

    // ==========================================
    // ENDPOINT API UNTUK LARAVEL
    // ==========================================

    // 1. Endpoint untuk mendapatkan QR Code
    app.get('/api/qr', (req, res) => {
        if (waState.qrString) {
            // Jika QR tersedia, kirimkan image base64
            return res.json({ status: 'pending', qr: waState.qrString });
        }
        if (isWhatsAppReady(waState)) {
            // Jika koneksi open dan sock.user ada, berarti sudah berhasil login
            return res.json({ status: 'connected' });
        }
        // Sedang loading atau generate ulang
        return res.json({ status: 'loading', message: 'Sistem sedang menyiapkan QR Code...' });
    });

    // 2. Endpoint untuk mengirim pesan dari Controller Laravel
    app.post('/api/send', async (req, res) => {
        const { number, message } = req.body || {};

        if (!isWhatsAppReady(waState)) {
            return res.status(503).json({ status: 'error', message: 'WhatsApp belum terhubung' });
        }

        if (
            number === undefined ||
            number === null ||
            String(number).trim() === '' ||
            typeof message !== 'string' ||
            message.trim() === ''
        ) {
            return res.status(400).json({ status: 'error', message: 'Nomor dan pesan wajib diisi' });
        }

        const jid = formatWhatsAppJid(number, config.defaultCountryCode);
        if (!jid) {
            return res.status(400).json({ status: 'error', message: 'Format nomor WhatsApp tidak valid' });
        }

        try {
            await waState.sock.sendMessage(jid, { text: message });
            return res.json({ status: 'success', message: 'Pesan terkirim' });
        } catch (error) {
            return res.status(500).json({ status: 'error', error: error.toString() });
        }
    });

    // 3. Endpoint untuk logout sesi WhatsApp
    app.post('/api/logout', async (req, res) => {
        try {
            if (isWhatsAppReady(waState)) {
                // Memberi tahu server WhatsApp bahwa kita log out
                await waState.sock.logout();
                console.log('Berhasil logout via API/Web');
                return res.json({ status: 'success', message: 'Berhasil logout' });
                // Catatan: sock.logout() akan memicu event 'connection.update' dengan status close,
                // sehingga penghapusan database sesi SQLite dan pembuatan QR baru akan ditangani
                // otomatis oleh blok kode connection === 'close'.
            }
            return res.status(400).json({ status: 'error', message: 'WhatsApp belum terhubung' });
        } catch (error) {
            console.error('Error saat logout:', error);
            return res.status(500).json({ status: 'error', error: error.toString() });
        }
    });

    // Handler 404 JSON untuk endpoint yang tidak dikenal
    app.use((req, res) => {
        return res.status(404).json({ status: 'error', message: 'Endpoint tidak ditemukan' });
    });

    // Handler error global JSON (JSON rusak, payload kebesaran, CORS, dll.)
    app.use((err, req, res, next) => {
        if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400)) {
            return res.status(400).json({ status: 'error', message: 'Payload JSON tidak valid' });
        }
        if (err?.type === 'entity.too.large') {
            return res.status(413).json({ status: 'error', message: 'Ukuran payload terlalu besar' });
        }
        if (err?.status === 403) {
            return res.status(403).json({ status: 'error', message: err.message });
        }
        console.error('Unhandled server error:', err);
        return res.status(500).json({ status: 'error', message: 'Terjadi kesalahan internal server' });
    });

    return app;
}

function createWhatsAppManager(config = getConfig()) {
    const waState = {
        sock: null,
        qrString: '', // Menyimpan QR sementara
        connectionStatus: 'close', // 'connecting' | 'open' | 'close'
        authClose: null,
        isConnecting: false,
        reconnectTimer: null
    };

    function clearReconnectTimer() {
        if (waState.reconnectTimer) {
            clearTimeout(waState.reconnectTimer);
            waState.reconnectTimer = null;
        }
    }

    function scheduleReconnect(delayMs) {
        clearReconnectTimer();
        waState.reconnectTimer = setTimeout(() => {
            waState.reconnectTimer = null;
            connectToWhatsApp();
        }, delayMs);
    }

    function closeAuthStore() {
        if (waState.authClose) {
            try {
                waState.authClose();
            } catch (error) {
                console.error('Gagal menutup database SQLite sesi:', error);
            } finally {
                waState.authClose = null;
            }
        }
    }

    function detachSocketListeners(socket) {
        if (!socket?.ev) {
            return;
        }
        socket.ev.removeAllListeners('creds.update');
        socket.ev.removeAllListeners('connection.update');
    }

    async function connectToWhatsApp() {
        if (waState.isConnecting) {
            return;
        }

        waState.isConnecting = true;
        waState.connectionStatus = 'connecting';
        clearReconnectTimer();

        try {
            detachSocketListeners(waState.sock);
            waState.sock = null;
            closeAuthStore();

            const { state, saveCreds, close } = await initSqliteAuthState();
            waState.authClose = close;

            const { version, isLatest } = await fetchLatestWaWebVersion().then((res) =>
                res.isLatest ? res : fetchLatestBaileysVersion()
            );

            console.log(`Menggunakan WA v${version.join('.')}, isLatest: ${isLatest}`);

            const currentSock = makeWASocket({
                version,
                auth: state,
                logger: pino({ level: config.logLevel }),
                browser: ['API Laravel', 'Chrome', '1.0.0']
            });
            waState.sock = currentSock;

            currentSock.ev.on('creds.update', saveCreds);

            currentSock.ev.on('connection.update', async (update) => {
                // Abaikan event dari socket lama yang sudah digantikan
                if (waState.sock && waState.sock !== currentSock) {
                    return;
                }

                const { connection, lastDisconnect, qr } = update;

                if (qr) {
                    waState.qrString = await qrcode.toDataURL(qr);
                    console.log('QR Code siap di-scan via web Laravel atau di /api/qr ...');
                }

                if (connection === 'close') {
                    const statusCode = new Boom(lastDisconnect?.error).output?.statusCode;
                    const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                    console.log('Koneksi terputus. Kode Status:', statusCode);

                    waState.connectionStatus = 'close';
                    detachSocketListeners(currentSock);
                    waState.sock = null;
                    closeAuthStore();

                    if (shouldReconnect) {
                        waState.qrString = '';
                        console.log('Mencoba menghubungkan kembali...');
                        scheduleReconnect(3000);
                    } else {
                        console.log('Perangkat telah di-logout dari WhatsApp!');
                        console.log('Menghapus database sesi SQLite dan menginisialisasi ulang...');

                        // Hapus file database SQLite sesi (termasuk WAL/SHM) secara otomatis
                        removeSqliteAuthFiles(AUTH_DB_PATH);

                        waState.qrString = '';

                        // Tunggu 2 detik, lalu jalankan ulang koneksi untuk memunculkan QR baru
                        scheduleReconnect(2000);
                    }
                } else if (connection === 'open') {
                    waState.connectionStatus = 'open';
                    waState.qrString = ''; // Reset QR karena sudah terhubung
                    console.log('WhatsApp terhubung!');
                }
            });
        } catch (error) {
            waState.connectionStatus = 'close';
            detachSocketListeners(waState.sock);
            waState.sock = null;
            closeAuthStore();
            console.error('Gagal menginisialisasi koneksi WhatsApp:', error);
            scheduleReconnect(5000);
        } finally {
            waState.isConnecting = false;
        }
    }

    function shutdown() {
        clearReconnectTimer();
        detachSocketListeners(waState.sock);
        waState.sock = null;
        waState.connectionStatus = 'close';
        closeAuthStore();
    }

    return {
        waState,
        connectToWhatsApp,
        shutdown
    };
}

function startServer() {
    const config = getConfig();

    if (!config.apiKey) {
        console.warn('[PERINGATAN] API_KEY belum diset. Semua endpoint /api berjalan tanpa autentikasi! Set API_KEY di file .env.');
    }
    if (!config.corsOrigin) {
        console.warn('[PERINGATAN] CORS_ORIGIN belum diset. CORS mengizinkan semua origin (*). Set CORS_ORIGIN di file .env untuk produksi.');
    }

    const manager = createWhatsAppManager(config);
    const app = createApp(manager.waState, config);

    manager.connectToWhatsApp();

    const server = app.listen(config.port, config.host, () => {
        console.log(`Service WhatsApp berjalan di http://${config.host}:${config.port}`);
    });

    function handleShutdown() {
        manager.shutdown();
        server.closeIdleConnections?.();
        server.close(() => {
            process.exit(0);
        });
    }

    process.once('SIGINT', handleShutdown);
    process.once('SIGTERM', handleShutdown);

    return { app, server, manager, config };
}

if (require.main === module) {
    startServer();
}

module.exports = {
    getConfig,
    formatWhatsAppJid,
    createApiKeyMiddleware,
    createCorsOptions,
    createApp,
    createWhatsAppManager,
    startServer
};
