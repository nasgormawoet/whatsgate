const fs = require('fs');
const path = require('path');
const {
    useSqliteAuthState,
    useMultiFileAuthState,
    migrateAuthState
} = require('@whiskeysockets/baileys');

function resolveAuthDbPath(rawPath = process.env.AUTH_DB_PATH) {
    const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!trimmed) {
        return path.join(__dirname, 'auth_info_baileys.sqlite');
    }
    if (trimmed === ':memory:') {
        return ':memory:';
    }
    return path.resolve(__dirname, trimmed);
}

const AUTH_DB_PATH = resolveAuthDbPath();
const LEGACY_AUTH_DIR = path.join(__dirname, 'auth_info_baileys');
const LEGACY_BACKUP_DIR = path.join(__dirname, 'auth_info_baileys.migrated');

function removeSqliteAuthFiles(dbPath = AUTH_DB_PATH) {
    if (dbPath === ':memory:') {
        return;
    }
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const filePath = `${dbPath}${suffix}`;
        if (fs.existsSync(filePath)) {
            fs.rmSync(filePath, { force: true });
        }
    }
}

async function migrateLegacyAuthIfNeeded({
    dbPath = AUTH_DB_PATH,
    legacyDir = LEGACY_AUTH_DIR,
    backupDir = LEGACY_BACKUP_DIR
} = {}) {
    const legacyCredsPath = path.join(legacyDir, 'creds.json');
    if (dbPath === ':memory:' || fs.existsSync(dbPath) || !fs.existsSync(legacyCredsPath)) {
        return { migrated: false };
    }

    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    console.log('Folder sesi JSON lama terdeteksi. Memulai migrasi ke SQLite...');

    const { state: legacyState } = await useMultiFileAuthState(legacyDir);
    const sqliteAuth = await useSqliteAuthState({ dbPath });
    let result;

    try {
        result = await migrateAuthState({
            from: legacyState,
            to: sqliteAuth.state,
            verify: true
        });
        await sqliteAuth.saveCreds();

        if (!result.verified || result.warnings.length > 0) {
            throw new Error(
                `Verifikasi migrasi SQLite gagal: ${result.warnings.join('; ') || 'verified=false'}`
            );
        }
    } catch (error) {
        sqliteAuth.close();
        removeSqliteAuthFiles(dbPath);
        throw error;
    }

    sqliteAuth.close();

    // Pindahkan folder JSON lama agar tidak dimigrasi ulang setelah logout
    const backupPath = fs.existsSync(backupDir) ? `${backupDir}-${Date.now()}` : backupDir;
    fs.renameSync(legacyDir, backupPath);

    const totalKeys = Object.values(result.counts).reduce((sum, count) => sum + (count || 0), 0);
    console.log(
        `Migrasi sesi ke SQLite selesai (${totalKeys} key + creds terverifikasi). ` +
            `Backup folder JSON lama: ${path.basename(backupPath)}`
    );

    return {
        migrated: true,
        backupPath,
        counts: result.counts,
        totalKeys
    };
}

async function initSqliteAuthState(options = {}) {
    const dbPath = options.dbPath || AUTH_DB_PATH;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    await migrateLegacyAuthIfNeeded({ ...options, dbPath });
    return useSqliteAuthState({ dbPath });
}

module.exports = {
    AUTH_DB_PATH,
    LEGACY_AUTH_DIR,
    LEGACY_BACKUP_DIR,
    removeSqliteAuthFiles,
    migrateLegacyAuthIfNeeded,
    initSqliteAuthState
};
