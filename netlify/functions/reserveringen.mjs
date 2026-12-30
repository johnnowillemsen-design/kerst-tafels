// Reserveringen voor het kerstdiner, opgeslagen in Netlify Blobs.
//
// GET    /api/reserveringen            -> { bezet: { "1": [0,1], ... } }   (openbaar, zonder namen)
// POST   /api/reserveringen            -> nieuwe reservering                (openbaar)
// GET    /api/reserveringen?pin=XXXX   -> alle reserveringen met namen      (beheer)
// DELETE /api/reserveringen?pin=XXXX&id=... -> reservering verwijderen      (beheer)
//
// De pincode voor beheer staat in de omgevingsvariabele BEHEER_PIN (instellen in Netlify).
//
// Bevestigingsmail: stel in Netlify deze omgevingsvariabelen in.
//   SMTP_HOST   bijv. smtp.gmail.com
//   SMTP_PORT   bijv. 465
//   SMTP_USER   het e-mailadres waarmee je verstuurt
//   SMTP_PASS   het wachtwoord (bij Gmail: een app-wachtwoord)
//   MAIL_KOPIE  (optioneel) adres dat een kopie van elke reservering krijgt; standaard SMTP_USER
// Zonder deze instellingen werkt reserveren gewoon, alleen zonder mail.

import { getStore } from "@netlify/blobs";
import nodemailer from "nodemailer";

// Aantal stoelen per tafel. Moet overeenkomen met de plattegrond in index.html.
const CAP = {
  1: 4, 2: 2, 3: 4, 4: 2, 5: 4, 6: 4, 7: 4, 8: 4, 9: 2, 10: 4, 11: 4, 12: 4, 13: 4, 14: 4, 15: 4, 16: 2, 17: 4, 18: 4, 19: 4, 20: 4, 21: 4, 22: 4, 23: 4, 24: 4, 25: 4,
  26: 4, // ronde bartafel met 4 barkrukken
};


// ===== Instellingen voor het huidige evenement =====
const EVENT = {
  key: "bbq-2026-12-31",                     // aparte lijst per evenement
  naam: "Oud en nieuw barbecue",
  wanneer: "donderdag 31 december (oudjaarsdag)",
  open: new Date("2026-12-31T13:00:00+01:00"), // reserveren opent voor gasten (beheer kan altijd boeken)
  dicht: new Date("2026-12-31T16:00:00+01:00"), // reserveren sluit voor gasten
  geblokkeerd: [],                           // tafelnummers die niet te reserveren zijn, bijv. [11, 12, 13]
};
// Lijsten die de beheerpagina kan tonen
const LIJSTEN = { huidig: EVENT.key, burger: "burger-2026-12-30", pizza: "pizza-2026-12-28", brunch: "brunch-2026-12-26", diner: "reserveringen" };

