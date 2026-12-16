/**
 * THE list of dashboards, read by both the server (permissions) and the browser (sidebar, routes,
 * Admin page checkboxes). Plain data with no imports so either side can load it.
 *
 *   id     permission name, URL prefix (/<id>), API folder (api/<id>/) and key in src/app/dashboards.js
 *   label  shown in the sidebar, breadcrumbs and Admin page
 *   admin  true only for the user-management page: "*" never grants it
 *   grantOnly  a permission, not a page (no sidebar entry): "*" never grants it
 *   implies    another id this one also gives (edit gives view)
 *   pages  the dashboard's pages that can be granted one by one; ids are the page keys in src/app/dashboards.js
 *
 * Page access: a page is granted as "<dashboard>/<page>" (for example "bookings/past"), stored in the same list as the
 * dashboards. A dashboard granted with none of its pages gives every page (so older grants and "*" keep working);
 * granted with some of its pages it gives only those. A page grant also gives its dashboard.
 *
 * Order here is sidebar order. To add a dashboard, see "Adding a dashboard" in README.md.
 */
export const DASHBOARDS = [
  { id: 'advisor', label: 'Advisors', pages: [
    { id: 'root', label: 'Overview' }, { id: 'referrals', label: 'Referrals' }, { id: 'bookingHistory', label: 'Booking History' },
  ] },
  { id: 'hubs', label: 'Hub Management' },
  { id: 'bookings', label: 'Bookings', pages: [
    { id: 'root', label: 'Overview' }, { id: 'past', label: 'Past Bookings' }, { id: 'realtime', label: 'Real-time' }, { id: 'cancelled', label: 'Cancelled Bookings' },
  ] },
  { id: 'utilization', label: 'Advisor Utilization', pages: [
    // Attendance is not here: it has its own permission (utilization_attendance) below.
    { id: 'root', label: 'Utilization' }, { id: 'packages', label: 'Package bands' }, { id: 'rules', label: 'Shift & incentive' },
  ] },
  { id: 'utilization_attendance', label: 'Advisor Utilization: attendance', grantOnly: true, implies: 'utilization', hint: 'Can see the Attendance tab and the attendance notes on the Utilization page (includes viewing Advisor Utilization). Changing attendance also needs the Advisor Utilization edit permission' },
  { id: 'utilization_edit', label: 'Advisor Utilization: edit', grantOnly: true, implies: 'utilization', hint: 'Can save shift, incentive and package-band changes to BigQuery (includes viewing it)' },
  { id: 'hubs_edit', label: 'Hub Management: edit', grantOnly: true, implies: 'hubs', hint: 'Can add and edit hubs and move advisors between hubs (includes viewing Hub Management)' },
  { id: 'hiring', label: 'Hiring' },
  { id: 'hiring_edit', label: 'Hiring: edit', grantOnly: true, implies: 'hiring', hint: 'Can add, edit and delete requirements, candidates, interview rounds and interviews (includes viewing Hiring)' },
  { id: 'partners', label: 'Partners', pages: [
    { id: 'root', label: 'Overview' }, { id: 'networkAnalysis', label: 'Network Analysis' },
  ] },
  { id: 'users', label: 'Customers', pages: [
    { id: 'root', label: 'Overview' }, { id: 'customer', label: 'Customer Details' }, { id: 'retentionAnalysis', label: 'Retention Analysis' },
  ] },
  { id: 'products', label: 'Product & Pricing' },
  { id: 'products_edit', label: 'Product Management: edit', grantOnly: true, implies: 'products', hint: 'Can save and undo changes in Product Management (includes viewing it)' },
  { id: 'admin', label: 'Admin', admin: true, hint: 'Can manage users and access' },
];

export const DASHBOARD_IDS = DASHBOARDS.map((d) => d.id);
/** What "*" grants: every dashboard except admin and the edit-only permissions. */
export const DATA_DASHBOARD_IDS = DASHBOARDS.filter((d) => !d.admin && !d.grantOnly).map((d) => d.id);

/** The grant id of one page: "bookings/past". */
export const pageGrant = (dashboard, page) => `${dashboard}/${page}`;
/** Every page grant id, in dashboard then page order. */
export const PAGE_GRANT_IDS = DASHBOARDS.flatMap((d) => (d.pages || []).map((p) => pageGrant(d.id, p.id)));
/** Every id a grant list may hold: dashboards and permissions first, then pages. */
export const GRANT_IDS = [...DASHBOARD_IDS, ...PAGE_GRANT_IDS];

/** The grantable pages of a dashboard ([] when it is not split into pages). */
export const pagesOf = (dashboard) => DASHBOARDS.find((d) => d.id === dashboard)?.pages || [];

/** Adds what each grant implies (products_edit -> products, bookings/past -> bookings). Returns ids in canonical order. */
export function withImplied(ids) {
  const set = new Set(ids);
  DASHBOARDS.forEach((d) => {
    if (d.implies && set.has(d.id)) set.add(d.implies);
    if ((d.pages || []).some((p) => set.has(pageGrant(d.id, p.id)))) set.add(d.id);
  });
  return GRANT_IDS.filter((id) => set.has(id));
}

/** Drops page grants whose dashboard is not in the list (unticking a dashboard removes its pages). */
export function withoutOrphanPages(ids) {
  const set = new Set(ids);
  return ids.filter((id) => !id.includes('/') || set.has(id.split('/')[0]));
}

/**
 * Whether a grant list may open one page of a dashboard. A dashboard granted with none of its pages gives all of
 * them; with some, only those. A page the dashboard does not list (or no page) only needs the dashboard.
 */
export function canOpenPage(grants, dashboard, page) {
  const list = grants || [];
  if (!list.includes(dashboard)) return false;
  const pages = pagesOf(dashboard);
  if (!page || !pages.some((p) => p.id === page)) return true;
  const picked = pages.filter((p) => list.includes(pageGrant(dashboard, p.id)));
  return picked.length === 0 || picked.some((p) => p.id === page);
}
