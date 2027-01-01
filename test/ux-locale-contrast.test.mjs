import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { waitFor, withBrowser } from '../scripts/benchmark-browser.mjs';
import { contrastRatio, THEME_PRESETS, validateBrandingContrast } from '../dist/shared/branding.js';
import { formatWeight, kgToLb, lbToKg, parseWeightInUnit } from '../dist/shared/weight.js';

const localized = { locale: 'en-GB', currency: 'GBP', time_zone: 'Europe/London',
  date_format: 'DMY', time_format: '24h', weight_unit: 'lb' };

test('staff and portal appointment badges and keyboard controls meet contrast thresholds', async () => {
  const css = await readFile(new URL('../web/style.css', import.meta.url), 'utf8');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map(([, selector, declarations]) => ({
    selector: selector.trim(),
    properties: Object.fromEntries(declarations.split(';').filter(declaration => declaration.includes(':'))
      .map(declaration => declaration.trim().split(/:\s*/, 2))),
  }));
  const dark = ':root[data-theme="dark"]';
  const styles = (selector) => rules.find(rule => rule.selector === selector)?.properties;
  const tokens = styles(':root');
  const darkTokens = { ...tokens, ...styles(dark) };
  const color = (value, vars) => {
    assert.ok(value, 'missing color declaration');
    const resolved = /^var\((--[\w-]+)\)$/.exec(value);
    const hex = resolved ? vars[resolved[1]] : value;
    if (hex === 'white') return '#ffffff';
    if (/^#[0-9a-f]{3}$/i.test(hex)) return hex.replace(/([0-9a-f])/gi, '$1$1');
    assert.match(hex, /^#[0-9a-f]{6}$/i);
    return hex;
  };
  const minimum = (a, b, threshold, name) => assert.ok(contrastRatio(a, b) >= threshold, name);
  const statuses = ['booked', 'confirmed', 'checked_in', 'in_room', 'with_doctor', 'ready_for_checkout', 'checked_out', 'no_show', 'cancelled'];
  for (const theme of ['light', 'dark']) {
    const vars = theme === 'dark' ? darkTokens : tokens;
    const badgeRules = rules.filter(rule => rule.selector.startsWith(dark) === (theme === 'dark'));
    const defaults = badgeRules.find(rule => theme === 'dark' ? rule.selector.startsWith(dark + ' :is(.badge,') : rule.selector === '.badge').properties;
    for (const status of statuses) {
      const selector = new RegExp('\\.badge-' + status + '(?![\\w-])');
      const specific = badgeRules.find(rule => selector.test(rule.selector));
      if (status !== 'booked') assert.ok(specific, theme + ' ' + status + ' colors');
      const badge = { ...defaults, ...specific?.properties };
      minimum(color(badge.color, vars), color(badge.background, vars), 4.5, theme + ' ' + status);
    }
  }
  const sidebarFocus = color(styles('.sidebar :focus-visible')['outline-color'], tokens);
  const defaultSidebar = /,\s*(#[\da-f]{6})\)/i.exec(tokens['--forest'])[1];
  for (const sidebar of [defaultSidebar, ...Object.values(THEME_PRESETS).map(preset => preset.sidebar_color)]) {
    minimum(sidebarFocus, sidebar, 3, 'sidebar focus ring on ' + sidebar);
  }
  const controls = styles('input, select, textarea');
  minimum(color(controls.border.split(' ').at(-1), tokens), color(controls.background, tokens), 3, 'input border');
  const focus = styles(':focus-visible').outline.split(' ').at(-1);
  minimum(color(focus, tokens), '#ffffff', 3, 'light focus ring');
  minimum(color(focus, darkTokens), darkTokens['--surface'], 3, 'dark focus ring');
  const menuTokens = { ...tokens, ...styles('.console-shell, .staff-login') };
  const darkMenuTokens = { ...menuTokens, ...styles(dark + ' :is(.console-shell, .staff-login)') };
  for (const [theme, vars] of [['light', menuTokens], ['dark', darkMenuTokens]]) {
    const menu = color(styles('.queue-menu').background, vars);
    const hover = color(styles('.queue-menu-item:not(:disabled):is(:hover, :focus-visible)').background, vars);
    minimum(color(styles('.queue-menu-label').color, vars), menu, 4.5, theme + ' queue menu heading');
    for (const selector of ['.queue-menu-item', '.queue-menu-item.is-danger']) {
      minimum(color(styles(selector).color, vars), menu, 4.5, theme + ' ' + selector);
      minimum(color(styles(selector).color, vars), hover, 4.5, theme + ' hovered ' + selector);
    }
  }
});

test('status badges have non-color cues and shared dialogs have unique accessible names', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { Badge, Dialog, SkipLink } = await vite.ssrLoadModule('/web/ui.tsx');
  const { OnlineBooking } = await vite.ssrLoadModule('/web/online-booking.tsx');
  const { labels } = await vite.ssrLoadModule('/web/api.ts');
  for (const [status, label] of Object.entries(labels)) {
    const badge = renderToStaticMarkup(createElement(Badge, { status }));
    assert.ok(badge.includes('<span aria-hidden="true" class="badge-cue">'));
    assert.ok(badge.endsWith('</span>' + label + '</span>'));
  }
  const markup = renderToStaticMarkup(createElement('div', null,
    createElement(Dialog, { title: 'First dialog', hint: 'First description', onClose() {} }),
    createElement(Dialog, { title: 'Second dialog', onClose() {} })));
  const dialogs = [...markup.matchAll(/<dialog aria-labelledby="([^"]+)"(?: aria-describedby="([^"]+)")?>(.*?)<\/dialog>/g)];
  assert.equal(dialogs.length, 2);
  assert.notEqual(dialogs[0][1], dialogs[1][1]);
  assert.ok(dialogs[0][3].includes('<h2 id="' + dialogs[0][1] + '">First dialog</h2>'));
  assert.ok(dialogs[0][3].includes('<p id="' + dialogs[0][2] + '">First description</p>'));
  assert.equal(dialogs[1][2], undefined);
  assert.ok(dialogs[1][3].includes('<h2 id="' + dialogs[1][1] + '">Second dialog</h2>'));
  assert.match(renderToStaticMarkup(createElement(SkipLink)), /href="#main-content">Skip to main content<\/a>/);
  assert.match(renderToStaticMarkup(createElement(OnlineBooking)), /<\/nav><\/header><main id="main-content" tabindex="-1">/);
});

test('Overview queues show clinic-local appointment status, empty and unavailable states', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { Overview } = await vite.ssrLoadModule('/web/overview.tsx');
  const appointment = { id: 'appointment-1', patient_id: 'patient-1', patient: 'Maple', client: 'Olivia Bennett',
    species: 'dog', type: 'Wellness', provider: 'Dr. Chen', status: 'checked_in', starts_at: '2026-07-23T13:00:00Z',
    deposit_required_cents: 3000, has_visit: true };
  const render = props => renderToStaticMarkup(createElement(Overview, {
    clinic: { ...localized, today: '2026-07-23' },
    user: { permissions: ['appointments.read', 'appointments.status', 'clinical.read', 'clinical.tasks'] },
    rows: [appointment], onChange() {}, revision: 0, connection: 'connecting', pending: false, unavailable: false, ...props,
  }));
  const markup = render();
  assert.match(markup, /appointment queue/);
  assert.match(markup, />14:00<\/time>/);
  assert.match(markup, /href="#chart\/patient-1">Maple<\/a>/);
  assert.match(markup, /Checked in/);
  assert.match(markup, /aria-haspopup="menu" aria-expanded="false">Actions<span class="sr-only"> for Maple/);
  assert.doesNotMatch(markup, /role="menu"|Messages|href="#visit\/appointment-1"|Change status/);
  assert.match(markup, /Loading clinic census/);
  assert.match(markup, /Loading staff tasks/);
  assert.match(markup, /<dt>Today’s visits<\/dt><dd>1<\/dd>/);
  assert.match(markup, /<dt>Waiting<\/dt><dd>1<\/dd>/);
  assert.match(markup, /<dt>In exam<\/dt><dd>0<\/dd>/);
  assert.match(markup, /<dt>Ready for checkout<\/dt><dd>0<\/dd>/);
  assert.match(markup, /<dt>Pending labs<\/dt><dd>.*?>Loading<\/span>/);
  assert.match(markup, /<dt>Pending refills<\/dt><dd>.*?>Loading<\/span>/);
  assert.doesNotMatch(markup, /Deposit|Revenue|30\.00/);
  const otherStatuses = ['with_doctor', 'in_room', 'ready_for_checkout', 'checked_out', 'no_show', 'cancelled'];
  const statuses = render({ rows: [appointment, ...otherStatuses.map(status => ({ ...appointment, id: status, status }))] });
  assert.match(statuses, /<dt>Today’s visits<\/dt><dd>5<\/dd>/);
  assert.match(statuses, /<dt>In exam<\/dt><dd>2<\/dd>/);
  assert.match(statuses, /<dt>Ready for checkout<\/dt><dd>1<\/dd>/);
  assert.match(render({ rows: [] }), /No appointments for this day/);
  assert.match(render({ rows: [] }), /<dt>Today’s visits<\/dt><dd>0<\/dd>/);
  assert.match(render({ rows: [], pending: true }), /Loading appointments/);
  assert.match(render({ rows: [], pending: true }), /<dt>Today’s visits<\/dt><dd>.*?>Loading<\/span>/);
  assert.match(render({ rows: [], unavailable: true }), /Appointment queue unavailable/);
  assert.match(render({ rows: [], unavailable: true }), /<dt>Today’s visits<\/dt><dd>.*?>Unavailable<\/span>/);
  assert.doesNotMatch(render({ user: { permissions: ['clinical.tasks'] } }), /appointment queue|Clinic census/);
  assert.doesNotMatch(render({ user: { permissions: ['appointments.read'] } }), /Overdue tasks|#chart\/|#visit\/|Change status/);
  assert.doesNotMatch(render({ user: { permissions: ['clinical.tasks'] } }), /Daily operations|Pending lab results|Prescription refills|inpatient board/i);
  assert.doesNotMatch(render({ user: { permissions: ['appointments.read'] } }), /Pending lab|Pending refill|Prescription refills|href="#inpatient"/);
  assert.doesNotMatch(render({ user: { permissions: ['clinical.read'] } }), /Today’s visits|appointment queue|Clinic census|href="#board"/);
});

test('Overview refetches overdue tasks without access to board events', async t => {
  const vite = await createServer({ configFile: false, server: { host: '127.0.0.1', port: 0, ws: false },
    plugins: [{ name: 'overview-test', configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url !== '/') return next();
        const html = await server.transformIndexHtml('/', `<div id="root"></div><script type="module">
          import { createElement } from 'react';
          import { createRoot } from 'react-dom/client';
          import { Overview } from '/web/overview.tsx';
          const interval = window.setInterval;
          window.setInterval = (callback, ms) => interval(callback, ms === 30_000 ? 100 : ms);
          window.requestedPaths = [];
          window.fetch = async (path) => {
            window.requestedPaths.push(path);
            if (path !== '/api/v1/clinical-tasks?status=overdue') throw new Error('Unexpected request: ' + path);
            return window.taskResults === null ? Response.json({ message: 'Tasks unavailable' }, { status: 500 })
              : Response.json(window.taskResults);
          };
          window.taskResults = [{ id: 'task-1', title: 'Call Maple', due_on: '2026-07-22', patient: 'Maple',
            assignee: 'Dr. Chen', appointment_id: 'appointment-1' }];
          createRoot(document.querySelector('#root')).render(createElement(Overview, {
            clinic: { today: '2026-07-23' }, user: { permissions: ['clinical.tasks'] }, revision: 0, connection: 'connecting',
          }));
        </script>`);
        res.setHeader('Content-Type', 'text/html');
        res.end(html);
      });
    } }],
  });
  t.after(() => vite.close());
  await vite.listen();
  await withBrowser('http://127.0.0.1:' + vite.httpServer.address().port, async browser => {
    await browser.navigate();
    await browser.wait('initial task', () => document.querySelector('.console-tasks li')?.textContent.includes('Call Maple'));
    await browser.evaluate(() => { window.taskResults = []; });
    await browser.wait('completed task removed', () => document.body.textContent.includes('No overdue staff tasks.'));
    await browser.evaluate(() => { window.taskResults = null; });
    await browser.wait('tasks request error', () => document.querySelector('[role=alert]')?.textContent.includes('Tasks unavailable'));
    assert.deepEqual(await browser.evaluate(() => [...new Set(window.requestedPaths)]), ['/api/v1/clinical-tasks?status=overdue']);
  });
});