function status() {
  const nu = new Date();
  if (nu < EVENT.open) return { open: false, melding: `Reserveren voor de ${EVENT.naam} opent op oudjaarsdag om 13:00.` };
  if (nu >= EVENT.dicht) return { open: false, melding: `Reserveren voor de ${EVENT.naam} is gesloten.` };
  return { open: true };
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const pinOk = (pin) => {
  const echt = process.env.BEHEER_PIN;
  return Boolean(echt) && pin === echt;
};

// Alle bezette stoelen, per tafel een lijst stoelnummers.
function bezet(lijst) {
  const b = {};
  for (const r of lijst) {
    for (const [t, stoelen] of Object.entries(r.stoelen)) {
      b[t] = [...(b[t] || []), ...stoelen].sort((x, y) => x - y);
    }
  }
  return b;
}

const tekst = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function controleer(body, beheer = false) {
  const naam = tekst(body?.naam, 80);
  if (!naam) return { fout: "Vul je naam in." };
  const mail = tekst(body?.mail, 120);
  // Gasten moeten een e-mailadres invullen; bij een boeking vanuit beheer mag het leeg blijven
  if (!(beheer && !mail) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) return { fout: "Vul een geldig e-mailadres in." };
  const tel = tekst(body?.tel, 30);
  const opm = tekst(body?.opm, 500);
  const stoelen = {};
  let totaal = 0;
  for (const [t, lijst] of Object.entries(body?.stoelen || {})) {
    if (!CAP[t] || !Array.isArray(lijst)) return { fout: "Onbekende tafel." };
    const uniek = [...new Set(lijst)];
    if (!uniek.every((i) => Number.isInteger(i) && i >= 0 && i < CAP[t])) return { fout: "Onbekende stoel." };
    if (uniek.length) { stoelen[t] = uniek.sort((x, y) => x - y); totaal += uniek.length; }
  }
  if (!totaal) return { fout: "Kies minstens één stoel." };
  if (totaal > 40) return { fout: "Te veel stoelen in één reservering." };
  return { naam, mail, tel, opm, stoelen, personen: totaal };
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function tafelTekst(stoelen) {
  const delen = Object.entries(stoelen).map(([t, s]) => `tafel ${t} (${s.length} ${s.length === 1 ? "stoel" : "stoelen"})`);
  return delen.length < 2 ? delen.join("") : delen.slice(0, -1).join(", ") + " en " + delen.at(-1);
}

// Stuurt de gast een bevestiging en de eigenaar een kopie. Geeft true terug als de mail aan de gast is verstuurd.
async function stuurMail(r, kopie = true) {
  // spaties en enters weghalen: die sluipen er makkelijk in bij kopiëren en plakken
  const schoon = (v) => (v || "").replace(/\s+/g, "");
  const SMTP_HOST = schoon(process.env.SMTP_HOST);
  const SMTP_PORT = schoon(process.env.SMTP_PORT);
  const SMTP_USER = schoon(process.env.SMTP_USER);
  const SMTP_PASS = schoon(process.env.SMTP_PASS);
  const MAIL_KOPIE = schoon(process.env.MAIL_KOPIE);
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    console.error(`Mail niet ingesteld: SMTP_HOST ${SMTP_HOST ? "ok" : "ontbreekt"}, SMTP_USER ${SMTP_USER ? "ok" : "ontbreekt"}, SMTP_PASS ${SMTP_PASS ? "ok" : "ontbreekt"}`);
    return false;
  }
  // Controle-informatie in het logboek (nooit het wachtwoord zelf)
  console.log(`Mail versturen via ${SMTP_HOST}:${SMTP_PORT || 465} als ${SMTP_USER}, wachtwoord van ${SMTP_PASS.length} tekens`);
  const port = Number(SMTP_PORT || 465);
  const transport = nodemailer.createTransport({
    host: SMTP_HOST, port, secure: port === 465, auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
  const plek = tafelTekst(r.stoelen);
  const pers = r.personen === 1 ? "1 persoon" : `${r.personen} personen`;
  const tekstMail = [
    `Beste ${r.naam},`,
    "",
    `Uw tafel is geboekt voor de ${EVENT.naam}, ${EVENT.wanneer}. U zit met ${pers} aan ${plek}.`,
    "",
    "We doen ons best om iedereen op de gekozen plek te laten zitten. Het kan altijd voorkomen dat er nog een kleine wijziging in de tafelindeling plaatsvindt. Dan laten we u dat op tijd weten.",
    "",
    "Tijdens het eten vragen we u vriendelijk om uw huisdieren in de camper te laten.",
    "",
    "Iets wijzigen of afzeggen? Bel of app 06 38 07 46 07.",
    "",
    `We kijken ernaar uit u bij de ${EVENT.naam} te verwelkomen!`,
  ].join("\n");
  const html = `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#1b2b25;max-width:560px">
<div style="background:#123f31;color:#fff;padding:20px 24px;border-radius:12px 12px 0 0;font-size:24px;font-weight:bold">Uw tafel is geboekt!</div>
<div style="background:#ffffff;border:1px solid #e3e0d8;border-top:0;padding:20px 24px;border-radius:0 0 12px 12px">
<p>Beste ${esc(r.naam)},</p>
<p>U bent van harte welkom bij de ${esc(EVENT.naam)}, <b>${esc(EVENT.wanneer)}</b>.<br>U zit met <b>${esc(pers)}</b> aan <b>${esc(plek)}</b>.</p>
<p style="background:#f6f1e7;padding:12px 14px;border-radius:8px">We doen ons best om iedereen op de gekozen plek te laten zitten. Het kan altijd voorkomen dat er nog een kleine wijziging in de tafelindeling plaatsvindt. Dan laten we u dat op tijd weten.<br><br>Tijdens het eten vragen we u vriendelijk om uw huisdieren in de camper te laten.</p>
<p>Iets wijzigen of afzeggen? Bel of app 06 38 07 46 07.</p>
<p>We kijken ernaar uit u bij de ${esc(EVENT.naam)} te verwelkomen!</p>
</div></div>`;
  const van = `"Reserveringen ${EVENT.naam}" <${SMTP_USER}>`;
  let gelukt = false;
  try {
    await transport.sendMail({ from: van, to: r.mail, replyTo: MAIL_KOPIE || SMTP_USER, subject: `Uw tafel is geboekt – ${EVENT.naam}`, text: tekstMail, html });
    gelukt = true;
  } catch (e) { console.error("Mail aan gast mislukt:", e.message); }
  if (kopie) try {
    await transport.sendMail({
      from: van, to: MAIL_KOPIE || SMTP_USER, replyTo: r.mail,
      subject: `Nieuwe reservering ${EVENT.naam}: ${r.naam} (${pers})`,
      text: `${r.naam} heeft gereserveerd: ${pers} aan ${plek}.\nE-mail: ${r.mail}\nTelefoon: ${r.tel || "-"}\nOpmerking: ${r.opm || "-"}${gelukt ? "" : "\n\nLet op: de bevestiging aan de gast kon niet worden verstuurd."}`,
    });
  } catch (e) { console.error("Kopie aan eigenaar mislukt:", e.message); }
  return gelukt;
}

export default async (req) => {
  const store = getStore({ name: "kerst", consistency: "strong" });
  const url = new URL(req.url);
  const pin = url.searchParams.get("pin");
  // Beheer kan een oudere lijst bekijken met ?lijst=diner; gasten gebruiken altijd het huidige evenement
  // Beheer kan een oudere lijst bekijken met ?lijst=diner; nieuwe boekingen gaan altijd naar het huidige evenement
  const KEY = (req.method !== "POST" && pin !== null && LIJSTEN[url.searchParams.get("lijst")]) || EVENT.key;

  const lees = async () => {
    const r = await store.getWithMetadata(KEY, { type: "json" });
    return { lijst: r?.data?.lijst || [], etag: r?.etag };
  };
  // Schrijft alleen als niemand er tussendoor iets heeft veranderd; anders opnieuw proberen.
  const schrijf = (lijst, etag) =>
    store.setJSON(KEY, { lijst }, etag ? { onlyIfMatch: etag } : { onlyIfNew: true });

  if (req.method === "GET") {
    const { lijst } = await lees();
    if (pin !== null) {
      if (!pinOk(pin)) return json({ fout: "Onjuiste pincode." }, 401);
      return json({ lijst });
    }
    return json({ bezet: bezet(lijst), geblokkeerd: EVENT.geblokkeerd, naam: EVENT.naam, wanneer: EVENT.wanneer, ...status() });
  }

  if (req.method === "POST") {
    // Met de pincode is het een boeking vanuit beheer: altijd toegestaan, ook buiten de openingstijden
    const beheer = pin !== null;
    if (beheer && !pinOk(pin)) return json({ fout: "Onjuiste pincode." }, 401);
    const st = status();
    if (!beheer && !st.open) return json({ fout: st.melding, melding: st.melding, gesloten: true }, 403);
    let body;
    try { body = await req.json(); } catch { return json({ fout: "Ongeldige aanvraag." }, 400); }
    const r = controleer(body, beheer);
    if (r.fout) return json({ fout: r.fout }, 400);
    if (beheer) r.door = "beheer";
    if (!beheer && Object.keys(r.stoelen).some((t) => EVENT.geblokkeerd.includes(Number(t))))
      return json({ fout: "Deze tafel is niet te reserveren." }, 400);

    for (let poging = 0; poging < 5; poging++) {
      const { lijst, etag } = await lees();
      const b = bezet(lijst);
      const botsing = Object.entries(r.stoelen).some(([t, s]) => s.some((i) => (b[t] || []).includes(i)));
      if (botsing) return json({ fout: "Een of meer van je stoelen zijn net door iemand anders gereserveerd.", bezet: b }, 409);
      const nieuw = { id: crypto.randomUUID(), tijd: new Date().toISOString(), ...r };
      const res = await schrijf([...lijst, nieuw], etag);
      if (res.modified) {
        const mail = nieuw.mail ? await stuurMail(nieuw, !beheer) : false;
        return json({ ok: true, id: nieuw.id, personen: r.personen, mail });
      }
    }
    return json({ fout: "Het is even druk. Probeer het over een paar seconden nog eens." }, 503);
  }

  if (req.method === "DELETE") {
    if (!pinOk(pin)) return json({ fout: "Onjuiste pincode." }, 401);
    const id = url.searchParams.get("id");
    for (let poging = 0; poging < 5; poging++) {
      const { lijst, etag } = await lees();
      const rest = lijst.filter((x) => x.id !== id);
      if (rest.length === lijst.length) return json({ ok: true });
      const res = await schrijf(rest, etag);
      if (res.modified) return json({ ok: true });
    }
    return json({ fout: "Probeer het nog eens." }, 503);
  }

  return json({ fout: "Niet toegestaan." }, 405);
};

export const config = { path: "/api/reserveringen" };
