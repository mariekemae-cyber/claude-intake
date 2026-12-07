// Verstuurt een ingevuld intakeformulier per mail, via Gmail (zelfde opzet als de Ideeënbus).
// Instellingen in Vercel (Settings → Environment Variables):
//   GMAIL_USER          het Gmail-adres waarmee verstuurd wordt
//   GMAIL_APP_PASSWORD  app-wachtwoord van dat account (16 tekens, geen gewoon wachtwoord)
//   MAIL_TO             waar de formulieren heen gaan (optioneel; anders naar GMAIL_USER)

import nodemailer from "nodemailer";

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
// Eén regel, zonder tekens waarmee je mailkoppen kunt vervalsen
const regel = (s, max) => String(s ?? "").replace(/[\r\n<>"]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

function antwoord(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

async function leesJson(req, maxBytes) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("too_large");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
}

// Eenvoudige rem tegen misbruik: maximaal 5 inzendingen per 10 minuten per adres
const recent = new Map();
function teVaak(ip) {
  const nu = Date.now();
  const lijst = (recent.get(ip) || []).filter((t) => nu - t < 600_000);
  lijst.push(nu);
  recent.set(ip, lijst);
  return lijst.length > 5;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return antwoord(res, 405, { error: "Alleen POST toegestaan" });

  let body;
  try { body = await leesJson(req, 100_000); } catch { return antwoord(res, 413, { error: "Het formulier is te groot." }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return antwoord(res, 400, { error: "Er is niets om te versturen." });
  if (body._honey) return antwoord(res, 200, { ok: true }); // spambot: doen alsof het gelukt is

  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "onbekend";
  if (teVaak(ip)) return antwoord(res, 429, { error: "Te veel inzendingen achter elkaar. Probeer het over een paar minuten opnieuw." });

  const naam = regel(body.Naam, 80);
  const email = regel(body["E-mail"], 120);
  if (!naam) return antwoord(res, 400, { error: "Vul je naam in." });
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) return antwoord(res, 400, { error: "Vul een geldig e-mailadres in." });

  // Alle antwoorden, in de volgorde van het formulier; technische velden (_...) gaan niet mee
  const velden = Object.entries(body)
    .filter(([k, v]) => !k.startsWith("_") && typeof v === "string" && v.trim())
    .slice(0, 80)
    .map(([k, v]) => [regel(k, 80), v.trim().slice(0, 5000)]);

  const niveau = regel(body["Niveau (automatisch ingeschat)"], 60);
  const tijd = regel(body["Tijd in deze taken (schatting)"], 60);
  const datum = new Date().toLocaleString("nl-NL", { timeZone: "Europe/Amsterdam", dateStyle: "long", timeStyle: "short" });
  const onderwerp = `Claude intake – ${naam}${niveau ? ` (${niveau.split(" (")[0]})` : ""}`;

  const F = "'Helvetica Neue',Helvetica,Arial,sans-serif";
  const rijen = velden.map(([k, v]) =>
    `<tr><td style="padding:14px 0;border-bottom:1px solid #E8E4DA"><div style="font-family:${F};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:#8A867C">${esc(k)}</div><div style="margin-top:5px;font-family:${F};font-size:16px;line-height:1.5;color:#141413">${esc(v).replace(/\n/g, "<br>")}</div></td></tr>`).join("");
  const html = `<div style="background:#FAF9F5;padding:24px 12px">
<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;max-width:640px;margin:0 auto;border-collapse:collapse;background:#FFFFFF">
<tr><td style="background:#141413;padding:24px 32px;font-family:${F};font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#FAF9F5">Claude sessie · intake</td></tr>
<tr><td style="padding:28px 32px 8px">
<h1 style="margin:0 0 8px;font-family:Georgia,'Times New Roman',serif;font-weight:400;font-size:28px;line-height:1.2;color:#141413">${esc(naam)}</h1>
<div style="font-family:${F};font-size:14px;color:#8A867C">${esc(datum)}${niveau ? ` · Niveau <strong style="color:#141413">${esc(niveau)}</strong>` : ""}${tijd ? ` · Taken <strong style="color:#141413">${esc(tijd)}</strong>` : ""}</div>
<div style="margin-top:6px;font-family:${F};font-size:14px;color:#8A867C">Antwoord op deze mail gaat naar ${esc(email)}</div>
</td></tr>
<tr><td style="padding:8px 32px 32px"><table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;border-top:1px solid #E8E4DA">${rijen}</table></td></tr>
</table></div>`;
  const tekst = [onderwerp, datum, "", ...velden.map(([k, v]) => `${k}: ${v}`)].join("\n");

  const mock = process.env.MOCK === "1";
  const aan = process.env.MAIL_TO || process.env.GMAIL_USER;
  if (!mock && (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD || !aan)) {
    console.error("Mailinstellingen ontbreken (GMAIL_USER, GMAIL_APP_PASSWORD)");
    return antwoord(res, 500, { error: "Versturen lukt nog niet: de mail is nog niet ingesteld." });
  }

  try {
    const transporter = mock
      ? nodemailer.createTransport({ jsonTransport: true })
      : nodemailer.createTransport({ service: "gmail", auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD } });
    const info = await transporter.sendMail({
      from: `"Claude intake" <${process.env.GMAIL_USER || "test@example.com"}>`,
      to: aan || "test@example.com",
      replyTo: `"${naam}" <${email}>`,
      subject: onderwerp,
      text: tekst,
      html,
    });
    if (mock) console.log("[MOCK]", info.message);
    return antwoord(res, 200, { ok: true });
  } catch (err) {
    console.error("Mail versturen mislukt:", err?.message);
    return antwoord(res, 502, { error: "Versturen lukte niet. Je antwoorden staan er nog; probeer het zo opnieuw." });
  }
}
