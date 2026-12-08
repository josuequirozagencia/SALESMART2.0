// PRUEBA DESCARTABLE (menú de mensajes, Fase 4): ¿Evolution 2.3.7 edita y borra de verdad un mensaje ya enviado?
// La ejecuta el responsable desde su computador. La clave se escribe oculta, no se guarda ni se muestra. Envía DOS mensajes de prueba al número que se indique: edita el primero y borra el segundo.
// Rutas leídas en el código de Evolution 2.3.7: POST /chat/updateMessage/{instancia} y DELETE /chat/deleteMessageForEveryone/{instancia}.
import { createInterface } from 'node:readline/promises';

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return answer.trim();
}

function askHidden(question) {
  return new Promise((resolve) => {
    const input = process.stdin;
    if (!input.isTTY) throw new Error('Ejecútalo en una terminal interactiva (PowerShell), no redirigido.');
    process.stdout.write(question);
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          input.setRawMode(false);
          input.pause();
          input.off('data', onData);
          process.stdout.write('\n');
          return resolve(value.trim());
        }
        if (ch === '\u0003') process.exit(1);
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('data', onData);
    input.resume();
  });
}

const last4 = (jid) => (typeof jid === 'string' ? `…${jid.split('@')[0].slice(-4)}` : '¿?');
const suffix = (jid) => (typeof jid === 'string' && jid.includes('@') ? `@${jid.split('@')[1]}` : '(sin dominio)');

const base = (await ask('Dirección del servidor de Evolution (https://…): ')).replace(/\/+$/, '');
if (!base.startsWith('https://')) throw new Error('La dirección debe empezar por https://');
const apikey = await askHidden('Clave global de Evolution (no se ve al escribir): ');

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { apikey, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* respuesta que no es JSON */
  }
  return { status: res.status, ok: res.ok, json };
}
/** Solo el motivo del error: nunca la respuesta entera (puede traer claves). */
const why = (r) => (r.ok ? '' : ` — ${JSON.stringify(r.json?.response?.message ?? r.json?.error ?? '').slice(0, 200)}`);

const list = await call('GET', '/instance/fetchInstances');
if (!list.ok || !Array.isArray(list.json)) throw new Error(`No se pudieron listar las conexiones (HTTP ${list.status})`);
console.log('\nConexiones de este servidor:');
list.json.forEach((i, n) => console.log(`  ${n + 1}. ${i.name} · ${i.connectionStatus} · ${i.profileName ?? 'sin nombre'} · número ${last4(i.ownerJid)}`));
const chosen = list.json[Number(await ask('\n¿Desde cuál envío? (el número de la lista; que sea TUYA, no de un cliente): ')) - 1];
if (!chosen) throw new Error('Esa opción no existe');
const instance = encodeURIComponent(chosen.name);
const to = (await ask('Número que recibirá la prueba, con código de país y sin «+» (otro número TUYO): ')).replace(/\D/g, '');
if (to.length < 9) throw new Error('Número no válido');
if ((await ask(`Se enviarán 2 mensajes de prueba desde «${chosen.profileName ?? chosen.name}» a …${to.slice(-4)}. Escribe SI para continuar: `)).toUpperCase() !== 'SI') process.exit(0);

async function send(text) {
  const r = await call('POST', `/message/sendText/${instance}`, { number: to, text });
  if (!r.ok || !r.json?.key?.id) throw new Error(`No se pudo enviar (HTTP ${r.status})${why(r)}`);
  return r.json.key;
}

const startedAt = new Date().toISOString();
const first = await send('Prueba de Sales Smart 1: este texto se va a EDITAR');
console.log(`\nEnviado. El chat quedó identificado como ${suffix(first.remoteJid)}`);
await ask('Cuando lo veas en el teléfono que recibe, pulsa Enter para editarlo… ');
const edit = await call('POST', `/chat/updateMessage/${instance}`, { number: first.remoteJid, key: { id: first.id, fromMe: true, remoteJid: first.remoteJid }, text: 'Prueba de Sales Smart 1: TEXTO YA EDITADO' });
console.log(`Edición: HTTP ${edit.status}${why(edit)}`);
const editSeen = await ask('En el teléfono que recibe, ¿cambió el texto? (s/n): ');

const second = await send('Prueba de Sales Smart 2: este mensaje se va a ELIMINAR');
await ask('Cuando lo veas, pulsa Enter para eliminarlo para todos… ');
const del = await call('DELETE', `/chat/deleteMessageForEveryone/${instance}`, { id: second.id, fromMe: true, remoteJid: second.remoteJid });
console.log(`Eliminación: HTTP ${del.status}${why(del)}`);
const deleteSeen = await ask('En el teléfono que recibe, ¿desapareció («Se eliminó este mensaje»)? (s/n): ');

console.log(`
===== RESUMEN (copia esto en el chat) =====
inicio: ${startedAt}
conexión: ${chosen.name}
chat: ${suffix(first.remoteJid)} / ${suffix(second.remoteJid)}
editar: HTTP ${edit.status}${why(edit)} · se vio: ${editSeen}
eliminar: HTTP ${del.status}${why(del)} · se vio: ${deleteSeen}
===========================================`);
process.exit(0);
