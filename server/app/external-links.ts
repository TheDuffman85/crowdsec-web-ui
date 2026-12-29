import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type { DashboardAuth } from '../app-auth';
import type { CrowdsecDatabase } from '../database';
import type { InstanceAccess } from './instance-access';
import {
  MAX_EXTERNAL_LINKS,
  ExternalLinkValidationError,
  defaultExternalLinkInput,
  isExternalLinkPlace,
  validateExternalLink,
  type ExternalLink,
  type ExternalLinkInput,
} from '../../shared/external-links';

type HonoContext = any;

interface ExternalLinkRow {
  id: string;
  name: string;
  url: string;
  description: string | null;
  enabled: number;
  places_json: string;
  time_padding_minutes: number;
  instance_ids_json: string | null;
  created_at: string;
  updated_at: string;
}

const SELECT_COLUMNS = 'id, name, url, description, enabled, places_json, time_padding_minutes, instance_ids_json, created_at, updated_at';

function parseStrings(json: string | null): string[] | null {
  if (json === null) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : null;
  } catch {
    return null;
  }
}

function toLink(row: ExternalLinkRow): ExternalLink {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    description: row.description,
    enabled: row.enabled !== 0,
    places: (parseStrings(row.places_json) ?? []).filter(isExternalLinkPlace),
    time_padding_minutes: row.time_padding_minutes,
    instance_ids: parseStrings(row.instance_ids_json),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listExternalLinks(database: CrowdsecDatabase): ExternalLink[] {
  const rows = database.db.query(`SELECT ${SELECT_COLUMNS} FROM external_links ORDER BY sort_order, created_at, id`).all() as ExternalLinkRow[];
  return rows.map(toLink);
}

function getExternalLink(database: CrowdsecDatabase, id: string): ExternalLink | null {
  const row = database.db.query(`SELECT ${SELECT_COLUMNS} FROM external_links WHERE id = ?`).get(id) as ExternalLinkRow | null | undefined;
  return row ? toLink(row) : null;
}

async function readBody(context: HonoContext): Promise<Record<string, unknown> | null> {
  const body = await context.req.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

function validationResponse(context: HonoContext, error: ExternalLinkValidationError) {
  return context.json({ error: error.message, code: error.code, values: error.values }, 400);
}

/**
 * Registers the external link routes. Every signed-in user reads the links of the instances they
 * may see; only users who manage settings change them.
 */
export function registerExternalLinkRoutes(options: {
  app: Hono;
  basePath: string;
  database: CrowdsecDatabase;
  auth: DashboardAuth;
  instanceAccess: InstanceAccess;
  configuredInstanceIds: () => string[];
  ensureCanManageSettings: (context: HonoContext) => Response | null;
  writeDatabase: <T>(operation: () => T) => Promise<T>;
}): void {
  const { app, basePath, database, auth, instanceAccess, configuredInstanceIds, ensureCanManageSettings, writeDatabase } = options;
  const root = `${basePath}/api/external-links`;

  const parseInput = (body: Record<string, unknown>): ExternalLinkInput => validateExternalLink(body, configuredInstanceIds());

  app.get(root, auth.ensureAuth, (context) => {
    const allLinks = listExternalLinks(database);
    if (auth.getPermissions(context).can_manage_settings) return context.json({ links: allLinks });
    const links = allLinks.filter((link) => link.enabled);
    // Users limited to some instances neither get the links of other instances nor learn their IDs.
    const scope = instanceAccess.scope(context);
    if (!scope) return context.json({ links });
    const visible = links.flatMap((link) => {
      if (!link.instance_ids) return [link];
      const instanceIds = link.instance_ids.filter((id) => scope.includes(id));
      return instanceIds.length > 0 ? [{ ...link, instance_ids: instanceIds }] : [];
    });
    return context.json({ links: visible });
  });

  app.post(root, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const body = await readBody(context);
    if (!body) return context.json({ error: 'Invalid request body' }, 400);
    let input: ExternalLinkInput;
    try {
      input = parseInput(body);
    } catch (error) {
      if (error instanceof ExternalLinkValidationError) return validationResponse(context, error);
      throw error;
    }

    const result = await writeDatabase(() => {
      const existing = listExternalLinks(database);
      // The default links are always there, so they do not use up the limit.
      if (existing.filter((link) => !defaultExternalLinkInput(link.id)).length >= MAX_EXTERNAL_LINKS) return null;
      const id = randomUUID();
      const now = new Date().toISOString();
      database.db.query(`
        INSERT INTO external_links (${SELECT_COLUMNS}, sort_order)
        SELECT ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, COALESCE(MAX(sort_order), -1) + 1 FROM external_links
      `).run(
        id,
        input.name,
        input.url,
        input.description,
        JSON.stringify(input.places),
        input.time_padding_minutes,
        input.instance_ids ? JSON.stringify(input.instance_ids) : null,
        now,
        now,
      );
      return getExternalLink(database, id);
    });
    if (!result) return context.json({ error: `At most ${MAX_EXTERNAL_LINKS} external links can be added` }, 409);
    return context.json(result, 201);
  });

  // Registered before /:id, which would otherwise also match it.
  app.put(`${root}/order`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const body = await readBody(context);
    const ids = body?.ids;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
      return context.json({ error: 'ids must be a list of link IDs' }, 400);
    }
    const result = await writeDatabase(() => {
      const existing = listExternalLinks(database).map((link) => link.id);
      // The order must name every link once, so a list loaded before another change cannot drop one.
      if (ids.length !== existing.length || new Set(ids).size !== ids.length || ids.some((id) => !existing.includes(id as string))) {
        return null;
      }
      const update = database.db.query('UPDATE external_links SET sort_order = ? WHERE id = ?');
      database.db.transaction(() => {
        (ids as string[]).forEach((id, index) => update.run(index, id));
      })();
      return listExternalLinks(database);
    });
    if (!result) return context.json({ error: 'The links changed meanwhile; reload and try again' }, 409);
    return context.json({ links: result });
  });

  app.put(`${root}/:id`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const body = await readBody(context);
    if (!body) return context.json({ error: 'Invalid request body' }, 400);
    let input: ExternalLinkInput;
    try {
      input = parseInput(body);
    } catch (error) {
      if (error instanceof ExternalLinkValidationError) return validationResponse(context, error);
      throw error;
    }
    const id = context.req.param('id');
    const result = await writeDatabase(() => {
      const changes = database.db.query(`
        UPDATE external_links
        SET name = ?, url = ?, description = ?, places_json = ?, time_padding_minutes = ?, instance_ids_json = ?, updated_at = ?
        WHERE id = ?
      `).run(
        input.name,
        input.url,
        input.description,
        JSON.stringify(input.places),
        input.time_padding_minutes,
        input.instance_ids ? JSON.stringify(input.instance_ids) : null,
        new Date().toISOString(),
        id,
      ).changes;
      return changes ? getExternalLink(database, id) : null;
    });
    if (!result) return context.json({ error: 'External link not found' }, 404);
    return context.json(result);
  });

  app.put(`${root}/:id/enabled`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const enabled = (await readBody(context))?.enabled;
    if (typeof enabled !== 'boolean') return context.json({ error: 'enabled must be a boolean' }, 400);
    const id = context.req.param('id');
    const result = await writeDatabase(() => {
      database.db.query('UPDATE external_links SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, new Date().toISOString(), id);
      return getExternalLink(database, id);
    });
    if (!result) return context.json({ error: 'External link not found' }, 404);
    return context.json(result);
  });

  app.delete(`${root}/:id`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const id = context.req.param('id');
    if (defaultExternalLinkInput(id)) return context.json({ error: 'Default links cannot be deleted, only disabled' }, 400);
    const deleted = await writeDatabase(() => database.db.query('DELETE FROM external_links WHERE id = ?').run(id).changes);
    if (!deleted) return context.json({ error: 'External link not found' }, 404);
    return context.json({ success: true });
  });
}
