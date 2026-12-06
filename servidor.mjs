import http from 'http'; http.createServer((req,res)=>{res.writeHead(200);res.end('Lux Bot activo')}).listen(process.env.PORT||10000);import { WebSocketServer } from 'ws'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { writeFile, unlink, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pino from 'pino'
import * as baileysMod from 'baileys'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROYECTO_DIR = resolve(__dirname, '..')
const ENTRADA_DIR = join(PROYECTO_DIR, 'entrada')
const SALIDA_DIR = join(PROYECTO_DIR, 'salida')
const SESION_DIR = join(__dirname, 'sesion')

const pick = (k) => baileysMod[k] || (baileysMod.default && baileysMod.default[k])
const makeWASocket = typeof baileysMod.default === 'function' ? baileysMod.default : pick('makeWASocket')
const useMultiFileAuthState = pick('useMultiFileAuthState')
const fetchLatestBaileysVersion = pick('fetchLatestBaileysVersion')
const DisconnectReason = pick('DisconnectReason')
const Browsers = pick('Browsers')
const proto = pick('proto')
const prepareWAMessageMedia = pick('prepareWAMessageMedia')
const downloadContentFromMessage = pick('downloadContentFromMessage')
const generateMessageIDV2 = pick('generateMessageIDV2') || pick('generateMessageID')
const jidNormalizedUser = pick('jidNormalizedUser')

// Configuración por variables de entorno (ideal para VPS y Termux)
const PUERTO = Number(process.env.PORT || 9100)
const TELEFONO = (process.argv[2] || process.env.WA_PHONE || '').replace(/\D/g, '')
const SOLO_YO = (process.env.SOLO_YO || 'no').toLowerCase() === 'si'
const AUTO_CHAT_PERSONAL = (process.env.AUTO_CHAT_PERSONAL || 'si').toLowerCase() !== 'no'
const LUX_PACK = process.env.LUX_PACK || 'Lux Sound Stickers'
const LUX_AUTOR = process.env.LUX_AUTOR || 'CARC3LT'
const MAX_VIDEO_SEG = Number(process.env.MAX_VIDEO_SEG || 60)
const ESPERA_MS = 2 * 60 * 1000

function resolverLuxBin() {
  if (process.env.LUX_BIN) return process.env.LUX_BIN
  const cargoBin = join(homedir(), '.cargo', 'bin', 'lux')
  if (existsSync(cargoBin)) return cargoBin
  return 'lux'
}

const LUX_BIN = resolverLuxBin()
const trabajos = new Map()
const pendientes = new Map()
const idsEnviados = new Set()

function registrarEnviado(id) {
  if (!id) return
  idsEnviados.add(id)
  if (idsEnviados.size > 300) {
    const primero = idsEnviados.values().next().value
    idsEnviados.delete(primero)
  }
}

const clavePendiente = (chat, persona) =>
  `${chat}|${String(persona || '').split('@')[0].split(':')[0]}`

function varint(n) {
  const out = []
  n = Number(n)
  while (n > 127) {
    out.push((n & 0x7f) | 0x80)
    n = Math.floor(n / 128)
  }
  out.push(n)
  return Buffer.from(out)
}

const campo = (num, bytes) =>
  Buffer.concat([varint(num * 8 + 2), varint(bytes.length), Buffer.from(bytes)])

let parcheado = false
function parchearEncode() {
  if (parcheado) return
  parcheado = true
  const orig = proto.Message.encode.bind(proto.Message)
  const comoWriter = (bytes) => ({ finish: () => new Uint8Array(bytes) })
  proto.Message.encode = function (m, w) {
    if (m && m.__crudo && !w) return comoWriter(m.__crudo)
    const dsm = m && m.deviceSentMessage
    if (!w && dsm && dsm.message && dsm.message.__crudo) {
      const resto = { ...m }
      delete resto.deviceSentMessage
      const base = Buffer.from(orig(resto).finish())
      const partes = []
      if (dsm.destinationJid) partes.push(campo(1, Buffer.from(String(dsm.destinationJid))))
      partes.push(campo(2, dsm.message.__crudo))
      if (dsm.phash) partes.push(campo(3, Buffer.from(String(dsm.phash))))
      return comoWriter(Buffer.concat([base, campo(31, Buffer.concat(partes))]))
    }
    return orig(m, w)
  }
}

// ---------------------------------------------------------------- Utilidades de mensajes WA
function unwrapMessage(m) {
  let cur = m
  while (cur) {
    if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message
    else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message
    else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message
    else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message
    else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message
    else break
  }
  return cur || null
}

function extraerTexto(content) {
  if (!content) return ''
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    ''
  ).trim()
}

function obtenerContextInfo(content) {
  if (!content) return null
  return (
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.audioMessage?.contextInfo ||
    content.stickerMessage?.contextInfo ||
    null
  )
}

