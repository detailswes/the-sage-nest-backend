const { formatBookingRef } = require("../bookingRef");

// Copy is fixed by the "Consultation Rating Email" spec v1.2 §3 — do not add
// the expert's name, profession, service or any promotional content.
const COPY = {
  en: {
    subject: "How was your consultation?",
    greeting: (firstName) => `Hi ${firstName},`,
    body: (sessionDate) =>
      `Would you like to leave a rating and a short comment about your consultation on ${sessionDate}? It takes about a minute.`,
    ignore: "If the consultation didn’t take place, just ignore this email.",
    button: "Leave a rating",
    bookingRef: "Booking ref",
    footerAddress: "Sage Nest ApS &middot; CVR 46566181 &middot; Copenhagen, Denmark",
    footerContact: (email) => `Questions? Contact us at <a href="mailto:${email}" style="color:#445446;">${email}</a>`,
    transactional: (email) => `This is a transactional message about your booking, sent from ${email}.`,
  },
  it: {
    subject: "Com’è andata la tua consulenza?",
    greeting: (firstName) => `Ciao ${firstName},`,
    body: (sessionDate) =>
      `ti va di lasciare un voto e un breve commento sulla tua consulenza del ${sessionDate}? Basta un minuto.`,
    ignore: "Se la consulenza non si è svolta, ignora pure questa email.",
    button: "Lascia un voto",
    bookingRef: "Rif. prenotazione",
    footerAddress: "Sage Nest ApS &middot; CVR 46566181 &middot; Copenaghen, Danimarca",
    footerContact: (email) => `Domande? Contattaci a <a href="mailto:${email}" style="color:#445446;">${email}</a>`,
    transactional: (email) => `Questa è una comunicazione di servizio relativa alla tua prenotazione, inviata da ${email}.`,
  },
};

const escapeHtml = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * @param {{
 *   parentFirstName: string, sessionDate: string, bookingId: number,
 *   ratingUrl: string, language?: 'en' | 'it',
 *   clientUrl: string, contactEmail: string, supportEmail: string,
 * }} params
 */
const consultationRatingEmailHtml = ({
  parentFirstName,
  sessionDate,
  bookingId,
  ratingUrl,
  language,
  clientUrl,
  contactEmail,
  supportEmail,
}) => {
  const lang = language === "it" ? "it" : "en";
  const t = COPY[lang];
  const logoUrl = `${clientUrl}/assets/images/Sage-Nest_Final.png`;

  return `
<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${t.subject}</title>
</head>
<body style="margin:0;padding:0;background:#F5F7F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#F5F7F5;padding:40px 16px;">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">

        <tr><td align="center" style="padding-bottom:24px;">
          <img src="${logoUrl}" alt="Sage Nest" width="60" style="display:block;width:60px;height:auto;border:0;" />
        </td></tr>

        <tr><td style="background:#ffffff;border-radius:16px;border:1px solid #c5ceba;padding:40px 36px;">
          <p style="margin:0 0 16px;font-size:15px;color:#445446;line-height:1.6;">${escapeHtml(t.greeting(parentFirstName))}</p>
          <p style="margin:0 0 16px;font-size:15px;color:#5e6d5b;line-height:1.6;">${escapeHtml(t.body(sessionDate))}</p>
          <p style="margin:0 0 28px;font-size:15px;color:#5e6d5b;line-height:1.6;">${escapeHtml(t.ignore)}</p>

          <div style="text-align:center;">
            <a href="${escapeHtml(ratingUrl)}" target="_blank" rel="noopener noreferrer"
               style="display:inline-block;background:#445446;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 28px;border-radius:8px;">
              ${t.button}
            </a>
          </div>
        </td></tr>

        <tr><td style="padding-top:24px;text-align:center;">
          <p style="margin:0 0 8px;font-size:12px;color:#5e6d5b;">${t.bookingRef}: ${formatBookingRef(bookingId)}</p>
          <p style="margin:0 0 4px;font-size:12px;color:#5e6d5b;">${t.footerAddress}</p>
          <p style="margin:0 0 8px;font-size:12px;color:#5e6d5b;">${t.footerContact(supportEmail)}</p>
          <p style="margin:0;font-size:11px;color:#9aa596;">${t.transactional(contactEmail)}</p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
};

const consultationRatingEmailSubject = ({ language }) => COPY[language === "it" ? "it" : "en"].subject;

const consultationRatingEmailText = ({ parentFirstName, sessionDate, bookingId, ratingUrl, language }) => {
  const t = COPY[language === "it" ? "it" : "en"];
  return `${t.greeting(parentFirstName)}\n\n${t.body(sessionDate)}\n\n${t.ignore}\n\n${t.button}: ${ratingUrl}\n\n${t.bookingRef}: ${formatBookingRef(bookingId)}`;
};

module.exports = { consultationRatingEmailHtml, consultationRatingEmailSubject, consultationRatingEmailText };