test('Overview clinical worklists reuse authorized live counts and distinguish empty queues from failed reads', async t => {
  const vite = await createServer({ configFile: false, server: { host: '127.0.0.1', port: 0, ws: false },
    plugins: [{ name: 'overview-worklists-test', configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url !== '/') return next();
        const html = await server.transformIndexHtml('/', `<div id="root"></div><script type="module">
          import { createElement } from 'react';
          import { createRoot } from 'react-dom/client';
          import { Overview } from '/web/overview.tsx';
          const interval = window.setInterval;
          window.setInterval = (callback, ms) => interval(callback, ms === 30_000 ? 100 : ms);
          window.requestedPaths = [];
          window.results = {
            'board/on-site': { patients: [
              { patient_id: 'p1', patient: 'Maple', kind: 'appointment', area: 'exam', physical_location: 'Exam room 2', status: 'with_doctor' },
              { patient_id: 'p2', patient: 'Fig', kind: 'inpatient', area: 'boarding', physical_location: 'Recovery · Kennel 3' },
              { patient_id: 'p3', patient: 'Biscuit', kind: 'appointment', area: 'lobby', physical_location: 'Lobby', status: 'checked_in' },
            ] },
            'labs/queue?scope=all&status=pending_review': Array.from({ length: 5 }, (_, i) => ({
              id: 'lab' + i, patient_id: 'p1', patient_name: 'Maple', panel_name: 'CBC', abnormal_count: 1, critical_count: 1,
            })),
            'refill-requests?status=pending': [{ id: 'rx1', patient: 'Fig', drug: 'Gabapentin', client: 'Marcus Lee' }],
            'inpatient/admissions': [{ id: 'ad1', patient: 'Clover', ward: 'Recovery', kennel_code: '4', deposit_amount_minor: '5000' }],
          };
          window.fetch = async (path) => {
            const key = path.slice('/api/v1/'.length);
            window.requestedPaths.push(key);
            if (!(key in window.results)) throw new Error('Unexpected request: ' + path);
            const data = window.results[key];
            return data === null ? Response.json({ message: 'Queue read failed' }, { status: 500 }) : Response.json(data);
          };
          const root = createRoot(document.querySelector('#root'));
          window.renderOverview = (permissions) => root.render(createElement(Overview, {
            clinic: { today: '2026-07-23' }, user: { permissions }, rows: [], revision: 0, connection: 'live',
          }));
          window.renderOverview(['appointments.read']);
        </script>`);
        res.setHeader('Content-Type', 'text/html');
        res.end(html);
      });
    } }],
  });
  t.after(() => vite.close());
  await vite.listen();
  await withBrowser('http://127.0.0.1:' + vite.httpServer.address().port, async browser => {
    await browser.navigate();
    await browser.wait('room snapshot', () => document.querySelector('#console-rooms-heading')?.closest('section').textContent.includes('Exam room 2'));
    assert.deepEqual(await browser.evaluate(() => window.requestedPaths), ['board/on-site']);
    assert.deepEqual(await browser.evaluate(() =>
      [...document.querySelectorAll('.console-worklist-items strong')].map(node => node.textContent)), ['Maple', 'Fig']);

    await browser.evaluate(() => window.renderOverview(['appointments.read', 'clinical.read']));
    await browser.wait('live lab and refill counts', () =>
      [...document.querySelectorAll('.console-kpis dd')].map(node => node.textContent).join() === '0,0,0,0,5,1');
    assert.deepEqual(await browser.evaluate(() =>
      [...document.querySelectorAll('[aria-labelledby="console-labs-heading"] li')].map(node => node.textContent)), Array(4).fill('MapleCBCCritical'));
    assert.equal(await browser.evaluate(() => document.querySelector('.console-worklist-items a').getAttribute('href')), '#chart/p1');
    assert.equal(await browser.evaluate(() => document.querySelector('[aria-labelledby="console-refills-heading"] li').textContent), 'FigGabapentin · Marcus LeePending');
    assert.deepEqual(await browser.evaluate(() =>
      [...document.querySelectorAll('.console-worklist footer a')].map(node => node.getAttribute('href'))), ['#labs', '#refills', '#board', '#inpatient']);

    await browser.evaluate(() => {
      window.results['labs/queue?scope=all&status=pending_review'] = [];
      window.results['refill-requests?status=pending'] = null;
    });
    await browser.wait('poll shows an empty lab queue and a refill error', () =>
      document.body.textContent.includes('No lab results waiting for review.') &&
      document.querySelector('[role=alert]')?.textContent.includes('Queue read failed'));
    assert.deepEqual(await browser.evaluate(() =>
      [...document.querySelectorAll('.console-kpis dd')].slice(-2).map(node => node.textContent)), ['0', '—Unavailable']);

    await browser.evaluate(() => {
      window.requestedPaths = [];
      window.renderOverview(['clinical.read']);
    });
    await browser.wait('clinical-only ward snapshot', () => document.querySelector('[aria-labelledby="console-rooms-heading"]').textContent.includes('Recovery · Kennel 4'));
    assert.equal(await browser.evaluate(() => window.requestedPaths.includes('board/on-site')), false);
    assert.doesNotMatch(await browser.evaluate(() => document.body.textContent), /Deposit|Revenue|Balance|5000|50\.00/i);
  });
});

