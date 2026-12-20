// Reserveringen voor het kerstdiner, opgeslagen in Netlify Blobs.
//
// GET    /api/reserveringen            -> { bezet: { "1": [0,1], ... } }   (openbaar, zonder namen)
// POST   /api/reserveringen            -> nieuwe reservering                (openbaar)
// GET    /api/reserveringen?pin=XXXX   -> alle reserveringen met namen      (beheer)
// DELETE /api/reserveringen?pin=XXXX&id=... -> reservering verwijderen      (beheer)
//
// De pincode voor beheer staat in de omgevingsvariabele BEHEER_PIN (instellen in Netlify).

import { getStore } from "@netlify/blobs";

// Aantal stoelen per tafel. Moet overeenkomen met de plattegrond in index.html.
const CAP = {
  1: 4, 2: 2, 3: 4, 4: 4, 5: 2, 6: 4, 7: 4, 8: 4, 9: 2, 10: 4,
  11: 4, 12: 4, 13: 4, 14: 4, 15: 4, 16: 2, 17: 4, 18: 4, 19: 4,
  20: 4, 21: 4, 22: 4, 23: 4, 24: 4, 25: 4,
};

const KEY = "reserveringen";

// Reserveren is alleen open tussen deze tijden (Nederlandse tijd). Beheer werkt altijd.
const OPEN_VANAF = 13; // 13:00
const OPEN_TOT = 19;   // 19:00

function isOpen() {
  const uur = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Amsterdam", hour: "numeric", hourCycle: "h23",
  }).format(new Date()));
  return uur >= OPEN_VANAF && uur < OPEN_TOT;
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

function controleer(body) {
  const naam = tekst(body?.naam, 80);
  if (!naam) return { fout: "Vul je naam in." };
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
  return { naam, tel, opm, stoelen, personen: totaal };
}

export default async (req) => {
  const store = getStore({ name: "kerst", consistency: "strong" });
  const url = new URL(req.url);
  const pin = url.searchParams.get("pin");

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
    return json({ bezet: bezet(lijst), open: isOpen() });
  }

  if (req.method === "POST") {
    if (!isOpen()) return json({ fout: "Reserveren is gesloten. Vanaf 13:00 kunt u weer reserveren.", gesloten: true }, 403);
    let body;
    try { body = await req.json(); } catch { return json({ fout: "Ongeldige aanvraag." }, 400); }
    const r = controleer(body);
    if (r.fout) return json({ fout: r.fout }, 400);

    for (let poging = 0; poging < 5; poging++) {
      const { lijst, etag } = await lees();
      const b = bezet(lijst);
      const botsing = Object.entries(r.stoelen).some(([t, s]) => s.some((i) => (b[t] || []).includes(i)));
      if (botsing) return json({ fout: "Een of meer van je stoelen zijn net door iemand anders gereserveerd.", bezet: b }, 409);
      const nieuw = { id: crypto.randomUUID(), tijd: new Date().toISOString(), ...r };
      const res = await schrijf([...lijst, nieuw], etag);
      if (res.modified) return json({ ok: true, id: nieuw.id, personen: r.personen });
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
