/**
 * Painel web (Bootstrap): conexão por QR, criação da figurinha (foto, GIF ou vídeo + som opcional)
 * com prévia, e envio para um número ou grupo do WhatsApp.
 *
 * Rotas:
 *   GET  /                    página (web/index.html)
 *   GET  /api/status          estado da conexão + QR em SVG
 *   POST /api/desconectar     desloga o aparelho e gera um QR novo
 *   GET  /api/grupos          grupos em que o bot está
 *   POST /api/criar           multipart: midia, audio?, inicio, duracao, inicioAudio, ajuste, comSom
 *   GET  /api/previa/:id.webp | :id.ogg
 *   POST /api/enviar          JSON: { id, numero? , grupo? }
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { WASocket } from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { createAnimatedSticker, createStaticSticker, MAX_INPUT_BYTES, MAX_SECONDS, type FitMode, type StickerResult } from './convert.js';
import { ConversionError, ffmpeg, probe, withTempDir } from './ffmpeg.js';
import type { StickerMetadata } from './webp.js';
import { sendSoundSticker } from './sound-sticker.js';

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const RESULT_TTL_MS = 30 * 60_000;

export type WebState = { status: 'iniciando' | 'qr' | 'conectado' | 'desconectado'; qr?: string; me?: string };

export type WebOptions = {
  port: number;
  host?: string;
  password?: string;
  meta: StickerMetadata;
  state: () => WebState;
  socket: () => WASocket | undefined;
  logout: () => Promise<void>;
  log: (...parts: unknown[]) => void;
};

type Stored = { result: StickerResult; createdAt: number; withSound: boolean };
const results = new Map<string, Stored>();
setInterval(() => {
  const now = Date.now();
  for (const [id, item] of results) if (now - item.createdAt > RESULT_TTL_MS) results.delete(id);
}, 60_000).unref();

/** Uma conversão por vez (o FFmpeg já usa vários núcleos). */
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = chain.then(work, work);
  chain = next.catch(() => {});
  return next;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function authorized(req: IncomingMessage, password?: string): boolean {
  if (!password) return true;
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const given = Buffer.from(decoded.slice(decoded.indexOf(':') + 1));
  const expected = Buffer.from(password);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function readForm(req: IncomingMessage): Promise<FormData> {
  const length = Number(req.headers['content-length'] ?? 0);
  if (length > MAX_UPLOAD_BYTES) throw new ConversionError('O arquivo passa de 100 MB.');
  const request = new Request('http://local/', {
    method: 'POST', headers: req.headers as Record<string, string>,
    body: Readable.toWeb(req) as ReadableStream, duplex: 'half',
  } as RequestInit);
  return request.formData();
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 64_000) throw new Error('Corpo grande demais.'); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const num = (value: FormDataEntryValue | null, fallback: number) => {
  const text = String(value ?? '').trim().replace(',', '.');
  const n = text ? Number(text) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/**
 * Monta um vídeo curto (MP4, até 10 s) juntando a mídia com o som escolhido.
 * - foto + som: a foto fica parada durante o áudio;
 * - vídeo/GIF + som: o vídeo repete se for mais curto que o áudio e o áudio original é trocado.
 * Sem som separado, só corta o trecho do vídeo (para caber nos 16 MB do conversor).
 */
async function prepareInput(media: Buffer, audio: Buffer | undefined, opts: { start: number; seconds: number; audioStart: number }): Promise<{ input: Buffer; image: boolean }> {
  return withTempDir(async dir => {
    const mediaPath = join(dir, 'midia'), audioPath = join(dir, 'som'), out = join(dir, 'junto.mp4');
    await writeFile(mediaPath, media);
    const info = await probe(mediaPath);
    if (!info.hasVideo) throw new ConversionError('Não encontrei imagem nem vídeo nesse arquivo.');
    const image = !info.durationSec || info.durationSec < 0.1;
    const scale = 'scale=720:720:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,fps=15';
    const encode = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p'];

    if (!audio) {
      if (image) return { input: media, image: true };
      if (media.length <= MAX_INPUT_BYTES && opts.start === 0) return { input: media, image: false };
      await ffmpeg(['-loglevel', 'error', '-ss', opts.start.toFixed(3), '-t', opts.seconds.toFixed(3), '-i', mediaPath,
        '-map', '0:v:0', '-map', '0:a:0?', '-vf', scale, ...encode, '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out], 180_000);
      return { input: await readFile(out), image: false };
    }

    await writeFile(audioPath, audio);
    const audioInfo = await probe(audioPath);
    if (!audioInfo.hasAudio) throw new ConversionError('O arquivo de som não tem áudio.');
    const audioLeft = (audioInfo.durationSec ?? opts.seconds) - opts.audioStart;
    if (audioLeft < 0.3) throw new ConversionError('O início do som passa do fim do arquivo de áudio.');
    const seconds = Math.min(opts.seconds, audioLeft);
    const videoIn = image
      ? ['-loop', '1', '-framerate', '15', '-i', mediaPath]
      : ['-stream_loop', '-1', '-ss', opts.start.toFixed(3), '-i', mediaPath];
    await ffmpeg(['-loglevel', 'error', ...videoIn, '-ss', opts.audioStart.toFixed(3), '-i', audioPath,
      '-map', '0:v:0', '-map', '1:a:0', '-t', seconds.toFixed(3), '-vf', scale, ...encode,
      '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-shortest', '-movflags', '+faststart', out], 180_000);
    return { input: await readFile(out), image: false };
  });
}

async function create(form: FormData, meta: StickerMetadata) {
  const media = form.get('midia');
  if (!(media instanceof File) || !media.size) throw new ConversionError('Escolha uma foto, GIF ou vídeo.');
  const sound = form.get('audio');
  const audio = sound instanceof File && sound.size ? Buffer.from(await sound.arrayBuffer()) : undefined;
  const fit: FitMode = form.get('ajuste') === 'inteiro' ? 'inteiro' : 'cortar';
  const start = num(form.get('inicio'), 0);
  const seconds = Math.min(MAX_SECONDS, Math.max(0.5, num(form.get('duracao'), MAX_SECONDS)));
  const audioStart = num(form.get('inicioAudio'), 0);
  const wantSound = form.get('comSom') !== 'false';

  const { input, image } = await prepareInput(Buffer.from(await media.arrayBuffer()), wantSound ? audio : undefined, { start, seconds, audioStart });
  if (image) return { result: await createStaticSticker(input, fit, meta), withSound: false, image: true };
  const trimmedAlready = !!audio && wantSound || input.length !== media.size;
  const result = await createAnimatedSticker(input, {
    fit, meta, withAudio: wantSound,
    startSeconds: trimmedAlready ? 0 : start, maxSeconds: seconds,
  });
  const withSound = wantSound && !!result.audio && !result.audioSilent;
  return { result, withSound, image: false };
}

function friendly(error: unknown): string {
  if (error instanceof ConversionError) return error.message;
  return 'Algo deu errado ao criar a figurinha. Tente outro arquivo.';
}

async function resolveTarget(socket: WASocket, body: Record<string, unknown>): Promise<string> {
  if (typeof body.grupo === 'string' && body.grupo.endsWith('@g.us')) return body.grupo;
  const digits = String(body.numero ?? '').replace(/\D/g, '');
  if (digits.length < 10) throw new ConversionError('Digite o número com DDI e DDD, ex.: 5511999998888.');
  const [found] = (await socket.onWhatsApp(digits)) ?? [];
  if (!found?.exists) throw new ConversionError('Esse número não tem WhatsApp.');
  return found.jid;
}

export async function startWebPanel(options: WebOptions): Promise<void> {
  const pagePath = new URL('../web/index.html', import.meta.url);

  const server = createServer(async (req, res) => {
    try {
      if (!authorized(req, options.password)) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="Figurinhas", charset="UTF-8"' });
        res.end('Senha necessária.');
        return;
      }
      const url = new URL(req.url ?? '/', 'http://local');
      const path = url.pathname;

      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(await readFile(pagePath));
        return;
      }

      if (req.method === 'GET' && path === '/api/status') {
        const state = options.state();
        const svg = state.status === 'qr' && state.qr
          ? await QRCode.toString(state.qr, { type: 'svg', margin: 1, errorCorrectionLevel: 'L' }) : undefined;
        json(res, 200, { status: state.status, me: state.me, qr: state.qr ? state.qr.slice(-12) : undefined, svg });
        return;
      }

      if (req.method === 'POST' && path === '/api/desconectar') {
        await options.logout();
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && path === '/api/grupos') {
        const socket = options.socket();
        if (!socket || options.state().status !== 'conectado') { json(res, 200, { grupos: [] }); return; }
        const groups = await socket.groupFetchAllParticipating();
        json(res, 200, { grupos: Object.values(groups).map(g => ({ id: g.id, nome: g.subject })).sort((a, b) => a.nome.localeCompare(b.nome)) });
        return;
      }

      if (req.method === 'POST' && path === '/api/criar') {
        const form = await readForm(req);
        const t0 = performance.now();
        const { result, withSound, image } = await serial(() => create(form, options.meta));
        const id = randomUUID();
        results.set(id, { result, withSound, createdAt: Date.now() });
        options.log(`[painel] figurinha ${image ? 'estática' : withSound ? 'com som' : 'sem som'} criada em ${((performance.now() - t0) / 1000).toFixed(1)} s (${Math.round(result.sticker.length / 1024)} KB)`);
        const notice = !image && form.get('comSom') !== 'false' && !withSound
          ? (!result.hasAudio ? 'O arquivo não tem áudio: a figurinha vai sem som. Adicione um som separado.'
            : result.audioSilent ? 'O áudio está mudo: a figurinha vai sem som.' : 'Não consegui extrair o áudio: vai sem som.')
          : undefined;
        json(res, 200, {
          id, comSom: withSound, animada: result.animated, tamanhoKB: Math.round(result.sticker.length / 1024),
          duracao: result.durationMs / 1000, aviso: notice,
        });
        return;
      }

      const preview = /^\/api\/previa\/([\w-]+)\.(webp|ogg)$/.exec(path);
      if (req.method === 'GET' && preview) {
        const item = results.get(preview[1]!);
        const data = preview[2] === 'webp' ? item?.result.sticker : item?.withSound ? item.result.audio : undefined;
        if (!data) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'content-type': preview[2] === 'webp' ? 'image/webp' : 'audio/ogg', 'cache-control': 'no-store' });
        res.end(data);
        return;
      }

      if (req.method === 'POST' && path === '/api/enviar') {
        const socket = options.socket();
        if (!socket || options.state().status !== 'conectado') throw new ConversionError('O WhatsApp não está conectado. Escaneie o QR primeiro.');
        const body = await readJson(req);
        const item = results.get(String(body.id));
        if (!item) throw new ConversionError('A figurinha expirou. Crie de novo.');
        const jid = await resolveTarget(socket, body);
        const { result } = item;
        let sentWithSound = false, aviso: string | undefined;
        if (item.withSound && result.audio) {
          try {
            await sendSoundSticker(socket, jid, { sticker: result.sticker, audio: result.audio, durationMs: result.durationMs });
            sentWithSound = true;
          } catch (error) {
            options.log('[painel] falha no envio com som, mandando sem som:', error);
            aviso = 'O WhatsApp recusou a versão com som, então mandei sem som.';
          }
        }
        if (!sentWithSound)
          await socket.sendMessage(jid, { sticker: result.sticker, isAnimated: result.animated, width: 512, height: 512 });
        options.log(`[painel] figurinha enviada ${sentWithSound ? 'com som' : 'sem som'} para ${jid.endsWith('@g.us') ? 'um grupo' : `…${jid.split('@')[0]!.slice(-4)}`}`);
        json(res, 200, { ok: true, comSom: sentWithSound, aviso });
        return;
      }

      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Não encontrado.');
    } catch (error) {
      if (!(error instanceof ConversionError)) options.log('[painel] erro:', error);
      if (!res.headersSent) json(res, error instanceof ConversionError ? 400 : 500, { erro: friendly(error) });
      else res.end();
    }
  });
  server.requestTimeout = 5 * 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host ?? '0.0.0.0', () => resolve());
  });
  options.log(`Painel web em http://localhost:${options.port}${options.password ? ' (com senha)' : ''}`);
}
