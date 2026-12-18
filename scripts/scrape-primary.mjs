// Descarga las Tablas de Marea de los puertos patrones del SHN para un año.
// Genera scripts/out/primary-<año>.json
// Uso: node scripts/scrape-primary.mjs 2027
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { API, ROOT, fetchApi } from './shn.mjs';

const YEAR = +(process.argv[2] ?? new Date().getFullYear());

// Los puertos antárticos (ambito=antartico) nunca estuvieron en la app.
const localities = (await fetchApi('/puertos?ambito=continental')).map((p) => ({ code: p.codigo, name: p.nombre }));

/** "35° 1' S" -> -35.0167 */
function deg(s) {
  const m = s?.match(/(\d+)°\s*(\d+)'\s*([NSEW])/);
  if (!m) return null;
  const v = +m[1] + m[2] / 60;
  return +(/[SW]/.test(m[3]) ? -v : v).toFixed(4);
}

function parseHeader(d) {
  // Campos vacíos vienen como null o "-".
  const c = Object.fromEntries(Object.entries(d.caratula ?? {}).filter(([, v]) => v && v.trim() !== '-'));
  const q = d.cuadro;
  const obs = (d.nivelMedio?.observacion ?? '').replace(/<br\s*\/?>/gi, ' ').replace(/\s+/g, ' ');
  return {
    lat: deg(d.puerto.latitud),
    lon: deg(d.puerto.longitud),
    // Canales calculados sobre otro puerto (p. ej. Canal Principal a Bahía Blanca): lo dice la observación.
    basedOn: obs.match(/en base a la?s? predicciones de pleamares y bajamares de\s*(.*?)\s*,\s*aplicando/i)?.[1] ?? null,
    charts: [c.cartaArgentina, c.cartaEnc && `ENC/CNE ${c.cartaEnc}`].filter(Boolean).join(' - ') || null,
    tz: d.puerto.husoHorario ?? null,
    regime: c.regimenMarea ?? null,
    est: c.establecimientoPuertoMedio?.replace(/\s+/g, ' ') ?? null, // "VIh  15min"
    meanLevel: d.nivelMedio?.nivelMedio ?? null,
    stats: q
      ? {
          hwMax: q.pleamarMaxima,
          hwMean: q.pleamarMedia,
          lwMin: q.bajamarMasBaja,
          lwMean: q.bajamarMedia,
          rangeMax: q.amplitudMaxima,
          rangeMean: q.amplitudMedia,
        }
      : null,
  };
}

/** Pleamares/bajamares: [{ y, m, d, hh, mm, h }] en hora argentina, tal cual la publica el SHN. */
function parseRows(d) {
  return (d.alturas ?? [])
    .filter((a) => a.fechaHora && a.altura != null)
    .sort((a, b) => (a.fechaHora < b.fechaHora ? -1 : 1))
    .map(({ fechaHora: f, altura }) => {
      // "2027-01-01T05:09:00-03:00"
      const [y, m, dd, hh, mm] = f.match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/).slice(1).map(Number);
      return { y, m, d: dd, hh, mm, h: altura };
    });
}

/** Marca cada evento como pleamar (1) o bajamar (0) comparando con sus vecinos. */
function classify(rows, label) {
  return rows.map((r, i) => {
    const prev = rows[i - 1]?.h;
    const next = rows[i + 1]?.h;
    const ref = prev != null && next != null ? (prev + next) / 2 : (prev ?? next);
    const high = r.h > ref ? 1 : 0;
    return { ...r, high };
  }).map((r, i, a) => {
    if (i > 0 && a[i - 1].high === r.high) console.warn(`  ! ${label}: dos ${r.high ? 'pleamares' : 'bajamares'} seguidas el ${r.d}/${r.m}/${r.y} ${r.hh}:${r.mm}`);
    return r;
  });
}

const result = { year: YEAR, source: API, scrapedAt: new Date().toISOString(), ports: [] };

for (const loc of localities) {
  process.stdout.write(`${loc.code} ${loc.name} `);
  const rows = [];
  // Diciembre del año anterior: permite calcular el estado de la marea el 1/1.
  try {
    rows.push(...parseRows(await fetchApi(`/${loc.code}/${YEAR - 1}?mes=12`)).slice(-8));
  } catch {}
  let data;
  try {
    data = await fetchApi(`/${loc.code}/${YEAR}`);
  } catch (err) {
    console.warn(`\n  ! ${loc.code}: ${err.message}, se omite`);
    continue;
  }
  const year = parseRows(data).filter((r) => r.y === YEAR);
  // Algunos puertos (p. ej. Canal Punta Indio) sólo publican alturas horarias, no pleamares y bajamares.
  if (year.length > 3000) {
    console.warn(`\n  ! ${loc.code}: ${year.length} alturas horarias en vez de pleamares/bajamares, se omite`);
    continue;
  }
  rows.push(...year);
  const events = classify(rows, loc.code);
  console.log(`${events.length} eventos`);
  if (!events.some((e) => e.y === YEAR)) {
    console.warn(`  ! ${loc.code}: sin datos para ${YEAR}, se omite`);
    continue;
  }
  result.ports.push({ ...loc, ...parseHeader(data), events });
}

await mkdir(path.join(ROOT, 'scripts', 'out'), { recursive: true });
const file = path.join(ROOT, 'scripts', 'out', `primary-${YEAR}.json`);
await writeFile(file, JSON.stringify(result));
console.log(`\n${result.ports.length} puertos -> ${path.relative(ROOT, file)}`);
