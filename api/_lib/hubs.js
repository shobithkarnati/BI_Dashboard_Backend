/**
 * Hub Management (POST /api/hubs/save): hubs and which hub each advisor works from. They live in the Advisor Utilization
 * dataset (BQ_UTILIZATION_DATASET), so a move here is what the utilization pages use too. Own routes, own permission.
 *
 *   hubs           hub_id, hub_name, city, is_active
 *   advisors       technician_id, advisor_name, hub_id, phone, valid_from, valid_to  (one row per stay in a hub;
 *                  the current row has valid_to NULL, so a move keeps the history)
 * Who changed what is recorded in the dashboard's change log (api/_lib/changeLog.js); each plan carries the `log`
 * entries for it, written once the save has gone through.
 *
 * The request is one of:
 *   { action: 'createHub', name, city }
 *   { action: 'updateHub', hubId, name?, city?, isActive? }     (a hub with advisors cannot be deactivated)
 *   { action: 'move', technicianIds: [...], toHubId, effectiveFrom: 'yyyy-mm-dd' }
 *     Each advisor's current row ends the day before `effectiveFrom` and a new row starts on it. A move on the
 *     very day the current row started changes that row's hub instead (no empty row is left behind).
 * Every value is checked here and goes in as a query parameter, never into the SQL text. Each save is one
 * BigQuery transaction: all of it is written or none of it.
 */