function selectNodo(content) {
  if (!content) return null
  if (content.imageMessage) return { node: content.imageMessage, kind: 'image', ext: 'jpg' }
  if (content.videoMessage) {
    return {
      node: content.videoMessage,
      kind: 'video',
      ext: 'mp4',
      seconds: Number(content.videoMessage.seconds || 0),
      gifPlayback: !!content.videoMessage.gifPlayback,
    }
  }
  if (content.stickerMessage) {
    return {
      node: content.stickerMessage,
      kind: 'sticker',
      ext: 'webp',
      isAnimated: !!content.stickerMessage.isAnimated,
    }
  }
  return null
}

async function descargarNodo(node, kind) {
  const stream = await downloadContentFromMessage(node, kind)
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  if (!chunks.length) throw new Error('Archivo vacío al descargar de WhatsApp')
  return Buffer.concat(chunks)
}

function esChatPersonal(jid) {
  if (!sock?.user || !jid) return false
  const norm = jidNormalizedUser(jid)
  const miJid = sock.user.id ? jidNormalizedUser(sock.user.id) : ''
  const miLid = sock.user.lid ? jidNormalizedUser(sock.user.lid) : ''
  return norm === miJid || (miLid && norm === miLid)
}

async function responderTexto(jid, texto, quoted) {
  const sent = await sock.sendMessage(jid, { text: texto }, quoted ? { quoted } : undefined)
  registrarEnviado(sent?.key?.id)
}

// ---------------------------------------------------------------- Invocación del motor Lux
function ejecutarLux({ jobId, destino, mediaPath, audioPath = '', animado = false, quotedMsg }) {
  trabajos.set(jobId, { destino, quotedMsg })
  return new Promise((resolvePromise) => {
    const proc = spawn(LUX_BIN, ['ejecutar', 'motor/principal.lux'], {
      cwd: PROYECTO_DIR,
      env: {
        ...process.env,
        LUX_JOB_ID: jobId,
        LUX_DESTINO: destino,
        LUX_MEDIA: mediaPath,
        LUX_AUDIO: audioPath,
        LUX_ANIMADO: animado ? 'si' : 'no',
        LUX_PACK,
        LUX_AUTOR,
      },
    })

    let salida = ''
    proc.stdout.on('data', (d) => { salida += d.toString() })
    proc.stderr.on('data', (d) => { salida += d.toString() })

    proc.on('error', (err) => {
      trabajos.delete(jobId)
      resolvePromise({ ok: false, sinSonido: false, salida: err.message })
    })

    proc.on('close', (code) => {
      trabajos.delete(jobId)
      if (code === 0) {
        resolvePromise({ ok: true, sinSonido: false, salida })
      } else {
        resolvePromise({
          ok: false,
          sinSonido: salida.includes('SIN_SONIDO'),
          salida: salida.trim(),
        })
      }
    })
  })
}

async function limpiarArchivo(ruta) {
  if (!ruta) return
  try { await unlink(ruta) } catch {}
}

// Limpieza periódica de pendientes vencidos (importante en VPS 24/7)
setInterval(() => {
  const ahora = Date.now()
  for (const [k, p] of pendientes.entries()) {
    if (ahora - p.ts > ESPERA_MS) {
      pendientes.delete(k)
      limpiarArchivo(p.mediaPath)
    }
  }
}, 60_000)

