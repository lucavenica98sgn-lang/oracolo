// ───────────────────────────────────────────────────────────────
//  ORACOLO — MVP analisi di mercato (versione monolite, 1 file)
//  Loop giornaliero: notizie + prezzi → Claude → scenari → Firestore
//  La dashboard su Netlify legge da Firestore e mostra tutto.
//  Deploy: git push su Railway (come Evan)
// ───────────────────────────────────────────────────────────────

import Anthropic from '@anthropic-ai/sdk';
import cron from 'node-cron';
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

// ── Variabili d'ambiente (le imposti su Railway) ──
const { ANTHROPIC_API_KEY, FINNHUB_API_KEY, FIREBASE_SERVICE_ACCOUNT } = process.env;

const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY });

// ── Firebase (stesso service account che usi per Evan) ──
initializeApp({ credential: cert(JSON.parse(FIREBASE_SERVICE_ACCOUNT)) });
const db = getFirestore();

// ═══════════════════════════════════════════════════════════════
//  👉 LA TUA WATCHLIST — l'unica cosa che devi personalizzare
//  Simboli Finnhub. Azioni USA: solo il ticker (AAPL).
//  Europee: ticker.borsa (es. "ENEL.MI", "ASML.AS", "AIR.PA").
//  Metti 10-15 titoli che conosci. Meglio pochi e capiti.
// ═══════════════════════════════════════════════════════════════
const WATCHLIST = [
  'AAPL',    // Apple
  'NVDA',    // Nvidia
  'MSFT',    // Microsoft
  'TSLA',    // Tesla
  'AMZN',    // Amazon
  'GOOGL',   // Alphabet
  'META',    // Meta
  'ENEL.MI', // Enel (Borsa Italiana)
  'ASML.AS', // ASML (Amsterdam)
  'STLAM.MI' // Stellantis (Milano)
];

// Ora a cui parte il report ogni giorno (fuso Europe/Rome)
const CRON_SCHEDULE = '0 8 * * *'; // ogni giorno alle 08:00

const FINNHUB = 'https://finnhub.io/api/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Prezzo e variazione % giornaliera ──
async function getQuote(symbol) {
  try {
    const r = await fetch(`${FINNHUB}/quote?symbol=${symbol}&token=${FINNHUB_API_KEY}`);
    const q = await r.json();
    return { symbol, price: q.c ?? null, changePct: q.dp ?? null };
  } catch (e) {
    console.error(`Quote fallita per ${symbol}:`, e.message);
    return { symbol, price: null, changePct: null };
  }
}

// ── Notizie degli ultimi 3 giorni per singolo titolo ──
async function getNews(symbol) {
  try {
    const to = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const r = await fetch(
      `${FINNHUB}/company-news?symbol=${symbol}&from=${from}&to=${to}&token=${FINNHUB_API_KEY}`
    );
    const news = await r.json();
    if (!Array.isArray(news)) return [];
    return news.slice(0, 3).map((n) => ({
      headline: n.headline,
      summary: (n.summary || '').slice(0, 300),
    }));
  } catch (e) {
    console.error(`News fallite per ${symbol}:`, e.message);
    return [];
  }
}

// ── Raccoglie tutto il dataset della giornata ──
async function raccogliDati() {
  const dataset = [];
  for (const symbol of WATCHLIST) {
    const [quote, news] = await Promise.all([getQuote(symbol), getNews(symbol)]);
    dataset.push({ ...quote, news });
    await sleep(1200); // rispetta il rate limit del piano gratuito Finnhub
  }
  return dataset;
}

// ── Trasforma il dataset in testo leggibile per il prompt ──
function formattaDataset(dataset) {
  return dataset
    .map((d) => {
      const prezzo =
        d.price != null ? `${d.price} (${d.changePct >= 0 ? '+' : ''}${d.changePct}% oggi)` : 'n/d';
      const notizie =
        d.news.length > 0
          ? d.news.map((n) => `  • ${n.headline}${n.summary ? ` — ${n.summary}` : ''}`).join('\n')
          : '  • nessuna notizia rilevante';
      return `${d.symbol} | prezzo: ${prezzo}\n${notizie}`;
    })
    .join('\n\n');
}

// ── Il cuore: Claude ragiona sui dati e produce gli scenari in JSON ──
async function generaScenari(datasetText) {
  const system = `Sei un analista finanziario che genera scenari probabilistici a partire da notizie e dati di prezzo di una watchlist.

Individua i COLLEGAMENTI tra le notizie e i possibili movimenti di mercato (catene causali, esposizioni, effetti su settori/commodity/valute), poi produci 2-3 SCENARI per i prossimi giorni/settimane.

Regole di onestà intellettuale:
- Se le notizie sono solo rumore o già prezzate, dillo nel campo "catena".
- Distingui tra chi è esposto e per quali vie (solido) e cosa succederà (incerto).
- Le probabilità dei tuoi scenari NON devono per forza sommare a 100: sono scenari alternativi, alcuni possono sovrapporsi.

Rispondi ESCLUSIVAMENTE con un array JSON valido, senza testo prima o dopo, senza backtick, senza markdown. Schema di ogni oggetto:
{
  "titolo": "stringa breve",
  "probabilita": numero intero 0-100,
  "coinvolti": ["SIMBOLO", ...],
  "catena": "la catena causale, perché dovrebbe succedere",
  "assunzioni": "cosa deve essere vero perché lo scenario regga"
}

Ordina l'array dal più probabile al meno probabile. Scrivi i testi in italiano.`;

  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-5',
    max_tokens: 2000,
    system,
    messages: [
      {
        role: 'user',
        content: `Dati odierni della watchlist:\n\n${datasetText}\n\nGenera gli scenari.`,
      },
    ],
  });

  let raw = msg.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();

  // ripulisce eventuali backtick di sicurezza
  raw = raw.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```$/, '').trim();

  try {
    const scenari = JSON.parse(raw);
    return Array.isArray(scenari) ? scenari : [];
  } catch (e) {
    console.error('JSON non valido da Claude:', e.message);
    console.error('Risposta grezza:', raw.slice(0, 500));
    return [];
  }
}

// ── Salva il report su Firestore (la dashboard lo legge da qui) ──
async function salvaReport(scenari, dataset) {
  const id = new Date().toISOString().slice(0, 10); // es. 2026-07-04
  await db.collection('reports').doc(id).set({
    data: id,
    creatoIl: new Date().toISOString(),
    scenari,
    watchlist: dataset.map((d) => ({
      symbol: d.symbol,
      price: d.price,
      changePct: d.changePct,
    })),
  });
  return id;
}

// ── Ciclo completo della giornata ──
async function eseguiReport() {
  console.log('▶ Avvio report:', new Date().toISOString());
  try {
    const dataset = await raccogliDati();
    const datasetText = formattaDataset(dataset);
    const scenari = await generaScenari(datasetText);
    const id = await salvaReport(scenari, dataset);
    console.log(`✔ Report ${id} salvato su Firestore (${scenari.length} scenari)`);
  } catch (e) {
    console.error('✖ Errore nel report:', e.message);
  }
}

// ── Avvio ──
console.log('🔮 Oracolo avviato. Cron:', CRON_SCHEDULE);
cron.schedule(CRON_SCHEDULE, eseguiReport, { timezone: 'Europe/Rome' });

// Lancia subito una volta se avvii con "node index.js --now" (per testare)
if (process.argv.includes('--now')) {
  eseguiReport();
}
