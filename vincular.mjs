import pino from 'pino'
import * as baileysMod from 'baileys'

const pick = (k) => baileysMod[k] || (baileysMod.default && baileysMod.default[k])
const makeWASocket = typeof baileysMod.default === 'function' ? baileysMod.default : pick('makeWASocket')
const useMultiFileAuthState = pick('useMultiFileAuthState')
const fetchLatestBaileysVersion = pick('fetchLatestBaileysVersion')
const DisconnectReason = pick('DisconnectReason')
const Browsers = pick('Browsers')

const TELEFONO = (process.argv[2] || '').replace(/\D/g, '')
if (!TELEFONO) {
  console.error('Uso: node vincular.mjs 502XXXXXXXX')
  process.exit(1)
}

let pedido = false

async function conectar() {
  const { state, saveCreds } = await useMultiFileAuthState('./sesion')
  const { version } = await fetchLatestBaileysVersion()
  console.log('[WA] Protocolo:', version.join('.'), '| Número:', TELEFONO)

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    printQRInTerminal: false,
    syncFullHistory: false,
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
    if (qr && !state.creds.registered && !pedido) {
      pedido = true
      try {
        const codigo = await sock.requestPairingCode(TELEFONO)
        const fmt = codigo.match(/.{1,4}/g)?.join('-') || codigo
        console.log('\n>>> CÓDIGO NUEVO:', fmt, '<<<\n')
      } catch (e) {
        console.error('[WA] Error pidiendo código:', e.message)
      }
    }

    if (connection === 'open') {
      console.log('[WA] ¡VINCULADO CON ÉXITO! Ya puedes cerrar esto con Ctrl+C y correr node servidor.mjs')
    } else if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      console.log('[WA] Cierre con código:', code, lastDisconnect?.error?.message || '')
      if (code === DisconnectReason.restartRequired || code === 515) {
        console.log('[WA] Reinicio normal post-vinculación, reconectando...')
        setTimeout(conectar, 1000)
      } else if (code !== DisconnectReason.loggedOut) {
        setTimeout(conectar, 2000)
      }
    }
  })
}

conectar()
