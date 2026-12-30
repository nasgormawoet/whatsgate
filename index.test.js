const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { useMultiFileAuthState } = require('@whiskeysockets/baileys');

const { formatWhatsAppJid, createApp } = require('./index');
const {
    initSqliteAuthState,
    migrateLegacyAuthIfNeeded,
    removeSqliteAuthFiles
} = require('./auth-store');

async function startTestServer(waState, config) {
    const app = createApp(waState, {
        host: '127.0.0.1',
        port: 0,
        apiKey: '',
        corsOrigin: '',
        defaultCountryCode: '62',
        logLevel: 'silent',
        ...config
    });

    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    return {
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
            new Promise((resolve, reject) => {
                server.closeIdleConnections?.();
                server.close((err) => (err ? reject(err) : resolve()));
            })
    };
}

describe('formatWhatsAppJid', () => {
    it('menormalisasi nomor lokal Indonesia, format internasional, dan angka JSON', () => {
        assert.equal(formatWhatsAppJid('0812-3456-7890'), '6281234567890@s.whatsapp.net');
        assert.equal(formatWhatsAppJid('+62 812 3456 7890'), '6281234567890@s.whatsapp.net');
        assert.equal(formatWhatsAppJid('006281234567890'), '6281234567890@s.whatsapp.net');
        assert.equal(formatWhatsAppJid(6281234567890), '6281234567890@s.whatsapp.net');
    });

    it('mempertahankan JID WhatsApp yang valid (PN, grup, LID, newsletter)', () => {
        assert.equal(
            formatWhatsAppJid('6281234567890@s.whatsapp.net'),
            '6281234567890@s.whatsapp.net'
        );
        assert.equal(
            formatWhatsAppJid('120363012345678901@g.us'),
            '120363012345678901@g.us'
        );
        assert.equal(
            formatWhatsAppJid('628123456789-1600000000@g.us'),
            '628123456789-1600000000@g.us'
        );
        assert.equal(formatWhatsAppJid('232774913003641@lid'), '232774913003641@lid');
        assert.equal(
            formatWhatsAppJid('120363123456789@newsletter'),
            '120363123456789@newsletter'
        );
    });

    it('menolak input nomor atau JID yang tidak valid', () => {
        assert.equal(formatWhatsAppJid(''), null);
        assert.equal(formatWhatsAppJid('123'), null);
        assert.equal(formatWhatsAppJid('abc123456789'), null);
        assert.equal(formatWhatsAppJid('@s.whatsapp.net'), null);
        assert.equal(formatWhatsAppJid('628123456789@evil.com'), null);
        assert.equal(formatWhatsAppJid({}), null);
        assert.equal(formatWhatsAppJid(123.45), null);
        assert.equal(formatWhatsAppJid(-628123456789), null);
    });
});

