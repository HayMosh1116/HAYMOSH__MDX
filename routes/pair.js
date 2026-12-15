const { 
    princeId,
    removeFile,
} = require('../mayel');
const express = require('express');
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { serializeSessionDirectory } = require('../mayel/sessionPayload');
const { acquireAuthSession } = require('../mayel/sessionLimiter');
let router = express.Router();
const pino = require("pino");
const {
    default: princeConnect,
    useMultiFileAuthState,
    delay,
    downloadContentFromMessage, 
    generateWAMessageFromContent,
    normalizeMessageContent,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    Browsers
} = require("@whiskeysockets/baileys");

const sessionDir = path.join(__dirname, "session");
const sessionExports = new Map();
const SESSION_EXPORT_TTL_MS = 5 * 60 * 1000;

router.get('/session/:id', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    const record = sessionExports.get(req.params.id);
    if (!record || record.expiresAt <= Date.now()) {
        sessionExports.delete(req.params.id);
        return res.status(410).json({ error: 'Session retrieval expired. Generate a new session.' });
    }
    if (record.status === 'pending') return res.status(202).json({ status: 'pending' });
    if (record.status === 'failed') {
        sessionExports.delete(req.params.id);
        return res.status(500).json({ error: 'Session generation failed. Please generate a new session.' });
    }
    // Delete only after the token has been copied into the response payload.
    // A second poll then correctly receives 410 instead of an empty success.
    sessionExports.delete(req.params.id);
    return res.json({ sessionToken: record.sessionToken });
});