test('contrast, locale and weight display helpers', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { formatDate, formatDateTime, formatDay, formatRelativeTime, formatTime, money, setStaffLocale } = await vite.ssrLoadModule('/web/api.ts');
  assert.equal(contrastRatio('#000000', '#ffffff'), 21);
  assert.equal(contrastRatio('#ffffff', '#ffffff'), 1);
  for (const preset of Object.values(THEME_PRESETS)) assert.ok(validateBrandingContrast(preset).every(pair => pair.passes));
  assert.equal(lbToKg(1), 0.45359237);
  assert.equal(kgToLb(lbToKg(13)), 13);
  assert.equal(parseWeightInUnit('22,046', 'lb'), 10);
  assert.equal(parseWeightInUnit('5.125', 'kg'), 5.125);
  for (const raw of ['', 'invalid', '0', '99999', '1.0001']) assert.equal(parseWeightInUnit(raw, 'lb'), null);
  assert.equal(formatWeight(5, 'lb', 'de-DE'), '11,023 lb (5 kg)');
  assert.equal(formatWeight(5, 'kg'), '5 kg (11.023 lb)');
  assert.equal(formatDay('2026-07-23', localized), 'Thursday, 23 Jul 2026');
  assert.equal(formatDay('2026-07-23', { ...localized, date_format: 'YMD', time_zone: 'America/Chicago' }), 'Thursday, 2026 Jul 23');
  assert.equal(formatDate('2026-12-22', localized), '22 Dec 2026');
  assert.equal(formatDate('2026-12-22', { ...localized, date_format: 'MDY' }), 'Dec 22, 2026');
  assert.equal(formatDate('2026-12-22', { ...localized, date_format: 'YMD' }), '2026 Dec 22');
  const chicago = { ...localized, time_zone: 'America/Chicago' };
  assert.equal(formatDate('2026-12-22T01:00:00Z', chicago), '21 Dec 2026');
  assert.equal(formatDate('2026-12-22', { ...localized, locale: 'fr-FR' }), '22 déc. 2026');
  assert.equal(formatDate('2026-12-22', { ...localized, locale: 'ja-JP', date_format: 'YMD' }), '2026 12月 22');
  assert.equal(formatTime('2026-07-23T18:30:00Z', localized), '19:30');
  assert.equal(formatTime('2026-12-22T09:30:00Z', localized), '09:30');
  assert.equal(formatTime('14:30:59', chicago), '14:30');
  assert.match(formatTime('14:30', { ...chicago, locale: 'en-US', time_format: '12h' }), /^2:30\sPM$/);
  assert.equal(formatDateTime('2026-12-22T14:30:00Z', localized), '22 Dec 2026 14:30');
  assert.equal(formatDateTime('2026-12-22 14:30', chicago), '22 Dec 2026 14:30');
  assert.equal(formatDateTime('2026-12-22 25:30', chicago), '—');
  setStaffLocale(chicago);
  try {
    assert.equal(formatDay('2026-12-22T01:00:00Z'), 'Monday, 21 Dec 2026');
    assert.equal(formatDay('2026-12-22T01:00:00Z', 'UTC'), 'Tuesday, 22 Dec 2026');
    assert.equal(formatTime('2026-12-22T20:30:00Z'), '14:30');
  } finally { setStaffLocale(); }
  const now = '2026-12-22T14:30:00Z';
  assert.equal(formatRelativeTime('2026-12-22T14:29:45Z', now, localized), 'just now');
  assert.equal(formatRelativeTime('2026-12-22T14:15:00Z', now, localized), '15 min ago');
  assert.equal(formatRelativeTime('2026-12-22T11:30:00Z', now, localized), '3 h ago');
  assert.equal(formatRelativeTime('2026-12-20T14:30:00Z', now, localized), '2 d ago');
  assert.equal(formatRelativeTime('2026-12-22T15:30:00Z', now, localized), 'in 1 h');
  assert.equal(formatRelativeTime(now, now, { ...localized, locale: 'fr-FR' }), 'maintenant');
  for (const format of [formatDate, formatDay, formatTime, formatDateTime, formatRelativeTime]) {
    assert.equal(format(''), '—');
    assert.equal(format('not a date'), '—');
  }
  assert.equal(money(12345, localized.currency, localized.locale), '£123.45');
});