describe('HTTP API endpoints, auth, CORS, dan error handling', () => {
    let sentMessages;
    let logoutCalls;
    let waState;

    beforeEach(() => {
        sentMessages = [];
        logoutCalls = 0;
        waState = {
            sock: {
                user: { id: '628111111111@s.whatsapp.net' },
                async sendMessage(jid, content) {
                    sentMessages.push({ jid, content });
                },
                async logout() {
                    logoutCalls++;
                }
            },
            qrString: '',
            connectionStatus: 'open'
        };
    });

    it('memproteksi /api dengan x-api-key dan Bearer token, serta mengizinkan preflight OPTIONS', async () => {
        const srv = await startTestServer(waState, {
            apiKey: 'rahasia-123',
            corsOrigin: 'http://localhost:8000'
        });

        try {
            // Tanpa API key -> 401
            const resNoKey = await fetch(`${srv.baseUrl}/api/qr`);
            assert.equal(resNoKey.status, 401);
            assert.equal(resNoKey.headers.get('x-powered-by'), null);

            // API key salah -> 401
            const resWrong = await fetch(`${srv.baseUrl}/api/qr`, {
                headers: { 'x-api-key': 'salah' }
            });
            assert.equal(resWrong.status, 401);

            // API key benar via x-api-key -> 200
            const resOkHeader = await fetch(`${srv.baseUrl}/api/qr`, {
                headers: { 'x-api-key': 'rahasia-123' }
            });
            assert.equal(resOkHeader.status, 200);
            assert.deepEqual(await resOkHeader.json(), { status: 'connected' });

            // API key benar via Authorization: Bearer -> 200
            const resOkBearer = await fetch(`${srv.baseUrl}/api/qr`, {
                headers: { Authorization: 'Bearer rahasia-123' }
            });
            assert.equal(resOkBearer.status, 200);

            // Preflight OPTIONS dari origin yang diizinkan -> 204
            const resPreflight = await fetch(`${srv.baseUrl}/api/send`, {
                method: 'OPTIONS',
                headers: {
                    Origin: 'http://localhost:8000',
                    'Access-Control-Request-Method': 'POST',
                    'Access-Control-Request-Headers': 'content-type,x-api-key'
                }
            });
            assert.equal(resPreflight.status, 204);
            assert.equal(
                resPreflight.headers.get('access-control-allow-origin'),
                'http://localhost:8000'
            );

            // Origin browser yang tidak diizinkan -> 403 JSON
            const resBadOrigin = await fetch(`${srv.baseUrl}/api/qr`, {
                headers: {
                    Origin: 'https://evil.example',
                    'x-api-key': 'rahasia-123'
                }
            });
            assert.equal(resBadOrigin.status, 403);
            const badOriginBody = await resBadOrigin.json();
            assert.equal(badOriginBody.status, 'error');
        } finally {
            await srv.close();
        }
    });

    it('menangani status QR dengan benar termasuk saat connectionStatus belum open', async () => {
        const srv = await startTestServer(waState);
        try {
            // QR pending
            waState.qrString = 'data:image/png;base64,abc';
            waState.connectionStatus = 'connecting';
            let res = await fetch(`${srv.baseUrl}/api/qr`);
            assert.deepEqual(await res.json(), {
                status: 'pending',
                qr: 'data:image/png;base64,abc'
            });

            // Stale sock.user tetapi connectionStatus === 'close' -> harus loading, bukan connected
            waState.qrString = '';
            waState.connectionStatus = 'close';
            res = await fetch(`${srv.baseUrl}/api/qr`);
            const loadingBody = await res.json();
            assert.equal(loadingBody.status, 'loading');

            // Connected penuh
            waState.connectionStatus = 'open';
            res = await fetch(`${srv.baseUrl}/api/qr`);
            assert.deepEqual(await res.json(), { status: 'connected' });
        } finally {
            await srv.close();
        }
    });

    it('memvalidasi & mengirim pesan di POST /api/send serta menangani logout', async () => {
        const srv = await startTestServer(waState);
        try {
            // Nomor lokal Indonesia -> dinormalisasi ke 62...@s.whatsapp.net
            let res = await fetch(`${srv.baseUrl}/api/send`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ number: '0812-3456-7890', message: 'Halo tes' })
            });
            assert.equal(res.status, 200);
            assert.deepEqual(sentMessages[0], {
                jid: '6281234567890@s.whatsapp.net',
                content: { text: 'Halo tes' }
            });

            // Nomor bertipe angka JSON tidak menyebabkan TypeError
            res = await fetch(`${srv.baseUrl}/api/send`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ number: 6281234567890, message: 'Angka' })
            });
            assert.equal(res.status, 200);
            assert.equal(sentMessages[1].jid, '6281234567890@s.whatsapp.net');

            // Nomor tidak valid -> 400
            res = await fetch(`${srv.baseUrl}/api/send`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ number: 'invalid-phone', message: 'Halo' })
            });
            assert.equal(res.status, 400);

            // Pesan kosong -> 400
            res = await fetch(`${srv.baseUrl}/api/send`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ number: '081234567890', message: '   ' })
            });
            assert.equal(res.status, 400);

            // Payload JSON rusak -> 400 JSON (bukan HTML)
            res = await fetch(`${srv.baseUrl}/api/send`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{"broken": '
            });
            assert.equal(res.status, 400);
            assert.equal((await res.json()).status, 'error');

            // Route tidak dikenal -> 404 JSON
            res = await fetch(`${srv.baseUrl}/api/tidak-ada`);
            assert.equal(res.status, 404);
            assert.equal((await res.json()).status, 'error');

            // Logout saat terhubung -> 200
            res = await fetch(`${srv.baseUrl}/api/logout`, { method: 'POST' });
            assert.equal(res.status, 200);
            assert.equal(logoutCalls, 1);

            // Send & logout saat terputus -> 503 dan 400
            waState.connectionStatus = 'close';
            res = await fetch(`${srv.baseUrl}/api/send`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ number: '081234567890', message: 'Tes' })
            });
            assert.equal(res.status, 503);

            res = await fetch(`${srv.baseUrl}/api/logout`, { method: 'POST' });
            assert.equal(res.status, 400);
        } finally {
            await srv.close();
        }
    });
});

describe('auth-store SQLite & migrasi JSON', () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsgate-test-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('memigrasikan sesi JSON ke SQLite, mem-backup folder lama, dan membersihkan file saat logout', async () => {
        const legacyDir = path.join(tmpDir, 'auth_info_baileys');
        const backupDir = path.join(tmpDir, 'auth_info_baileys.migrated');
        const dbPath = path.join(tmpDir, 'auth_info_baileys.sqlite');

        // Buat sesi JSON simulasi
        const legacy = await useMultiFileAuthState(legacyDir);
        const origRegId = legacy.state.creds.registrationId;
        await legacy.saveCreds();
        await legacy.state.keys.set({
            'pre-key': {
                '10': { private: Buffer.from('priv10'), public: Buffer.from('pub10') }
            }
        });

        // Jalankan migrasi
        const mig = await migrateLegacyAuthIfNeeded({ dbPath, legacyDir, backupDir });
        assert.equal(mig.migrated, true);
        assert.equal(mig.totalKeys, 1);
        assert.equal(fs.existsSync(legacyDir), false);
        assert.equal(fs.existsSync(backupDir), true);

        // Buka via initSqliteAuthState & verifikasi data
        const sqlite = await initSqliteAuthState({ dbPath, legacyDir, backupDir });
        assert.equal(sqlite.state.creds.registrationId, origRegId);
        const got = await sqlite.state.keys.get('pre-key', ['10']);
        assert.equal(Buffer.isBuffer(got['10']?.private), true);
        sqlite.close();

        // Hapus file SQLite (simulasi logout)
        removeSqliteAuthFiles(dbPath);
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
            assert.equal(fs.existsSync(`${dbPath}${suffix}`), false);
        }
    });
});