router.get('/', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    const num = typeof req.query.number === 'string' ? req.query.number.replace(/\D/g, '') : '';
    if (!/^\d{10,15}$/.test(num)) {
        return res.status(400).json({ error: 'Enter a valid phone number with country code (10–15 digits).' });
    }
    const releaseSlot = acquireAuthSession(req.ip);
    if (!releaseSlot) {
        res.set('Retry-After', '60');
        return res.status(429).json({ error: 'Too many pairing attempts are active. Wait for one to finish, then try again.' });
    }
    const retrievalId = crypto.randomBytes(24).toString('hex');
    const retrievalRecord = { status: 'pending', expiresAt: Date.now() + SESSION_EXPORT_TTL_MS };
    sessionExports.set(retrievalId, retrievalRecord);
    const retrievalExpiry = setTimeout(() => sessionExports.delete(retrievalId), SESSION_EXPORT_TTL_MS);
    retrievalExpiry.unref?.();

    const id = princeId();
    const authPath = path.join(sessionDir, id);
    let responseSent = false;
    let sessionCleanedUp = false;
    let sessionTimeout;
    let activeSocket;
    // Serialize credential writes and wait for them before removing the auth directory.
    let credsSaveQueue = Promise.resolve();

    async function cleanUpSession() {
        if (!sessionCleanedUp) {
            clearTimeout(sessionTimeout);
            if (activeSocket && !intentionalClose) {
                intentionalClose = true;
                try { await activeSocket.ws.close(); } catch (_) {}
            }
            // Closing the socket can trigger one final creds.update. Let every queued
            // write finish before deleting the directory it writes into.
            await credsSaveQueue.catch(() => {});
            try {
                await removeFile(authPath);
            } catch (cleanupError) {
                console.error("Cleanup error:", cleanupError);
            } finally {
                sessionCleanedUp = true;
                releaseSlot();
            }
        }
    }

    let reconnectCount = 0;
    let intentionalClose = false;
    let reconnecting = false;
    let sessionExported = false;
    let pairCodeRequested = false;
    const pairingRequestId = crypto.randomBytes(4).toString('hex');
    let socketAttempt = 0;

    async function PRINCE_PAIR_CODE() {
    pairCodeRequested = false;
    socketAttempt++;
    const currentSocketAttempt = socketAttempt;
    console.log(`[PAIR:${pairingRequestId}] Starting socket attempt ${currentSocketAttempt}; reconnect ${reconnectCount}/3`);
    const { version } = await fetchLatestBaileysVersion();
        await fs.mkdir(authPath, { recursive: true, mode: 0o700 });
        await fs.chmod(authPath, 0o700);
        const { state, saveCreds } = await useMultiFileAuthState(authPath);
        try {
            const Prince = princeConnect({
                version,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "fatal" }).child({ level: "fatal" })),
                },
                printQRInTerminal: false,
                logger: pino({ level: "fatal" }).child({ level: "fatal" }),
                // Use a recognised browser identity for the phone-number pairing handshake.
                browser: Browsers.macOS("HAYWHY_APEX"),
                syncFullHistory: false,
                generateHighQualityLinkPreview: true,
                shouldIgnoreJid: jid => !!jid?.endsWith('@g.us'),
                getMessage: async () => undefined,
                markOnlineOnConnect: true,
                connectTimeoutMs: 60000, 
                keepAliveIntervalMs: 30000
            });
            activeSocket = Prince;

            Prince.ev.on('creds.update', () => {
                credsSaveQueue = credsSaveQueue.then(async () => {
                    await fs.mkdir(authPath, { recursive: true, mode: 0o700 });
                    await saveCreds();
                }).catch((error) => {
                    console.error('[AUTH] Credential save failed:', error?.message || error);
                });
            });
            Prince.ev.on("connection.update", async (s) => {
                const { connection, lastDisconnect, qr } = s;
                if (connection || qr || lastDisconnect) {
                    const disconnectError = lastDisconnect?.error;
                    const disconnectCode = disconnectError?.output?.statusCode
                        ?? disconnectError?.data?.statusCode
                        ?? disconnectError?.statusCode
                        ?? null;
                    console.log(`[PAIR:${pairingRequestId}] Socket attempt ${currentSocketAttempt} update`, {
                        connection: connection || 'connecting',
                        qrReceived: Boolean(qr),
                        credentialsRegistered: Boolean(Prince.authState.creds.registered),
                        disconnectCode,
                        disconnectName: disconnectError?.name || null,
                        disconnectMessage: disconnectError?.message || null,
                        disconnectData: disconnectError?.data || null
                    });
                }

                // Ask for the phone-number pairing code only after Baileys signals
                // that the socket is ready. Do not supply a custom code: Baileys
                // generates a protocol-compatible code itself.
                if (qr && !Prince.authState.creds.registered && !pairCodeRequested && !intentionalClose) {
                    pairCodeRequested = true;
                    try {
                        // Give the WhatsApp WebSocket a moment to settle before
                        // starting the phone-number pairing handshake.
                        await delay(3000);
                        if (intentionalClose || sessionCleanedUp) return;
                        console.log(`[PAIR:${pairingRequestId}] Requesting phone-number pairing code on socket attempt ${currentSocketAttempt}`);
                        const code = await Prince.requestPairingCode(num);
                        console.log(`[PAIR:${pairingRequestId}] Pairing code generated successfully on socket attempt ${currentSocketAttempt}`);
                        if (!responseSent && !res.headersSent) {
                            res.json({ code, retrievalId });
                            responseSent = true;
                        }
                    } catch (pairCodeError) {
                        pairCodeRequested = false;
                        console.error('[PAIR] Pairing-code request failed:', pairCodeError?.message || pairCodeError);
                        retrievalRecord.status = 'failed';
                        if (!responseSent && !res.headersSent) {
                            res.status(502).json({ error: 'WhatsApp did not accept the pairing-code request. Please try again.' });
                            responseSent = true;
                        }
                        await cleanUpSession();
                    }
                }

                if (connection === "open") {
                    if (sessionExported) return;
                    sessionExported = true;
                    try {
                        // Let Baileys persist the latest credentials before exporting.
                        await delay(10000);
                        await credsSaveQueue;
                        const sessionToken = await serializeSessionDirectory(authPath);
                        retrievalRecord.status = 'ready';
                        retrievalRecord.sessionToken = sessionToken;
                        await delay(1000);
                        intentionalClose = true;
                        try { await Prince.ws.close(); } catch (_) {}
                    } catch (sessionError) {
                        console.error("Session processing failed:", sessionError?.message || sessionError);
                        retrievalRecord.status = 'failed';
                    } finally {
                        await cleanUpSession();
                    }

                } else if (connection === "close" && !intentionalClose) {
                    const closeCode = lastDisconnect?.error?.output?.statusCode;
                    if (closeCode === 401) {
                        retrievalRecord.status = 'failed';
                        if (!responseSent && !res.headersSent) {
                            res.status(502).json({ error: 'WhatsApp rejected this pairing attempt. Please try again.' });
                            responseSent = true;
                        }
                        await cleanUpSession();
                        return;
                    }
                    if (reconnecting) return;
                    if (reconnectCount < 3) {
                        reconnecting = true;
                        reconnectCount++;
                        console.log(`[PAIR:${pairingRequestId}] Reconnecting after socket attempt ${currentSocketAttempt}; retry ${reconnectCount}/3`);
                        await delay(5000);
                        reconnecting = false;
                        try {
                            await PRINCE_PAIR_CODE();
                        } catch (reconnectError) {
                            console.error('Pair reconnect failed:', reconnectError?.message || reconnectError);
                            retrievalRecord.status = 'failed';
                            if (!responseSent && !res.headersSent) {
                                res.status(502).json({ error: 'Pairing service is temporarily unavailable.' });
                                responseSent = true;
                            }
                            await cleanUpSession();
                        }
                    } else {
                        retrievalRecord.status = 'failed';
                        console.error(`[PAIR:${pairingRequestId}] Max reconnect attempts reached after socket attempt ${currentSocketAttempt}; giving up.`);
                        if (!responseSent && !res.headersSent) {
                            res.status(500).json({ code: 'Service is Currently Unavailable' });
                            responseSent = true;
                        }
                        await cleanUpSession();
                    }
                }
            });

            // Pairing-code request is triggered by the qr update below, not here.
            // Calling immediately after socket creation can race the WebSocket handshake.

        } catch (err) {
            console.error("Main error:", err);
            if (!responseSent && !res.headersSent) {
                res.status(500).json({ code: "Service is Currently Unavailable" });
                responseSent = true;
            }
            await cleanUpSession();
        }
    }

    try {
        sessionTimeout = setTimeout(async () => {
            retrievalRecord.status = 'failed';
            intentionalClose = true;
            if (!responseSent && !res.headersSent) {
                res.status(408).json({ error: 'Pairing session expired. Start a new request.' });
                responseSent = true;
            }
            try { await activeSocket?.ws?.close(); } catch (_) {}
            await cleanUpSession();
        }, 180000);
        sessionTimeout.unref?.();
        await PRINCE_PAIR_CODE();
    } catch (finalError) {
        console.error("Final error:", finalError);
        await cleanUpSession();
        if (!responseSent && !res.headersSent) {
            res.status(500).json({ code: "Service Error" });
        }
    }
});

router.sessionExports = sessionExports;
module.exports = router;
