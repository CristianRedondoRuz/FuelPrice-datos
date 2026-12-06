// Descarga los precios de combustible de Portugal (API de la DGEG), los limpia y genera el
// archivo portugal/postos.json que descarga la app FuelPrice. Lo ejecuta el workflow
// .github/workflows/portugal-dgeg.yml del repositorio FuelPrice-datos.
//
// Uso:
//   node scripts/dgeg-portugal.mjs <carpeta-salida>                 -> modo real (API DGEG)
//   node scripts/dgeg-portugal.mjs <carpeta-salida> --desde <json>  -> modo prueba (ListarPostos guardado)
//
// Variables de entorno (modo real): DGEG_USERNAME, DGEG_PASSWORD (secretos de GitHub),
// DATA_URL (URL pública actual de portugal/postos.json, para no repetir trabajo dentro de la misma ventana).
//
// SEGURIDAD: el Logon de la DGEG lleva usuario y contraseña EN LA URL. Este script NUNCA imprime
// esa URL, ni el token, ni los mensajes de error de red completos (podrían incluirla). Además
// enmascara en los logs de GitHub la contraseña tal cual y codificada para URL, y el token.

import fs from "node:fs";
import path from "node:path";

const API = "https://ws-precoscombustiveis.dgeg.gov.pt/v1/PrecoComb";
const DESCARTADOS = new Set([2150, 2155]); // Gasóleo colorido, Gasóleo de aquecimento
const VENTANAS_LISBOA = [3, 13, 20]; // horas de inicio (hora de Portugal) en que la API responde
const FUENTE = "DGEG - Direção-Geral de Energia e Geologia (precoscombustiveis.dgeg.gov.pt)";

const args = process.argv.slice(2);
const outDir = args[0];
const desde = args.includes("--desde") ? args[args.indexOf("--desde") + 1] : null;
if (!outDir) { console.error("Falta la carpeta de salida"); process.exit(2); }

const enGitHub = !!process.env.GITHUB_ACTIONS;
const mask = (v) => { if (enGitHub && v) console.log(`::add-mask::${v}`); };
const setOutput = (k, v) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); };
const log = (...a) => console.log(...a);

// Hora actual en Lisboa (gestiona sola el cambio de hora de verano/invierno).
function ahoraLisboa() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Lisbon", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { hora: Number(p.hour), minuto: Number(p.minute), fecha: `${p.year}-${p.month}-${p.day}` };
}

// ---------------------------------------------------------------------------------------------
// Limpieza y formato
// ---------------------------------------------------------------------------------------------
const t = (s) => (typeof s === "string" ? s.trim().replace(/\s+/g, " ") : s);
const vacio = (s) => s == null || (typeof s === "string" && s.trim() === "");
const txt = (s) => (vacio(s) ? null : t(s));

function horario(tipo, abre, cierra) {
  if (tipo === "Aberto 24 horas") return "24h";
  if (tipo === "Fechado") return "fechado";
  if (!vacio(abre) && !vacio(cierra)) return `${t(abre)}-${t(cierra)}`;
  return null; // "Desconhecido", null o sin horas
}

export function transformar(postosApi, geradoEm) {
  const combustiveis = new Map();
  const postos = [];
  let preciosDescartados = 0;
  for (const p of postosApi) {
    if (typeof p.latitude !== "number" || typeof p.longitude !== "number" || !p.latitude || !p.longitude) continue;
    const precos = [];
    for (const c of p.precosCombustiveis || []) {
      if (DESCARTADOS.has(c.idTipoCombustivel)) continue;
      if (!(typeof c.preco === "number" && c.preco > 0) || vacio(c.dataAtualizacao) || c.dataAtualizacao.startsWith("0001-01-01")) {
        preciosDescartados++; continue;
      }
      combustiveis.set(c.idTipoCombustivel, t(c.tipoCombustivel));
      precos.push({ id: c.idTipoCombustivel, preco: c.preco, data: c.dataAtualizacao });
    }
    if (!precos.length) continue;
    const posto = {
      id: p.id,
      nome: txt(p.nome),
      marca: txt(p.marca),
      morada: txt(p.morada),
      localidade: txt(p.localidade),
      codPostal: txt(p.codPostal),
      municipio: txt(p.municipio),
      distrito: txt(p.distrito),
      lat: p.latitude,
      lon: p.longitude,
      horario: {
        uteis: horario(p.horarioDiasUteis, p.horarioAberturaDiasUteis, p.horarioFechoDiasUteis),
        sabados: horario(p.horarioSabados, p.horarioAberturaSabados, p.horarioFechoSabados),
        domingos: horario(p.horarioDomingos, p.horarioAberturaDomingos, p.horarioFechoDomingos),
        feriados: horario(p.horarioFeriados, p.horarioAberturaFeriados, p.horarioFechoFeriados),
      },
      precos,
    };
    if (p.tipoPosto === "Auto-estrada") posto.autoestrada = true;
    if (p.utilizacao === "Cooperativa") posto.cooperativa = true;
    postos.push(posto);
  }
  const lista = [...combustiveis].sort((a, b) => a[0] - b[0]).map(([id, nome]) => ({ id, nome }));
  return { postos, combustiveis: lista, preciosDescartados, geradoEm };
}