// ---------------------------------------------------------------- Manejador de mensajes entrantes
async function procesarMensaje(msg) {
  if (!msg?.message || !msg.key?.remoteJid) return
  if (msg.key.remoteJid === 'status@broadcast') return
  if (idsEnviados.has(msg.key.id)) return
  if (SOLO_YO && !msg.key.fromMe) return

  const chatId = msg.key.remoteJid
  const persona = msg.key.participant || (msg.key.fromMe ? sock.user.id : chatId)
  const content = unwrapMessage(msg.message)
  if (!content) return

  const ctxInfo = obtenerContextInfo(content)
  const citado = unwrapMessage(ctxInfo?.quotedMessage)
  const texto = extraerTexto(content)
  const esComando = /^[.!/](s|stickersonido)(\s|$)/i.test(texto)

  // 1) Revisar si este usuario tiene una imagen/GIF/video mudo esperando audio
  const clave = clavePendiente(chatId, persona)
  const pend = pendientes.get(clave)
  if (pend) {
    if (Date.now() - pend.ts > ESPERA_MS) {
      pendientes.delete(clave)
      await limpiarArchivo(pend.mediaPath)
    } else if (content.audioMessage) {
      pendientes.delete(clave)
      const jobId = randomBytes(4).toString('hex')
      const audioPath = join(ENTRADA_DIR, `job_${jobId}_audio.ogg`)
      try {
        const audioBuf = await descargarNodo(content.audioMessage, 'audio')
        await writeFile(audioPath, audioBuf)
        const res = await ejecutarLux({
          jobId,
          destino: chatId,
          mediaPath: pend.mediaPath,
          audioPath,
          animado: pend.animado,
          quotedMsg: msg,
        })
        if (!res.ok) {
          console.error('[LUX] Error:', res.salida)
          await responderTexto(chatId, '❌ No pude armar el sticker con ese audio.', msg)
        }
      } catch (e) {
        console.error('[BOT] Error procesando audio pendiente:', e.message)
        await responderTexto(chatId, '❌ Error descargando o procesando el audio.', msg)
      } finally {
        await limpiarArchivo(pend.mediaPath)
        await limpiarArchivo(audioPath)
      }
      return
    }
  }

  // 2) Detectar comando (/s o .s) en cualquier chat, o video directo en tu chat "Tú"
  const propio = selectNodo(content)
  const esAutoPersonal =
    AUTO_CHAT_PERSONAL &&
    esChatPersonal(chatId) &&
    msg.key.fromMe &&
    propio?.kind === 'video' &&
    !propio.gifPlayback &&
    !esComando

  if (!esComando && !esAutoPersonal) return

  const nodo = propio || selectNodo(citado)
  if (!nodo) {
    if (esComando) {
      await responderTexto(
        chatId,
        '🔊 *Lux Stickers*\n\n• Responde a un *video* con */s* para convertirlo en sticker con sonido.\n• Responde a una *foto, GIF o sticker* con */s* y luego manda un audio o nota de voz (máx. 15 s).',
        msg,
      )
    }
    return
  }

  if (nodo.kind === 'video' && nodo.seconds > MAX_VIDEO_SEG) {
    await responderTexto(chatId, `🎞️ El video no debe superar ${MAX_VIDEO_SEG} s (Lux recorta hasta 15 s de animación y audio).`, msg)
    return
  }

  const jobId = randomBytes(4).toString('hex')
  const mediaPath = join(ENTRADA_DIR, `job_${jobId}.${nodo.ext}`)

  try {
    const buf = await descargarNodo(nodo.node, nodo.kind)
    await writeFile(mediaPath, buf)

    // Si es video con posible sonido, Lux decide directo
    if (nodo.kind === 'video' && !nodo.gifPlayback) {
      const res = await ejecutarLux({
        jobId,
        destino: chatId,
        mediaPath,
        animado: true,
        quotedMsg: msg,
      })

      if (res.ok) {
        await limpiarArchivo(mediaPath)
        return
      }

      if (res.sinSonido) {
        const anterior = pendientes.get(clave)
        if (anterior) await limpiarArchivo(anterior.mediaPath)
        pendientes.set(clave, { mediaPath, animado: true, ts: Date.now() })
        await responderTexto(chatId, '🔇 Ese video no tiene sonido. Manda un *audio o nota de voz* (máx. 15 s) en los próximos 2 minutos.', msg)
        return
      }

      await limpiarArchivo(mediaPath)
      console.error('[LUX] Error:', res.salida)
      await responderTexto(chatId, '❌ No pude procesar ese video.', msg)
      return
    }

    // Foto, GIF o sticker: guardar y pedir el audio
    const anterior = pendientes.get(clave)
    if (anterior) await limpiarArchivo(anterior.mediaPath)
    pendientes.set(clave, {
      mediaPath,
      animado: nodo.kind === 'video' || !!nodo.isAnimated,
      ts: Date.now(),
    })
    await responderTexto(chatId, '🎙️ ¡Listo! Ahora manda un *audio o nota de voz* (máx. 15 s) en los próximos 2 minutos.', msg)
  } catch (e) {
    await limpiarArchivo(mediaPath)
    console.error('[BOT] Error:', e.message)
    await responderTexto(chatId, '❌ No pude descargar el archivo. Si es muy antiguo, reenvíalo e intenta de nuevo.', msg)
  }
}

// ---------------------------------------------------------------- Conexión WhatsApp
let sock = null
let listo = false
let codigoSolicitado = false

