const express = require('express');
const path = require('path');
const app = express();
__path = process.cwd()
const bodyParser = require("body-parser");
const PORT = process.env.PORT || 5000;
const { 
  qrRoute,
  pairRoute
} = require('./routes');
require('events').EventEmitter.defaultMaxListeners = 2000;

// Baileys 6.7.x can reject an internal retry-message operation when WhatsApp
// returns bad-request from assertSessions(). Keep that isolated failure from
// terminating the whole session-generator process; log other rejections too.
process.on('unhandledRejection', (reason) => {
  const message = reason?.message || String(reason);
  const stack = reason?.stack || '';
  if (message === 'bad-request' && /sendRetryRequest|assertSessions/.test(stack)) {
    console.error('[Baileys] WhatsApp rejected an internal message retry (bad-request). The session server will remain online; this does not confirm pairing success.');
    return;
  }
  console.error('[Unhandled rejection]', reason);
});

app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));


app.use('/qr', qrRoute);
app.use('/code', pairRoute);

app.get('/pair', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pair.html'));
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});


app.get('/health', (req, res) => {
    res.json({
        status: 200,
        success: true,
        service: 'HAYMOSH-MDX Session',
        timestamp: new Date().toISOString()
    });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`
Deployment Successful!

 Prince-Session-Server Running on http://localhost:` + PORT)
})

module.exports = app