test('parked tasks are separated by account and support empty storage and write failures', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { readParkedTasks, saveParkedTasks } = await vite.ssrLoadModule('/web/drafts.ts');
  const entries = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const task = { id: 'first', route: 'checkout/visit', label: 'Checkout · Maple', parkedAt: '2026-07-23T18:30:00Z' };
  assert.deepEqual(readParkedTasks('first'), []);
  assert.equal(saveParkedTasks('first', [task]), true);
  assert.deepEqual(readParkedTasks('first'), [task]);
  assert.deepEqual(readParkedTasks('second'), []);
  assert.equal(saveParkedTasks('first', []), true);
  assert.deepEqual(readParkedTasks('first'), []);
  t.mock.method(globalThis.localStorage, 'setItem', () => { throw new Error('Storage quota exceeded'); });
  assert.equal(saveParkedTasks('first', [task]), false);
  assert.deepEqual(readParkedTasks('first'), []);
});

test('checkout tenders and estimate lines stay scoped to the account and appointment', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { clearUserDrafts, estimateDraftKey, hasUserDrafts, invoiceDraftKey, readDraft, writeDraft } = await vite.ssrLoadModule('/web/drafts.ts');
  const storage = {
    getItem(key) { return this[key] ?? null; },
    setItem(key, value) { this[key] = value; },
    removeItem(key) { delete this[key]; },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous);
    else delete globalThis.sessionStorage;
  });
  const estimate = { version: 0, lines: [{ key: 1, item_id: 'item', low_quantity: 1, high_quantity: 2 }], level: 'standard', expiry: '2026-07-23' };
  const checkout = { lines: [], method: 'cash', payments: [{ id: 1, method: 'cash', amount: '7.25' }] };
  const estimateKey = estimateDraftKey('first', 'visit');
  const checkoutKey = invoiceDraftKey('first', 'visit');
  assert.equal(readDraft(estimateKey), undefined);
  assert.equal(hasUserDrafts('first'), false);
  assert.equal(writeDraft(estimateKey, estimate), true);
  assert.equal(writeDraft(checkoutKey, checkout), true);
  assert.deepEqual(readDraft(estimateKey), estimate);
  assert.deepEqual(readDraft(checkoutKey), checkout);
  assert.equal(readDraft(invoiceDraftKey('second', 'visit')), undefined);
  assert.equal(readDraft(estimateDraftKey('first', 'other')), undefined);
  assert.equal(hasUserDrafts('first'), true);
  assert.equal(hasUserDrafts('second'), false);
  clearUserDrafts('first');
  assert.equal(readDraft(estimateKey), undefined);
  assert.equal(readDraft(checkoutKey), undefined);
  t.mock.method(storage, 'setItem', () => { throw new Error('Storage quota exceeded'); });
  assert.equal(writeDraft(estimateKey, estimate), false);
});