async function iniciarWhatsApp() {
  await mkdir(ENTRADA_DIR, { recursive: true })
  await mkdir(SALIDA_DIR, { recursive: true })

  const { state, saveCreds } = await useMultiFileAuthState(SESION_DIR)
  const { version } = await fetchLatestBaileysVersion()

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    syncFullHistory: false,
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      procesarMensaje(msg).catch((e) => console.error('[BOT] Excepción:', e.message))
    }
  })

  sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
    if (qr && !state.creds.registered && !codigoSolicitado) {
      if (!TELEFONO) {
        console.error('No hay sesión guardada. Vincula primero con: node vincular.mjs 502XXXXXXXX')
        process.exit(1)
      }
      codigoSolicitado = true
      try {
        const codigo = await sock.requestPairingCode(TELEFONO)
        const fmt = codigo.match(/.{1,4}/g)?.join('-') || codigo
        console.log(`\n>>> CÓDIGO DE VINCULACIÓN WHATSAPP: ${fmt} <<<\n`)
      } catch (e) {
        console.error('[WA] Error pidiendo código:', e.message)
      }
    }

    if (connection === 'open') {
      listo = true
      const yo = jidNormalizedUser(sock.user.id)
      console.log(`[WA] Conectado como ${yo}`)
      console.log(`[LUX] Motor: ${LUX_BIN} | SOLO_YO=${SOLO_YO ? 'si' : 'no'} | AUTO_PERSONAL=${AUTO_CHAT_PERSONAL ? 'si' : 'no'}`)
      console.log(`[WS] Puente listo en ws://127.0.0.1:${PUERTO}`)
    } else if (connection === 'close') {
      listo = false
      const status = lastDisconnect?.error?.output?.statusCode
      if (status === DisconnectReason.loggedOut) {
        console.log('[WA] Sesión cerrada. Borra puente/sesion para vincular de nuevo.')
        process.exit(1)
      }
      console.log('[WA] Reconectando en 2 s...')
      setTimeout(iniciarWhatsApp, 2000)
    }
  })
}

// ---------------------------------------------------------------- Servidor WebSocket local (Lux)
const wss = new WebSocketServer({ host: '127.0.0.1', port: PUERTO })

wss.on('connection', (ws) => {
  let paso = 0
  let meta = null
  let webpBuf = null

  ws.on('message', async (data, isBinary) => {
    try {
      if (!listo || !sock) {
        ws.send(JSON.stringify({ ok: 'no', error: 'WhatsApp todavía no está conectado' }))
        return
      }

      if (paso === 0 && !isBinary) {
        meta = JSON.parse(data.toString('utf8'))
        paso = 1
        return
      }

      if (paso === 1 && isBinary) {
        webpBuf = Buffer.from(data)
        paso = 2
        return
      }

      if (paso === 2 && isBinary) {
        const oggBuf = Buffer.from(data)
        const seg = Math.max(1, Math.min(15, Number(meta.seg || 1)))
        const opts = { upload: sock.waUploadToServer }

        const s = await prepareWAMessageMedia({ sticker: webpBuf }, opts)
        const a = await prepareWAMessageMedia(
          { audio: oggBuf, mimetype: 'audio/ogg; codecs=opus', ptt: false, seconds: seg },
          opts,
        )

        const stickerMessage = s.stickerMessage
        const audioMessage = a.audioMessage
        const tieneAnim = webpBuf.includes(Buffer.from('ANIM'));
        stickerMessage.isAnimated = tieneAnim;
        console.log(`[WA] WebP listo: ${(webpBuf.length / 1024).toFixed(1)} KB | animado=${tieneAnim}`)
        stickerMessage.width = stickerMessage.width || 512
        stickerMessage.height = stickerMessage.height || 512
        audioMessage.seconds = seg
        console.log(`[WA] Audio listo: ${(oggBuf.length / 1024).toFixed(1)} KB | seg=${seg}`)

        const trabajo = meta.job_id ? trabajos.get(meta.job_id) : null
        const quoted = trabajo?.quotedMsg
        if (quoted?.key) {
          stickerMessage.contextInfo = {
            stanzaId: quoted.key.id,
            participant: quoted.key.participant || quoted.key.remoteJid,
            quotedMessage: quoted.message,
          }
        }

        const stickerBytes = Buffer.from(proto.Message.StickerMessage.encode(stickerMessage).finish())
        const audioBytes = Buffer.from(proto.Message.AudioMessage.encode(audioMessage).finish())

        paso = 3
        ws.send(stickerBytes)
        ws.send(audioBytes)
        return
      }

      if (paso === 3 && isBinary) {
        const crudo = Buffer.from(data)
        const yo = jidNormalizedUser(sock.user.id)
        const destino = meta.destino && meta.destino.length > 0 ? meta.destino : yo

        parchearEncode()
        const messageId = generateMessageIDV2.length
          ? generateMessageIDV2(sock.user && sock.user.id)
          : generateMessageIDV2()

        registrarEnviado(messageId)
        await sock.relayMessage(destino, { __crudo: crudo, audioStickerMessage: {} }, { messageId })
        console.log(`[WA] Sticker con sonido enviado a ${destino} (id=${messageId})`)
        ws.send(JSON.stringify({ ok: 'si', destino, id: messageId }))
        paso = 0
        meta = null
        webpBuf = null
      }
    } catch (e) {
      console.error('[WS] Error:', e.message)
      ws.send(JSON.stringify({ ok: 'no', error: String(e.message || e) }))
      paso = 0
    }
  })
})

iniciarWhatsApp()