export class HubError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^\d{1,12}$/;
const NAME_RE = /^[\p{L}\p{N} .,&()'/-]{2,60}$/u;
const CITY_RE = /^[\p{L}\p{N} .'-]{2,40}$/u;
const MAX_MOVE = 200;

const tidy = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

function checkName(v) {
  const name = tidy(v);
  if (!NAME_RE.test(name)) throw new HubError('The hub name must be 2 to 60 characters (letters, numbers and . , & ( ) \' / -).');
  return name;
}
function checkCity(v) {
  const city = tidy(v);
  if (!CITY_RE.test(city)) throw new HubError('The city must be 2 to 40 characters.');
  return city;
}
function checkDay(v, label) {
  if (typeof v !== 'string' || !DAY_RE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) {
    throw new HubError(`${label} must be a date (yyyy-mm-dd).`);
  }
  return v;
}

/** Today's date in India (yyyy-mm-dd). */
export const istToday = (now = Date.now()) => new Date(now + 5.5 * 3600_000).toISOString().slice(0, 10);
const shiftDay = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

/** The checked request, or a HubError with a message for the page. `today` bounds the effective date of a move. */
export function checkHubRequest(body, today) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HubError('Nothing to save.');
  switch (body.action) {
    case 'createHub':
      return { action: 'createHub', name: checkName(body.name), city: checkCity(body.city) };
    case 'updateHub': {
      if (!ID_RE.test(String(body.hubId ?? ''))) throw new HubError('Choose a hub.');
      const out = { action: 'updateHub', hubId: String(body.hubId) };
      if (body.name !== undefined) out.name = checkName(body.name);
      if (body.city !== undefined) out.city = checkCity(body.city);
      if (body.isActive !== undefined) {
        if (typeof body.isActive !== 'boolean') throw new HubError('Active must be true or false.');
        out.isActive = body.isActive;
      }
      if (out.name === undefined && out.city === undefined && out.isActive === undefined) throw new HubError('Nothing to change.');
      return out;
    }
    case 'move': {
      const ids = body.technicianIds;
      if (!Array.isArray(ids) || ids.length < 1) throw new HubError('Choose at least one advisor.');
      if (ids.length > MAX_MOVE) throw new HubError(`Move at most ${MAX_MOVE} advisors at a time.`);
      const clean = [...new Set(ids.map((i) => String(i ?? '')))];
      if (clean.some((i) => !ID_RE.test(i))) throw new HubError('An advisor id is not valid.');
      if (!ID_RE.test(String(body.toHubId ?? ''))) throw new HubError('Choose the hub to move to.');
      const effectiveFrom = checkDay(body.effectiveFrom, 'The date of the move');
      if (effectiveFrom > shiftDay(today, 365)) throw new HubError('The date of the move is too far ahead.');
      if (effectiveFrom < shiftDay(today, -365 * 3)) throw new HubError('The date of the move is too far back.');
      return { action: 'move', technicianIds: clean, toHubId: String(body.toHubId), effectiveFrom };
    }
    default:
      throw new HubError('This action is not supported.');
  }
}

const NAME_OK = /^[A-Za-z0-9_.-]+$/;

/** Fully qualified table names for a project and dataset (both checked: they are put in the SQL text). */
export function hubTables(project, dataset) {
  if (!NAME_OK.test(String(project)) || !NAME_OK.test(String(dataset))) throw new HubError('Hub Management is not set up correctly on the server.', 500);
  const t = (n) => `\`${project}.${dataset}.${n}\``;
  return { hubs: t('hubs'), advisors: t('advisors') };
}

/** Normalises a hub name for the duplicate check. */
const key = (s) => tidy(s).toLowerCase();

/**
 * Checks the request against what the tables hold now and builds the transaction.
 * `q(sql, params, types)` reads rows; returns { sql, params, types, summary } for `dml`, or throws HubError.
 */
export async function planHubSave(q, tables, req, { by, today }) {
  const wrap = (statements, extra) => ({
    sql: ['BEGIN TRANSACTION;', ...statements.map((st) => st.sql), 'COMMIT TRANSACTION;'].join('\n'),
    params: Object.assign({}, ...statements.map((st) => st.params)),
    types: Object.assign({}, ...statements.map((st) => st.types ?? {})),
    ...extra,
  });
  const entry = (e) => ({ by, ...e });

  if (req.action === 'createHub') {
    const hubs = await q(`SELECT hub_name, city FROM ${tables.hubs}`);
    if (hubs.some((h) => key(h.hub_name) === key(req.name) && key(h.city) === key(req.city))) throw new HubError(`There is already a hub called ${req.name} in ${req.city}.`, 409);
    return wrap([
      {
        sql: `INSERT INTO ${tables.hubs} (hub_id, hub_name, city, is_active)
SELECT CAST(IFNULL(MAX(SAFE_CAST(hub_id AS INT64)), 0) + 1 AS STRING), @name, @city, TRUE FROM ${tables.hubs};`,
        params: { name: req.name, city: req.city },
      },
    ], { summary: { created: req.name }, log: [entry({ label: `Added hub ${req.name} (${req.city})`, entityType: 'hub', entityId: '', field: 'row', op: 'ADD', newValue: { name: req.name, city: req.city } })] });
  }

  if (req.action === 'updateHub') {
    const hubs = await q(`SELECT hub_id, hub_name, city, is_active FROM ${tables.hubs}`);
    const hub = hubs.find((h) => String(h.hub_id) === req.hubId);
    if (!hub) throw new HubError('That hub does not exist.', 404);
    const name = req.name ?? hub.hub_name;
    const city = req.city ?? hub.city;
    if (hubs.some((h) => String(h.hub_id) !== req.hubId && key(h.hub_name) === key(name) && key(h.city) === key(city))) throw new HubError(`There is already a hub called ${name} in ${city}.`, 409);
    if (req.isActive === false && hub.is_active !== false) {
      const [{ n }] = await q(`SELECT COUNT(*) AS n FROM ${tables.advisors} WHERE hub_id = @hub AND valid_to IS NULL`, { hub: req.hubId });
      if (n > 0) throw new HubError(`${hub.hub_name} still has ${n} advisor${n === 1 ? '' : 's'}. Move them to another hub first.`, 409);
    }
    const sets = [];
    const params = { hub: req.hubId };
    if (req.name !== undefined) { sets.push('hub_name = @name'); params.name = req.name; }
    if (req.city !== undefined) { sets.push('city = @city'); params.city = req.city; }
    if (req.isActive !== undefined) { sets.push('is_active = @active'); params.active = req.isActive; }
    const what = [req.name !== undefined && `name ${hub.hub_name} -> ${req.name}`, req.city !== undefined && `city ${hub.city} -> ${req.city}`, req.isActive !== undefined && (req.isActive ? 'activated' : 'deactivated')].filter(Boolean).join('; ');
    return wrap([
      { sql: `UPDATE ${tables.hubs} SET ${sets.join(', ')} WHERE hub_id = @hub;`, params },
    ], {
      summary: { updated: hub.hub_name },
      log: [
        req.name !== undefined && entry({ label: `${hub.hub_name}: name ${hub.hub_name} -> ${name}`, entityType: 'hub', entityId: req.hubId, field: 'hub_name', oldValue: hub.hub_name, newValue: name }),
        req.city !== undefined && entry({ label: `${hub.hub_name}: city ${hub.city} -> ${city}`, entityType: 'hub', entityId: req.hubId, field: 'city', oldValue: hub.city, newValue: city }),
        req.isActive !== undefined && entry({ label: `${hub.hub_name}: ${req.isActive ? 'activated' : 'deactivated'}`, entityType: 'hub', entityId: req.hubId, field: 'is_active', oldValue: String(hub.is_active !== false), newValue: String(req.isActive) }),
      ].filter(Boolean),
    });
  }

  // move
  const hubs = await q(`SELECT hub_id, hub_name, is_active FROM ${tables.hubs} WHERE hub_id = @to`, { to: req.toHubId });
  if (!hubs.length) throw new HubError('The hub to move to does not exist.', 404);
  if (hubs[0].is_active === false) throw new HubError(`${hubs[0].hub_name} is not active. Activate it first.`, 409);
  const current = await q(
    `SELECT technician_id, advisor_name, hub_id, valid_from FROM ${tables.advisors} WHERE technician_id IN UNNEST(@ids) AND valid_to IS NULL`,
    { ids: req.technicianIds }, { ids: ['STRING'] },
  );
  const byId = new Map(current.map((r) => [String(r.technician_id), r]));
  const missing = req.technicianIds.filter((id) => !byId.has(id));
  if (missing.length) throw new HubError(`These advisors are not in any hub: ${missing.slice(0, 10).join(', ')}.`, 404);
  const already = current.filter((r) => String(r.hub_id) === req.toHubId);
  if (already.length) throw new HubError(`${already.map((r) => r.advisor_name).slice(0, 5).join(', ')} ${already.length === 1 ? 'is' : 'are'} already in ${hubs[0].hub_name}.`, 409);
  const tooEarly = current.filter((r) => String(r.valid_from) > req.effectiveFrom);
  if (tooEarly.length) {
    const latest = tooEarly.map((r) => String(r.valid_from)).sort().at(-1);
    throw new HubError(`The date of the move cannot be before ${latest}, when ${tooEarly.length === 1 ? 'that advisor' : 'one of the advisors'} joined the current hub.`, 409);
  }
  const ids = req.technicianIds;
  const params = { ids, to: req.toHubId, eff: req.effectiveFrom };
  const types = { ids: ['STRING'], eff: 'DATE' };
  const statements = [
    // The new stays first (from the rows still open), then the old ones end the day before, then same-day moves just change the hub.
    { sql: `INSERT INTO ${tables.advisors} (technician_id, advisor_name, hub_id, phone, valid_from, valid_to)
SELECT technician_id, advisor_name, @to, phone, @eff, NULL FROM ${tables.advisors} WHERE technician_id IN UNNEST(@ids) AND valid_to IS NULL AND valid_from < @eff;`, params, types },
    { sql: `UPDATE ${tables.advisors} SET valid_to = DATE_SUB(@eff, INTERVAL 1 DAY) WHERE technician_id IN UNNEST(@ids) AND valid_to IS NULL AND valid_from < @eff;`, params: {} },
    { sql: `UPDATE ${tables.advisors} SET hub_id = @to WHERE technician_id IN UNNEST(@ids) AND valid_to IS NULL AND valid_from = @eff;`, params: {} },
  ];
  const names = new Map((await q(`SELECT hub_id, hub_name FROM ${tables.hubs}`)).map((h) => [String(h.hub_id), h.hub_name]));
  const log = current.map((r) => {
    const from = names.get(String(r.hub_id)) ?? `hub ${r.hub_id}`;
    return entry({
      label: `${r.advisor_name}: ${from} -> ${hubs[0].hub_name} from ${req.effectiveFrom}`, entityType: 'advisor', entityId: String(r.technician_id),
      field: 'hub_id', oldValue: String(r.hub_id), newValue: req.toHubId, startAt: req.effectiveFrom,
    });
  });
  return wrap(statements, { summary: { moved: ids.length, to: hubs[0].hub_name, effectiveFrom: req.effectiveFrom }, log });
}