test('an estimate revision link takes precedence over a local draft until editing is requested', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { estimateDraftState } = await vite.ssrLoadModule('/web/billing.tsx');
  assert.equal(estimateDraftState(2, 2, 1, false), 'linked');
  assert.equal(estimateDraftState(2, 2, 1, true), 'edit');
  assert.equal(estimateDraftState(2, 2, undefined, false), 'edit');
  assert.equal(estimateDraftState(undefined, 2, 1, false), 'none');
  assert.equal(estimateDraftState(0, 0, undefined, false), 'edit');
  assert.equal(estimateDraftState(1, 2, undefined, false), 'outdated');
  assert.equal(estimateDraftState(1, 2, 1, true), 'outdated');
  assert.equal(estimateDraftState(undefined, 2, undefined, false), 'none');
});

test('park and undo shortcut letters match macOS Option keys and ordinary keyboard input', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { matchesLetter } = await vite.ssrLoadModule('/web/shortcuts.ts');
  assert.equal(matchesLetter({ key: 'π', code: 'KeyP' }, 'p'), true);
  assert.equal(matchesLetter({ key: 'Ω', code: 'KeyZ' }, 'z'), true);
  assert.equal(matchesLetter({ key: 'P', code: '' }, 'p'), true);
  assert.equal(matchesLetter({ key: 'z', code: '' }, 'z'), true);
  assert.equal(matchesLetter({ key: 'y', code: 'KeyZ' }, 'z'), false);
  assert.equal(matchesLetter({ key: 'z', code: 'KeyY' }, 'z'), true);
  assert.equal(matchesLetter({ key: 'π', code: 'KeyP' }, 'z'), false);
  assert.equal(matchesLetter({ key: '', code: '' }, 'p'), false);
});

