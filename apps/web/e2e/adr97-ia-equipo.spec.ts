// E2E de ADR-97 («La IA y tu equipo») contra la API y la web COMPILADAS: la tarjeta de Analítica con datos sembrados, en escritorio y en teléfono, sin desborde y con contraste AA.
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { auditContrast } from './contrast';
import { createAccount, state, uiLogin as login, uniqueEmail } from './support';

/** Dos conversaciones de ayer: una que atendió la IA y otra que atendió la persona, una cita de la IA y un pase a una persona. */
async function seed(email: string): Promise<void> {
  const db = new pg.Client({ connectionString: state().adminDbUrl });
  await db.connect();
  try {
    const { org, me } = (await db.query(`SELECT m.organization_id AS org, u.id AS me FROM users u JOIN organization_members m ON m.user_id = u.id WHERE u.email = $1`, [email])).rows[0] as { org: string; me: string };
    const channel = (await db.query(`INSERT INTO channel_accounts(organization_id, id, provider, name) VALUES ($1, gen_random_uuid(), 'meta_cloud', 'Ventas') RETURNING id`, [org])).rows[0].id as string;
    const chat = async (name: string, who: 'ai' | 'human', waitSeconds: number): Promise<{ contact: string; conversation: string }> => {
      const contact = (await db.query(`INSERT INTO contacts(id, organization_id, name, owner_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`, [org, name, me])).rows[0].id as string;
      const conversation = (await db.query(`INSERT INTO conversations(id, organization_id, contact_id, channel_account_id, status, owner_id, assigned_at, peer_id) VALUES (gen_random_uuid(), $1, $2, $3, 'working', $4, now(), $5) RETURNING id`, [org, contact, channel, me, `5939710${waitSeconds}`])).rows[0].id as string;
      await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, 'in', 'contact', 'text', 'Hola', 'received', now() - interval '1 day')`, [org, conversation, channel]);
      await db.query(`INSERT INTO messages(id, organization_id, conversation_id, channel_account_id, direction, sender_type, kind, body, status, sent_at) VALUES (gen_random_uuid(), $1, $2, $3, 'out', $4, 'text', 'Hola', 'sent', now() - interval '1 day' + make_interval(secs => $5))`, [org, conversation, channel, who, waitSeconds]);
      return { contact, conversation };
    };
    const ai = await chat('Marta', 'ai', 20);
    await chat('Pedro', 'human', 7500);
    await db.query(`INSERT INTO appointments(organization_id, id, contact_id, owner_id, starts_at, kind, status, idempotency_key, created_via) VALUES ($1, gen_random_uuid(), $2, $3, now() + interval '2 days', 'Cita', 'scheduled', 'adr97-cita-1', 'ai')`, [org, ai.contact, me]);
    await db.query(`INSERT INTO audit_logs(id, organization_id, entity_type, entity_id, field, new_value, source) VALUES (gen_random_uuid(), $1, 'conversation', $2, 'ai_agent', '{"status":"handed_off","reason":"requested"}', 'ai')`, [org, ai.conversation]);
  } finally {
    await db.end();
  }
}

for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 360, height: 800 }]) {
  test(`la IA y el equipo en Analítica a ${size.width} px`, async ({ page, request }) => {
    await page.setViewportSize(size);
    const email = await createAccount(request, uniqueEmail(`adr97-${size.width}`));
    await seed(email);
    await login(page, email);
    await expect(page.getByRole('heading', { name: /Hola, / })).toBeVisible();
    await page.goto('/analytics');
    const card = page.getByRole('region', { name: 'La IA y tu equipo' });
    await expect(card.getByRole('rowheader', { name: /Espera típica/ })).toBeVisible();
    await expect(card.getByRole('row', { name: /Espera típica/ })).toContainText('2 h 5 min');
    await expect(card.getByText('El cliente pidió hablar con una persona')).toBeVisible();
    await card.scrollIntoViewIfNeeded();

    // Nada se sale de la pantalla (se mide cada celda: un contenedor puede recortar lo que sobra)
    for (const el of await card.locator('th, td, dt, dd, li').all()) {
      const box = await el.boundingBox();
      if (box) expect(box.x + box.width).toBeLessThanOrEqual(size.width + 1);
    }
    const { low } = await page.evaluate(auditContrast);
    expect(low).toEqual([]);
    await card.screenshot({ path: `test-results/adr97-${size.width}.png` });
  });
}
