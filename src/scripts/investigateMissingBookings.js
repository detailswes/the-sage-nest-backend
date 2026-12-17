/**
 * READ-ONLY. Finds paid bookings of an expert that no longer exist in our
 * database, using Stripe (PaymentIntent metadata), the audit log and the Brevo
 * email log. Changes nothing.
 *
 *   node src/scripts/investigateMissingBookings.js Pusceddu
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const prisma = require('../prisma/client');

const mask = (e) => (e ? e.replace(/^(.{2})[^@]*/, '$1***') : '-');
const iso = (s) => new Date(s * 1000).toISOString();

async function brevoEvents(email) {
  const url = `https://api.brevo.com/v3/smtp/statistics/events?limit=100&days=30&sort=asc&email=${encodeURIComponent(email)}`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'api-key': process.env.BREVO_API_KEY } });
  if (!res.ok) throw new Error(`Brevo ${res.status}`);
  return (await res.json()).events || [];
}

async function main() {
  const name = process.argv[2];
  if (!name) return console.log('usage: investigateMissingBookings.js <expert surname>');
  console.log(`Stripe mode: ${process.env.STRIPE_SECRET_KEY.startsWith('sk_live') ? 'LIVE' : 'TEST'} (read-only)`);

  const experts = await prisma.expert.findMany({
    where: { user: { name: { contains: name, mode: 'insensitive' } } },
    include: { user: { select: { id: true, name: true, email: true } }, services: true },
  });

  for (const ex of experts) {
    console.log(`\n===== EXPERT ${ex.id} ${ex.user.name} user=${ex.user.id} acct=${ex.stripe_account_id}`);

    console.log('\n-- services that still exist');
    for (const s of ex.services) {
      console.log(`  service ${s.id} ${s.cluster} "${s.title}" active=${s.is_active} event_start=${s.event_starts_at?.toISOString() || '-'}`);
    }

    const intents = await stripe.paymentIntents
      .search({ query: `metadata['expert_id']:'${ex.id}'`, limit: 100, expand: ['data.latest_charge'] })
      .autoPagingToArray({ limit: 1000 });

    console.log(`\n-- Stripe payments (${intents.length})`);
    const missing = [];
    for (const pi of intents) {
      const bid = Number(pi.metadata.booking_id);
      const row = await prisma.booking.findUnique({ where: { id: bid }, select: { status: true, service_id: true, scheduled_at: true } });
      const ch = pi.latest_charge;
      console.log(`  booking #${bid} ${pi.id} paid=${iso(pi.created)} ${pi.amount / 100} ${pi.currency} pi=${pi.status} refunded=${ch ? ch.amount_refunded / 100 : 0} | DB: ${row ? `${row.status} service=${row.service_id} session=${row.scheduled_at.toISOString()}` : 'ROW MISSING'}`);
      if (!row && pi.status === 'succeeded') missing.push({ bid, parentId: Number(pi.metadata.parent_id) });
    }

    const ids = intents.map((p) => Number(p.metadata.booking_id));
    const logs = await prisma.adminAuditLog.findMany({
      where: {
        OR: [
          { admin_id: ex.user.id },
          { entity_type: 'SERVICE', entity_id: { in: ex.services.map((s) => s.id) } },
          ...ids.map((i) => ({ note: { contains: `#${i}` } })),
        ],
        created_at: { gte: new Date(Date.now() - 45 * 86400000) },
      },
      orderBy: { created_at: 'asc' },
    });
    console.log(`\n-- audit log (${logs.length})`);
    for (const l of logs) console.log(`  ${l.created_at.toISOString()} actor=${l.admin_id} ${l.action} ${l.entity_type}:${l.entity_id} ${l.note || ''}`);

    console.log(`\n-- emails sent (last 30 days) to the ${missing.length} affected booking(s)' parents, and to the expert`);
    const people = [{ label: 'EXPERT', email: ex.user.email }];
    for (const m of missing) {
      const u = await prisma.user.findUnique({ where: { id: m.parentId }, select: { email: true } });
      if (u) people.push({ label: `parent of #${m.bid} (user ${m.parentId})`, email: u.email });
      else console.log(`  parent of #${m.bid}: user ${m.parentId} no longer exists`);
    }
    for (const p of people) {
      console.log(`  ${p.label} ${mask(p.email)}`);
      try {
        for (const e of await brevoEvents(p.email)) {
          if (['requests', 'delivered', 'hardBounces', 'softBounces', 'blocked'].includes(e.event)) {
            console.log(`     ${e.date} ${e.event} "${e.subject}"`);
          }
        }
      } catch (err) {
        console.log(`     could not read email log: ${err.message}`);
      }
    }

    if (ex.stripe_account_id) {
      const bal = await stripe.balance.retrieve({}, { stripeAccount: ex.stripe_account_id });
      const fmt = (a) => a.map((b) => `${b.amount / 100} ${b.currency}`).join(', ');
      console.log(`\n-- expert Stripe balance: available ${fmt(bal.available)} | pending ${fmt(bal.pending)}`);
    }
  }
  if (!experts.length) console.log('No expert found with that name.');
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