test('clinic branding, location preferences and reversible board moves via HTTP', { timeout: 50000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_ux_locale_' + randomBytes(8).toString('hex');
  const adminDb = new pg.Client({ connectionString: url.href });
  await adminDb.connect();
  let server;
  try {
    await adminDb.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? 3001) + 94);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 200 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    const base = 'http://127.0.0.1:' + port + '/api/v1/';
    await waitFor(() => fetch(base + 'clinic', { method: 'HEAD' }).then(() => true, () => false), 'local clinic API');
    async function call(path, status = 200, method = 'GET', body, cookie) {
      const response = await fetch(base + path, { method,
        headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(result)}`);
      return { result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }
    const login = email => call('auth/login', 200, 'POST', { email, password: 'demo1234' });
    const { cookie: admin } = await login('admin@willowcreek.vet');
    const { cookie: frontDesk } = await login('avery@willowcreek.vet');
    await t.test('the PIMS shell stays consistent when navigating away from overview', async () => {
      const [name, value] = admin.split('=');
      await withBrowser('http://127.0.0.1:' + port, async browser => {
        await browser.cookie({ name, value });
        await browser.navigate('#overview');
        await browser.wait('clinic overview', () => document.querySelector('.console-queue tbody tr') !== null);
        const shellColors = () => ['.sidebar', '.shell'].map(selector => getComputedStyle(document.querySelector(selector)).backgroundColor);
        const palette = await browser.evaluate(shellColors);
        assert.deepEqual(palette, ['rgb(20, 35, 57)', 'rgb(238, 242, 246)']);
        const trigger = '.console-queue tbody tr:first-child [aria-haspopup=menu]';
        const rowHeight = () => document.querySelector('.console-queue tbody tr').getBoundingClientRect().height;
        const originalHeight = await browser.evaluate(rowHeight);
        await browser.click(trigger);
        await browser.wait('floating actions menu', () => !!document.querySelector('[role=menu] [role=menuitem]'));
        assert.equal(await browser.evaluate(rowHeight), originalHeight);
        assert.equal(await browser.evaluate(() => getComputedStyle(document.querySelector('.queue-menu')).position), 'fixed');
        await browser.click('.queue-menu-item', 'Messages');
        await browser.wait('messages dialog after menu closes', () => !!document.querySelector('dialog[open]') && !document.querySelector('.queue-menu'));
        await browser.click('dialog [aria-label="Close dialog"]');
        await browser.click(trigger);
        await browser.click('.console-queue th:first-child');
        await browser.wait('actions close on outside click', () => !document.querySelector('.queue-menu'));
        await browser.click('.sidebar a[href="#schedule"]');
        await browser.wait('schedule workspace', () => location.hash === '#schedule' && document.querySelector('.workspace main .table-patient') !== null);
        assert.deepEqual(await browser.evaluate(shellColors), palette);
      });
    });
    await t.test('rejects low contrast and accepts each preset and a valid custom theme', async () => {
      const { result: branding } = await call('branding');
      const { result: failure } = await call('branding', 400, 'PUT',
        { ...branding, theme_preset: 'custom', primary_color: '#ffffff', accent_color: branding.sidebar_color }, admin);
      assert.match(failure.message, /Sidebar accent.*1\.000:1.*White button text.*1\.000:1.*4\.5:1/);
      assert.deepEqual((await call('branding')).result, branding);
      for (const [id, { label, ...palette }] of Object.entries(THEME_PRESETS)) {
        assert.equal((await call('branding', 200, 'PUT', { ...branding, ...palette, theme_preset: id }, admin)).result.theme_preset, id);
      }
      assert.equal((await call('branding', 200, 'PUT', { ...branding, theme_preset: 'custom', primary_color: '#273568' }, admin)).result.theme_preset, 'custom');
    });
    await t.test('guards, validates, saves, audits and exposes location preferences', async () => {
      const endpoint = 'clinic/localization';
      const original = (await call(endpoint, 200, 'GET', undefined, admin)).result;
      assert.equal(original.weight_unit, 'kg');
      assert.equal(original.locale, 'en-US');
      await call(endpoint, 401);
      await call(endpoint, 403, 'GET', undefined, frontDesk);
      await call(endpoint, 403, 'PUT', localized, frontDesk);
      for (const bad of [{ locale: 'not_a_locale' }, { currency: 'JPY' }, { time_zone: 'Moon/Base' }, { weight_unit: 'st' },
        { date_format: 'YM' }, { time_format: 'hourly' }]) {
        await call(endpoint, 400, 'PUT', { ...localized, ...bad }, admin);
      }
      const { result: rejected } = await call(endpoint, 400, 'PUT', localized, admin);
      assert.match(rejected.message, /Clinic currency cannot be changed once billing records exist/);
      assert.deepEqual((await call(endpoint, 200, 'GET', undefined, admin)).result, original);
      const updated = { ...localized, currency: original.currency };
      try {
        assert.deepEqual((await call(endpoint, 200, 'PUT', updated, admin)).result, updated);
        assert.deepEqual((await call(endpoint, 200, 'GET', undefined, admin)).result, updated);
        const { result: clinic } = await call('clinic', 200, 'GET', undefined, frontDesk);
        for (const [key, value] of Object.entries(updated)) assert.equal(clinic[key], value);
        const { result: config } = await call('online-booking/config');
        const { result: { dev_token: token } } = await call('portal/magic-link', 200, 'POST', { email: 'olivia@example.test' });
        const { cookie: portal } = await call('portal/verify', 200, 'POST', { token });
        const { result: summary } = await call('portal/summary', 200, 'GET', undefined, portal);
        for (const key of ['locale', 'time_zone', 'date_format', 'time_format', 'currency']) {
          assert.equal(config[key], updated[key]);
          assert.equal(summary[key], updated[key]);
        }
        const db = new pg.Client({ connectionString: url.href });
        await db.connect();
        try {
          const { rows: [event] } = await db.query("SELECT metadata FROM audit.event WHERE action='clinic.localization_updated'");
          assert.deepEqual(event.metadata, updated);
        } finally { await db.end(); }
      } finally { await call(endpoint, 200, 'PUT', original, admin); }
    });
    await t.test('reverts only a current move by its actor and preserves the clinical visit', async () => {
      const { result: { today } } = await call('clinic', 200, 'GET', undefined, admin);
      const { result: appointments } = await call('appointments?date=' + today, 200, 'GET', undefined, admin);
      const original = appointments.find(row => row.status === 'checked_in');
      assert.ok(original?.has_visit);
      const status = `appointments/${original.id}/status`;
      const undo = status + '/undo';
      await call(undo, 400, 'POST', {}, admin);
      await call(undo, 409, 'POST', { version: original.version }, admin);
      const { result: moved } = await call(status, 200, 'POST', { version: original.version, status: 'in_room' }, admin);
      await call(undo, 409, 'POST', { version: moved.version }, frontDesk);
      await call(undo, 409, 'POST', { version: original.version }, admin);
      const { result: restored } = await call(undo, 200, 'POST', { version: moved.version }, admin);
      assert.equal(restored.status, 'checked_in');
      assert.equal(restored.version, moved.version + 1);
      const { result: loaded } = await call(`appointments/${original.id}`, 200, 'GET', undefined, admin);
      assert.equal(loaded.has_visit, true);
      assert.equal(loaded.status, original.status);
      await call(undo, 409, 'POST', { version: restored.version }, admin);
    });
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    try { await adminDb.query('DROP DATABASE IF EXISTS ' + dbName); }
    finally { await adminDb.end(); }
  }
});