// Un solo archivo con todo Portugal (ver la comparativa con "un archivo por distrito" en el
// diseño: con gzip la diferencia para el usuario es de décimas de segundo y así es más simple).
export function escribir(res, dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "postos.json"), JSON.stringify({
    versao: 1, fonte: FUENTE, geradoEm: res.geradoEm, fusoHorarioDatas: "Europe/Lisbon",
    combustiveis: res.combustiveis, postos: res.postos,
  }));
}

// ---------------------------------------------------------------------------------------------
// Modo real: API DGEG
// ---------------------------------------------------------------------------------------------
async function descargarDeDGEG() {
  const user = process.env.DGEG_USERNAME, pass = process.env.DGEG_PASSWORD;
  if (!user || !pass) throw new Error("Faltan los secretos DGEG_USERNAME / DGEG_PASSWORD");
  mask(pass); mask(encodeURIComponent(pass)); mask(new URLSearchParams({ p: pass }).toString().slice(2));

  const q = new URLSearchParams({ username: user, password: pass, format: "json" });
  let r;
  try { r = await fetch(`${API}/Logon?${q}`, { method: "POST", signal: AbortSignal.timeout(60_000) }); }
  catch (e) { throw new Error(`Logon: error de red (${e.cause?.code || e.name})`); } // sin URL ni mensaje original
  const cuerpo = await r.text();
  let j = null; try { j = JSON.parse(cuerpo); } catch {}
  if (!r.ok || !j?.token) throw new Error(`Logon: HTTP ${r.status}, mensagem: ${j?.mensagem ?? "(no JSON)"}`);
  const token = j.token; mask(token);
  log("Logon correcto.");

  const t0 = Date.now();
  try { r = await fetch(`${API}/ListarPostos`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(300_000) }); }
  catch (e) { throw new Error(`ListarPostos: error de red (${e.cause?.code || e.name})`); }
  const texto = await r.text();
  log(`ListarPostos: HTTP ${r.status}, ${(texto.length / 1048576).toFixed(2)} MB, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  let datos = null; try { datos = JSON.parse(texto); } catch {}
  if (!r.ok || !datos?.status || !Array.isArray(datos.resultado)) throw new Error(`ListarPostos: respuesta no válida (HTTP ${r.status}, mensagem: ${datos?.mensagem ?? "(no JSON)"})`);
  return datos.resultado;
}

// Fecha de generación del archivo publicado ahora mismo (null si no hay o no se puede leer).
async function geradoEmPublicado() {
  if (!process.env.DATA_URL) return null;
  try {
    const r = await fetch(`${process.env.DATA_URL}?t=${Date.now()}`, { signal: AbortSignal.timeout(60_000) });
    return r.ok ? (await r.json()).geradoEm ?? null : null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------------------------
async function main() {
  const geradoEm = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  if (desde) {
    const res = transformar(JSON.parse(fs.readFileSync(desde, "utf8")).resultado, geradoEm);
    escribir(res, outDir);
    log(`Modo prueba: ${res.postos.length} postos, ${res.preciosDescartados} precios descartados.`);
    return;
  }

  const ahora = ahoraLisboa();
  const forzado = process.env.FORZAR === "true";
  if (!forzado && !VENTANAS_LISBOA.includes(ahora.hora)) {
    log(`Fuera de ventana (son las ${ahora.hora}:${String(ahora.minuto).padStart(2, "0")} en Lisboa). No se hace nada.`);
    setOutput("publicar", "false"); return;
  }
  // ¿Ya se publicó en esta misma ventana? (los intentos de :25 y :45 son solo por si el de :05 falló
  // o GitHub no lo lanzó). Se compara la hora de Lisboa del archivo publicado con la actual.
  const prev = await geradoEmPublicado();
  if (!forzado && prev) {
    const edadMin = (Date.now() - Date.parse(prev)) / 60000;
    if (edadMin < 60) { log(`Ya hay datos de esta ventana (generados hace ${Math.round(edadMin)} min). No se hace nada.`); setOutput("publicar", "false"); return; }
  }

  try {
    const res = transformar(await descargarDeDGEG(), geradoEm);
    if (res.postos.length < 1000) throw new Error(`Solo ${res.postos.length} postos: demasiado pocos, no se publica`);
    escribir(res, outDir);
    log(`Generado: ${res.postos.length} postos, ${res.combustiveis.length} combustibles, ${res.preciosDescartados} precios descartados.`);
    setOutput("publicar", "true");
  } catch (e) {
    log(`No se ha podido actualizar: ${e.message}. Se mantiene el archivo publicado anterior.`);
    setOutput("publicar", "false");
    // Solo se marca la ejecución como fallida en el último intento de la ventana (min >= 40), para
    // que GitHub te avise por email una vez por ventana fallida y no en cada reintento.
    if (forzado || ahora.minuto >= 40) process.exitCode = 1;
  }
}

main();
