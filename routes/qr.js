const { 
    princeId,
    removeFile
} = require('../mayel');
const QRCode = require('qrcode');
const crypto = require('crypto');
const pairRouter = require('./pair');
const sessionExports = pairRouter.sessionExports;
const SESSION_EXPORT_TTL_MS = 5 * 60 * 1000;
const express = require('express');
const path = require('path');
const fs = require('fs').promises;
const { serializeSessionDirectory } = require('../mayel/sessionPayload');
const { acquireAuthSession } = require('../mayel/sessionLimiter');
let router = express.Router();
const pino = require("pino");
const {
    default: princeConnect,
    useMultiFileAuthState,
    Browsers,
    delay,
    fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");
const sessionDir = path.join(__dirname, "session");
const qrCodes = new Map();

router.get('/image/:id', (req, res) => {
    const qr = qrCodes.get(req.params.id);
    if (!qr) return res.status(404).json({ error: 'QR code is not currently available.' });
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.json({ qr });
});

router.get('/', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    const releaseSlot = acquireAuthSession(req.ip);
    if (!releaseSlot) {
        res.set('Retry-After', '60');
        return res.status(429).send('Too many pairing attempts are active. Wait for one to finish, then try again.');
    }
    const retrievalId = crypto.randomBytes(24).toString('hex');
    const retrievalRecord = { status: 'pending', expiresAt: Date.now() + SESSION_EXPORT_TTL_MS };
    sessionExports.set(retrievalId, retrievalRecord);
    qrCodes.set(retrievalId, null);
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
                console.error('QR session cleanup error:', cleanupError?.message || cleanupError);
            } finally {
                qrCodes.delete(retrievalId);
                sessionCleanedUp = true;
                releaseSlot();
            }
        }
    }

    let reconnectCount = 0;
    let intentionalClose = false;
    let reconnecting = false;
    let sessionExported = false;

    async function PRINCE_QR_CODE() {
        const { version } = await fetchLatestBaileysVersion();
        await fs.mkdir(authPath, { recursive: true, mode: 0o700 });
        await fs.chmod(authPath, 0o700);
        const { state, saveCreds } = await useMultiFileAuthState(authPath);
        try {
            const Prince = princeConnect({
                version,
                auth: state,
                printQRInTerminal: false,
                logger: pino({ level: "silent" }),
                browser: Browsers.macOS("HAYWHY_APEX"),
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
                
                if (qr) {
                    try {
                    const qrImage = await QRCode.toDataURL(qr);
                    qrCodes.set(retrievalId, qrImage);
                    if (!responseSent && !res.headersSent) {
                        res.send(`
                            <!DOCTYPE html>
                            <html>
                            <head>
                                <title>HAYMOSH_MDX | QR CODE</title>
                                <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
                                <style>
                                    body {
                                        display: flex;
                                        justify-content: center;
                                        align-items: center;
                                        min-height: 100vh;
                                        margin: 0;
                                        background-color: #000;
                                        font-family: Arial, sans-serif;
                                        color: #fff;
                                        text-align: center;
                                        padding: 20px;
                                        box-sizing: border-box;
                                    }
                                    .container {
                                        width: 100%;
                                        max-width: 600px;
                                    }
                                    .qr-container {
                                        position: relative;
                                        margin: 20px auto;
                                        width: 300px;
                                        height: 300px;
                                        display: flex;
                                        justify-content: center;
                                        align-items: center;
                                    }
                                    .qr-code {
                                        width: 300px;
                                        height: 300px;
                                        padding: 10px;
                                        background: white;
                                        border-radius: 20px;
                                        box-shadow: 0 0 0 10px rgba(255,255,255,0.1),
                                                    0 0 0 20px rgba(255,255,255,0.05),
                                                    0 0 30px rgba(255,255,255,0.2);
                                    }
                                    .qr-code img {
                                        width: 100%;
                                        height: 100%;
                                    }
                                    h1 {
                                        color: #fff;
                                        margin: 0 0 15px 0;
                                        font-size: 28px;
                                        font-weight: 800;
                                        text-shadow: 0 0 10px rgba(255,255,255,0.3);
                                    }
                                    p {
                                        color: #ccc;
                                        margin: 20px 0;
                                        font-size: 16px;
                                    }
                                    .back-btn {
                                        display: inline-block;
                                        padding: 12px 25px;
                                        margin-top: 15px;
                                        background: linear-gradient(135deg, #6e48aa 0%, #9d50bb 100%);
                                        color: white;
                                        text-decoration: none;
                                        border-radius: 30px;
                                        font-weight: bold;
                                        border: none;
                                        cursor: pointer;
                                        transition: all 0.3s ease;
                                        box-shadow: 0 4px 15px rgba(0,0,0,0.2);
                                    }
                                    .back-btn:hover {
                                        transform: translateY(-2px);
                                        box-shadow: 0 6px 20px rgba(0,0,0,0.3);
                                    }
                                    .pulse {
                                        animation: pulse 2s infinite;
                                    }
                                    @keyframes pulse {
                                        0% {
                                            box-shadow: 0 0 0 0 rgba(255,255,255,0.4);
                                        }
                                        70% {
                                            box-shadow: 0 0 0 15px rgba(255,255,255,0);
                                        }
                                        100% {
                                            box-shadow: 0 0 0 0 rgba(255,255,255,0);
                                        }
                                    }
                                    @media (max-width: 480px) {
                                        .qr-container {
                                            width: 260px;
                                            height: 260px;
                                        }
                                        .qr-code {
                                            width: 220px;
                                            height: 220px;
                                        }
                                        h1 {
                                            font-size: 24px;
                                        }
                                    }
                                </style>
                            </head>
                            <body>
                                <div class="container">
                                    <h1>HAYWHY_MDX QR CODE</h1>
                                    <div class="qr-container">
                                        <div class="qr-code pulse">
                                            <img id="qr-image" src="${qrImage}" alt="QR Code"/>
                                        </div>
                                    </div>
                                    <p>Scan this QR code with your phone to connect</p>
                                    <p id="session-status">Waiting for WhatsApp connection…</p>
                                    <textarea id="session-token" readonly style="display:none;width:100%;min-height:120px;"></textarea>
                                    <button id="copy-session" class="back-btn" style="display:none">COPY SESSION ID</button>
                                    <script>
                                      const retrievalId = '${retrievalId}';
                                      const statusEl = document.getElementById('session-status');
                                      const tokenEl = document.getElementById('session-token');
                                      const copyBtn = document.getElementById('copy-session');
                                      const qrImage = document.getElementById('qr-image');
                                      let polls = 0;
                                      const refreshQr = async () => {
                                        try {
                                          const r = await fetch('/qr/image/' + retrievalId, { cache: 'no-store' });
                                          if (r.ok) { const data = await r.json(); if (data.qr) qrImage.src = data.qr; }
                                        } catch (_) {}
                                        if (!tokenEl.value) setTimeout(refreshQr, 10000);
                                      };
                                      const poll = async () => {
                                        try {
                                          const r = await fetch('/code/session/' + retrievalId, { cache: 'no-store' });
                                          const data = await r.json();
                                          if (r.status === 202 && polls++ < 200) return setTimeout(poll, 1500);
                                          if ((r.status >= 500 || r.status === 429) && polls++ < 200) return setTimeout(poll, 2000);
                                          if (r.ok && data.sessionToken) {
                                            tokenEl.value = data.sessionToken; tokenEl.style.display = 'block';
                                            copyBtn.style.display = 'inline-block';
                                            statusEl.textContent = 'Session ID ready. Copy it into your bot host SESSION_ID.';
                                          } else { statusEl.textContent = data.error || 'Session generation failed. Generate a new QR session.'; }
                                        } catch (_) {
                                          if (polls++ < 200) return setTimeout(poll, 2000);
                                          statusEl.textContent = 'Unable to retrieve session. Refresh and try again.';
                                        }
                                      };
                                      copyBtn.addEventListener('click', async () => {
                                        try { await navigator.clipboard.writeText(tokenEl.value); statusEl.textContent = 'Session ID copied. Paste it into your bot host SESSION_ID.'; }
                                        catch (_) { tokenEl.select(); document.execCommand('copy'); statusEl.textContent = 'Copy the selected session ID and paste it into SESSION_ID.'; }
                                      });
                                      poll();
                                      refreshQr();
                                    </script>
                                    <a href="./" class="back-btn">Back</a>
                                </div>
                                <script>
                                    document.querySelector('.back-btn').addEventListener('mousedown', function(e) {
                                        this.style.transform = 'translateY(1px)';
                                        this.style.boxShadow = '0 2px 10px rgba(0,0,0,0.2)';
                                    });
                                    document.querySelector('.back-btn').addEventListener('mouseup', function(e) {
                                        this.style.transform = 'translateY(-2px)';
                                        this.style.boxShadow = '0 6px 20px rgba(0,0,0,0.3)';
                                    });
                                </script>
                            </body>
                            </html>
                        `);
                        responseSent = true;
                    }
                    } catch (qrError) {
                        console.error('QR rendering failed:', qrError?.message || qrError);
                        if (!res.headersSent) res.status(500).json({ error: 'Unable to render pairing QR code.' });
                        responseSent = true;
                        await cleanUpSession();
                    }
                }

                if (connection === "open") {
                    if (sessionExported) return;
                    sessionExported = true;
                    try {
                        await delay(10000);
                        await credsSaveQueue;
                        const sessionToken = await serializeSessionDirectory(authPath);
                        retrievalRecord.status = 'ready';
                        retrievalRecord.sessionToken = sessionToken;
                        await delay(1000);
                        intentionalClose = true;
                        try { await Prince.ws.close(); } catch (_) {}
                    } catch (sessionError) {
                        console.error("QR session processing failed:", sessionError?.message || sessionError);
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
                        console.log('QR reconnecting... attempt ' + reconnectCount + '/3');
                        await delay(10000);
                        reconnecting = false;
                        try {
                            await PRINCE_QR_CODE();
                        } catch (reconnectError) {
                            console.error('QR reconnect failed:', reconnectError?.message || reconnectError);
                            retrievalRecord.status = 'failed';
                            if (!responseSent && !res.headersSent) {
                                res.status(502).send('QR pairing service is temporarily unavailable.');
                                responseSent = true;
                            }
                            await cleanUpSession();
                        }
                    } else {
                        retrievalRecord.status = 'failed';
                        console.log('QR max reconnect attempts reached.');
                        if (!responseSent && !res.headersSent) {
                            res.status(500).json({ code: 'QR Service is Currently Unavailable' });
                            responseSent = true;
                        }
                        await cleanUpSession();
                    }
                }
            });
        } catch (err) {
            console.error("Main error:", err);
            retrievalRecord.status = 'failed';
            if (!responseSent) {
                res.status(500).json({ code: "QR Service is Currently Unavailable" });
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
                res.status(408).send('QR pairing session expired. Start a new request.');
                responseSent = true;
            }
            try { await activeSocket?.ws?.close(); } catch (_) {}
            await cleanUpSession();
        }, 180000);
        sessionTimeout.unref?.();
        await PRINCE_QR_CODE();
    } catch (finalError) {
        console.error("Final error:", finalError);
        retrievalRecord.status = 'failed';
        await cleanUpSession();
        if (!responseSent) {
            res.status(500).json({ code: "Service Error" });
        }
    }
});

module.exports = router;
