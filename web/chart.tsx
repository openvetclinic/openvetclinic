import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { entryKinds, safetyKinds, type EntryKind } from '../shared/clinical.js';
import { kgToLb, formatWeight } from '../shared/weight.js';
import { localShortcut } from './shortcuts.js';
import { api, can, errorText, formatDate, formatDay, formatDateTime, recallStages, type AuthUser, type Clinic, type Patient, type Recall, type Vaccination } from './api.js';
import { ClinicalAttachments } from './attachments.js';
import { PatientImaging } from './imaging.js';
import { CommunicationLog, SubmittedIntake } from './communications.js';
import { ExportRecord } from './clinical-tools.js';
import { useNavigationWarning } from './drafts.js';
import { PatientLabs, RecentLabOrders, type LabOrder, type LabOrderSummary } from './labs.js';
import { OfflineWorkspace, readOfflineSnapshot, saveOfflineSnapshot, staffScope } from './offline.js';
import { useConfirmPatient } from './patient-context.js';
import { photoTypes, readPhoto } from './photo.js';
import { Prescriptions } from './prescriptions.js';
import { Alert, Dialog, Icon, LoadingSkeleton, PatientBanner, formValues, type WeightReading } from './ui.js';
import { VaccinesAndRecalls } from './vaccines.js';

const timelineLabels = {
  visit: 'Visit', note: 'Clinical note', ...entryKinds, invoice: 'Invoice', recall: 'Preventive care recall', attachment: 'Attachment',
} as const;
type TimelineKind = keyof typeof timelineLabels;
type TimelineEntry = {
  id: string; kind: TimelineKind; title: string; detail: string; venom_code: string | null;
  occurred_on: string; appointment_id: string | null; resolved_at: string | null;
};
type Chart = {
  patient: Patient & { client: string };
  visits: { appointment_id: string; reason: string; starts_at: string }[];
  reminders: { id: string; channel: string; scheduled_at: string; starts_at: string; reason: string }[];
  entries: TimelineEntry[];
  weights: WeightReading[];
  vaccinations: Vaccination[];
  recalls: Recall[];
  recent_labs: LabOrder[];
  insurance_policies: { id: string; insurer: string; policy_number: string }[];
};
type ChartSection = 'summary' | 'timeline' | 'prescriptions' | 'vaccines' | 'labs' | 'attachments' | 'imaging' | 'weights' | 'reminders' | 'communications' | 'identity';
const sections: Record<ChartSection, string> = {
  summary: 'Summary', timeline: 'Timeline', prescriptions: 'Prescriptions', vaccines: 'Vaccines & Recalls',
  labs: 'Labs', attachments: 'Attachments', imaging: 'Imaging',
  weights: 'Weight history', reminders: 'Reminders', communications: 'Communications & intake', identity: 'Demographics',
};
const categories = [
  ['allergy', 'Allergies'], ['alert', 'Safety alerts'], ['problem', 'Active problems'], ['medication', 'Current medications'],
] as const;
const summarySections = [
  ['safety', 'Safety & active list'], ['weight', 'Weight & vitals'], ['visits', 'Visits & timeline'],
  ['labs', 'Labs & diagnostics'], ['vaccines', 'Vaccines & recalls'], ['reminders', 'Due reminders'],
  ['demographics', 'Demographics & insurance'],
] as const;
type SummarySectionKey = typeof summarySections[number][0];
const summaryWeightLimit = 8;

type SummaryEntry = Pick<TimelineEntry, 'kind' | 'id' | 'title' | 'venom_code' | 'occurred_on'> & { detail?: string };
type Summary = Pick<Chart, 'visits' | 'reminders' | 'weights'> & {
  patient: Pick<Patient, 'name' | 'species' | 'alerts'>;
  entries: SummaryEntry[];
  recent_labs: LabOrderSummary[];
};

function patientSummary(chart: Chart): Summary {
  const { name, species, alerts } = chart.patient;
  return {
    patient: { name, species, alerts },
    visits: chart.visits.slice(0, 1),
    reminders: chart.reminders.slice(0, 3),
    weights: chart.weights.slice(0, summaryWeightLimit + 1),
    entries: chart.entries.filter(row => safetyKinds.some(kind => kind === row.kind) || row.kind === 'lab')
      .map(({ kind, id, title, venom_code, occurred_on }) => ({ kind, id, title, venom_code, occurred_on })),
    recent_labs: labOrderSummaries(chart.recent_labs),
  };
}

function labOrderSummaries(orders: LabOrder[]): LabOrderSummary[] {
  return orders.map(({ id, panel_name, provider_name, resulted_at, ordered_at, results, status, abnormal_count, critical_count }) =>
    ({ id, panel_name, provider_name, resulted_at, ordered_at, resultCount: results.length, status, abnormal_count, critical_count }));
}

export function ChartScreen({ id, clinic, user, initialSection }: { id: string; clinic: Clinic; user: AuthUser; initialSection?: string }) {
  const offline = useContext(OfflineWorkspace)?.offline;
  const scope = staffScope(user);
  const [chart, setChart] = useState<Chart>();
  const [section, setSection] = useState<ChartSection>(() =>
    initialSection && Object.hasOwn(sections, initialSection) ? initialSection as ChartSection : 'summary');
  const [filter, setFilter] = useState<TimelineKind | ''>('');
  const [timeline, setTimeline] = useState<{ filter: TimelineKind | ''; revision: number; rows?: TimelineEntry[]; error?: string }>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState<EntryKind>();
  const [exporting, setExporting] = useState(false);
  const [resolve, setResolve] = useState<TimelineEntry>();
  const [image, setImage] = useState<{ title: string; url: string }>();
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const chartNav = useRef<HTMLElement>(null);
  const canWrite = can(user, 'clinical.write');
  const path = 'patients/' + id + '/chart';
  const showTimeline = section === 'summary' || section === 'timeline';
  useEffect(() => {
    if (offline) {
      setEditor(undefined); setExporting(false); setResolve(undefined); setImage(undefined); setSection('summary');
      return;
    }
    let active = true;
    api<Chart>(path, 'GET', undefined, { expectedStaff: user.id }).then(value => {
      if (active) { saveOfflineSnapshot(scope, path, patientSummary(value)); setChart(value); setError(''); }
    })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [scope, user.id, path, revision, offline]);
  useEffect(() => {
    if (offline || !showTimeline) return;
    let active = true;
    api<TimelineEntry[]>(path + '/timeline' + (filter ? '?kind=' + filter : ''), 'GET', undefined, { expectedStaff: user.id })
      .then(rows => { if (active) setTimeline({ filter, revision, rows }); })
      .catch(e => {
        if (active) setTimeline(previous => ({
          filter, revision, error: errorText(e), rows: previous?.filter === filter ? previous.rows : undefined,
        }));
      });
    return () => { active = false; };
  }, [path, user.id, showTimeline, filter, revision, offline]);
  function readSection(next: ChartSection) {
    setSection(next);
    chartNav.current?.querySelector<HTMLButtonElement>(`[data-park-section="${next}"]`)?.focus();
  }
  const drill = (kind: TimelineKind | '' = '') => { setFilter(kind); readSection('timeline'); };
  async function resolveEntry(row: TimelineEntry) {
    setBusy(true); setActionError('');
    try {
      await api(path + '/entries/' + row.id + '/resolve', 'PATCH', {});
      setRevision(value => value + 1);
      setResolve(undefined);
    } catch (e) { setActionError(errorText(e)); } finally { setBusy(false); }
  }
  async function openImage(row: TimelineEntry) {
    setActionError('');
    try {
      const { image_data_url } = await api<{ image_data_url: string | null }>(path + '/images/' + row.id);
      if (image_data_url) setImage({ title: row.title, url: image_data_url });
      else setActionError('No image is attached to this imaging record.');
    } catch (e) { setActionError(errorText(e)); }
  }
  const timelineResult = timeline?.filter === filter ? timeline : undefined;
  const timelinePanel = showTimeline && <TimelinePanel
    compact={section === 'summary'} user={user} clinic={clinic} filter={filter} setFilter={setFilter}
    rows={timelineResult?.rows}
    error={timelineResult?.revision === revision ? timelineResult.error ?? '' : ''}
    actionError={resolve ? '' : actionError} openImage={openImage} openAttachments={() => readSection('attachments')}
    onResolve={row => { setResolve(row); setActionError(''); }} />;
  if (offline) {
    const summary = readOfflineSnapshot<Summary>(scope, path);
    return <>
      <a className="back-link" href="#schedule"><Icon name="back" size={17} /> Back to schedule</a>
      <header className="page-head"><div><div className="eyebrow">CLINICAL RECORD</div>
        <h1>Patient chart</h1><p>Read-only offline summary.</p></div></header>
      {summary ? <>
        <PatientBanner id={id} name={summary.patient.name} species={summary.patient.species} onChart showDetails={false} />
        {summary.patient.alerts && <p className="patient-alert">Alert: {summary.patient.alerts}</p>}
        <SummaryPage data={summary} clinic={clinic} />
      </> : <Alert error="No offline copy of this patient summary. Reconnect to open it." />}
    </>;
  }
  return <>
    <a className="back-link" href="#clients"><Icon name="back" size={17} /> Back to clients &amp; pets</a>
    <header className="page-head"><div><div className="eyebrow">CLINICAL RECORD</div>
      <h1>Patient chart</h1><p>Review the patient summary and longitudinal health record.</p></div>
      {chart && <div className="chart-sections">
        {can(user, 'clinical.export') && <button className="btn" onClick={() => setExporting(true)}>Export record</button>}
        {canWrite && <button className="btn primary" onClick={() => setEditor(filter && filter in entryKinds ? filter as EntryKind : 'allergy')}>
          <Icon name="plus" /> Add chart entry</button>}
      </div>}</header>
    <Alert error={error} />
    {!chart && !error && <LoadingSkeleton label="Loading chart…" />}
    {chart && <>
      {exporting && <ExportRecord patientId={id} patient={chart.patient.name} ownerId={chart.patient.client_id}
        canReadOwner={can(user, 'clients.read')} onClose={() => setExporting(false)} onShare={() => setRevision(v => v + 1)} />}
      <PatientBanner id={id} name={chart.patient.name} species={chart.patient.species} revision={revision} onChart />
      <nav ref={chartNav} className="chart-sections" aria-label="Chart sections">{(Object.keys(sections) as ChartSection[]).map(key =>
        <button className="btn" type="button" key={key} aria-current={section === key ? 'page' : undefined} data-park-section={key}
          {...(key === 'timeline' || key === 'weights' ? localShortcut(key === 'timeline' ? 't' : 'w', sections[key]) : {})} onClick={() => {
          if (key === 'timeline') drill(); else setSection(key);
        }}>{sections[key]}</button>)}</nav>
      {section === 'summary' && <SummaryPage data={chart} clinic={clinic} timeline={timelinePanel} setSection={readSection}
        drill={drill} setTimelineFilter={setFilter} addEntry={canWrite ? setEditor : undefined} />}
      {section === 'timeline' && timelinePanel}
      {section === 'weights' && <section className="panel chart-card"><h2>Weight history</h2><WeightHistory weights={chart.weights} clinic={clinic} detail /></section>}
      {section === 'labs' && <PatientLabs id={id} patient={chart.patient.name} clinic={clinic} user={user}
        onChange={() => setRevision(value => value + 1)} />}
      {section === 'attachments' && <ClinicalAttachments id={id} patient={chart.patient.name} clinic={clinic} user={user}
        onChange={() => setRevision(value => value + 1)} />}
      {section === 'imaging' && <PatientImaging key={id} id={id} patient={chart.patient.name} clinic={clinic} user={user} />}
      {section === 'prescriptions' && <Prescriptions key={id} id={id} patient={chart.patient.name} species={chart.patient.species}
        latestWeight={chart.weights[0]?.weight_kg} user={user} clinic={clinic} onChange={() => setRevision(value => value + 1)} />}
      {section === 'vaccines' && <VaccinesAndRecalls id={id} user={user} today={clinic.today} vaccinations={chart.vaccinations}
        recalls={chart.recalls} onChange={() => setRevision(value => value + 1)} />}
      {section === 'reminders' && <section className="panel chart-card"><h2>Due reminders</h2><Reminders rows={chart.reminders} clinic={clinic} /></section>}
      {section === 'communications' && <div className="billing-stack">
        <CommunicationLog key={id} patientId={id} visits={chart.visits} clinic={clinic} user={user} />
        <SubmittedIntake patientId={id} clinic={clinic} />
      </div>}
      {section === 'identity' && <section className="panel chart-card"><h2>Demographics and identifiers</h2>
        <Demographics patient={chart.patient} policies={chart.insurance_policies} clinic={clinic} />
      </section>}
      {editor && <EntryEditor initial={editor} chart={chart} clinic={clinic} user={user} path={path}
        onClose={() => setEditor(undefined)} onSave={kind => {
          setEditor(undefined); setRevision(value => value + 1); drill(kind);
        }} />}
      {resolve && <Dialog title={`Resolve ${resolve.title}?`} hint="This removes it from the active summary and safety banner; it stays in the timeline."
        onClose={() => { if (!busy) { setResolve(undefined); setActionError(''); } }}>
        <Alert error={actionError} /><div className="dialog-actions">
          <button className="btn" disabled={busy} onClick={() => { setResolve(undefined); setActionError(''); }}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={() => void resolveEntry(resolve)}>Resolve entry</button></div>
      </Dialog>}
      {image && <Dialog title={image.title} onClose={() => setImage(undefined)}><img className="chart-image" src={image.url} alt={image.title} /></Dialog>}
    </>}
  </>;
}

function jumpToSummarySection(section: SummarySectionKey) {
  const heading = document.getElementById('chart-summary-' + section);
  if (!heading) return;
  const banner = heading.closest('main')?.querySelector<HTMLElement>('.sticky-identity');
  const bannerTop = banner ? Number.parseFloat(getComputedStyle(banner).top) || 0 : 0;
  const offset = (banner?.offsetHeight ?? 0) + bannerTop + 16;
  heading.focus({ preventScroll: true });
  window.scrollBy({ top: heading.getBoundingClientRect().top - offset });
}

function SummarySection({ name, action, children }: { name: SummarySectionKey; action?: ReactNode; children: ReactNode }) {
  const id = 'chart-summary-' + name;
  return <section className="panel chart-card chart-summary-section" aria-labelledby={id}>
    <header className="chart-summary-section-head">
      <h2 id={id} tabIndex={-1}>{summarySections.find(([key]) => key === name)?.[1]}</h2>
      {action}
    </header>
    <div className="chart-summary-content">{children}</div>
  </section>;
}

function SummaryPage({ data, clinic, timeline, setSection, drill, setTimelineFilter, addEntry }: {
  data: Chart | Summary; clinic: Clinic; timeline?: ReactNode; setSection?: (section: ChartSection) => void;
  drill?: (kind: TimelineKind) => void; setTimelineFilter?: (kind: TimelineKind) => void; addEntry?: (kind: EntryKind) => void;
}) {
  const chart = 'vaccinations' in data ? data : undefined;
  const lastVisit = data.visits[0];
  const latestWeight = data.weights[0], previousWeight = data.weights[1];
  const weightUnit = clinic.weight_unit ?? 'kg';
  const counts = Object.fromEntries(categories.map(([kind]) => [kind, data.entries.filter(row => row.kind === kind).length]));
  const labEntries = data.entries.filter(row => row.kind === 'lab');
  const labOrders = 'vaccinations' in data ? labOrderSummaries(data.recent_labs) : data.recent_labs;
  const weightFormat = new Intl.NumberFormat(clinic.locale, { maximumFractionDigits: 3 });
  return <div className="patient-summary">
    <nav className="chart-summary-jumps" aria-label="Jump to summary section">
      <strong>Jump to</strong>
      {summarySections.filter(([key]) => chart || (key !== 'vaccines' && key !== 'demographics')).map(([key, title]) =>
        <button key={key} className="btn compact" type="button" onClick={() => jumpToSummarySection(key)}>{title}</button>)}
    </nav>
    <section aria-labelledby="clinical-snapshot" className="chart-snapshot">
      <h2 id="clinical-snapshot">Clinical snapshot</h2>
      <dl className="chart-metrics">
        <div><dt>Latest weight</dt>
          <dd>{latestWeight ? `${weightFormat.format(weightValue(Number(latestWeight.weight_kg), weightUnit))} ${weightUnit}` : 'Not recorded'}</dd>
          {previousWeight && <dd className="chart-metric-note">{weightChange(latestWeight, previousWeight, weightUnit, clinic.locale)} vs prior</dd>}
        </div>
        <div><dt>Safety</dt><dd><span>{counts.allergy}</span> {counts.allergy === 1 ? 'allergy' : 'allergies'}</dd>
          <dd className="chart-metric-note"><span>{counts.alert}</span> chart {counts.alert === 1 ? 'alert' : 'alerts'}</dd></div>
        <div><dt>Active list</dt><dd><span>{counts.problem}</span> {counts.problem === 1 ? 'problem' : 'problems'}</dd>
          <dd className="chart-metric-note"><span>{counts.medication}</span> {counts.medication === 1 ? 'medication' : 'medications'}</dd></div>
        {chart && <div><dt>Preventive care</dt><dd><span>{chart.recalls.length}</span> open {chart.recalls.length === 1 ? 'recall' : 'recalls'}</dd>
          <dd className="chart-metric-note"><span>{chart.vaccinations.length}</span> {chart.vaccinations.length === 1 ? 'vaccination' : 'vaccinations'}</dd></div>}
        <div><dt>Last visit</dt><dd>{lastVisit ? <time dateTime={lastVisit.starts_at}>{formatDate(lastVisit.starts_at, clinic)}</time> : 'No visits yet'}</dd>
          {lastVisit && <dd className="chart-metric-note">{lastVisit.reason}</dd>}</div>
      </dl>
    </section>
    <SummarySection name="safety">
      <div className="chart-summary-grid chart-safety-grid">{categories.map(([kind, label]) => <div className="chart-summary-tile" key={kind}>
        <h3>{label}</h3>
        <ChartItems rows={data.entries.filter(row => row.kind === kind)} empty="None recorded." clinic={clinic} />
        {(setTimelineFilter || addEntry) && <div className="chart-entry-actions">
          {addEntry && <button className="btn compact" type="button" aria-label={`Add ${entryKinds[kind].toLowerCase()}`}
            onClick={() => addEntry(kind)}>Add</button>}
          {setTimelineFilter && <button className="btn compact" type="button" aria-label={`View ${label.toLowerCase()} in timeline`}
            onClick={() => { setTimelineFilter(kind); jumpToSummarySection('visits'); }}>View in timeline</button>}
        </div>}
      </div>)}</div>
    </SummarySection>
    <SummarySection name="weight" action={setSection && <button className="btn compact" type="button" onClick={() => setSection('weights')}>View weight history</button>}>
      <WeightHistory weights={data.weights} clinic={clinic} detail changes limit={summaryWeightLimit} />
    </SummarySection>
    <SummarySection name="visits">
      <div>
        <h3>{chart ? 'Recent visits' : 'Last visit'}</h3>
        {data.visits.length ? <ul className="chart-items chart-visits">{data.visits.slice(0, 3).map(visit =>
          <li key={visit.appointment_id}>
            <div><strong>{visit.reason}</strong><small><time dateTime={visit.starts_at}>{formatDateTime(visit.starts_at, clinic)}</time></small></div>
            {chart && <a className="btn compact" href={'#visit/' + visit.appointment_id}>Open visit</a>}
          </li>)}</ul> : <p className="muted">No visits yet.</p>}
      </div>
      {timeline}
    </SummarySection>
    <SummarySection name="labs" action={setSection && <button className="btn compact" type="button" onClick={() => {
      if (drill && !labOrders.length && labEntries.length) drill('lab');
      else setSection('labs');
    }}>View lab results</button>}>
      <div className="chart-summary-grid">
        <div className="chart-summary-tile"><h3>Recent lab orders</h3>{labOrders.length
          ? <RecentLabOrders orders={labOrders} clinic={clinic} /> : <p className="muted">No lab orders yet.</p>}</div>
        <div className="chart-summary-tile"><h3>Lab chart entries</h3>
          <ChartItems rows={labEntries} empty="No lab entries yet." clinic={clinic} /></div>
      </div>
    </SummarySection>
    {chart && <SummarySection name="vaccines" action={setSection && <button className="btn compact" type="button" onClick={() => setSection('vaccines')}>View vaccines &amp; recalls</button>}>
      <PreventiveCare vaccinations={chart.vaccinations} recalls={chart.recalls} clinic={clinic} />
    </SummarySection>}
    <SummarySection name="reminders"><Reminders rows={data.reminders} clinic={clinic} /></SummarySection>
    {chart && <SummarySection name="demographics"><Demographics patient={chart.patient} policies={chart.insurance_policies} clinic={clinic} /></SummarySection>}
  </div>;
}

function TimelinePanel({ compact, user, clinic, filter, setFilter, rows, error, actionError, openImage, openAttachments, onResolve }: {
  compact: boolean; user: AuthUser; clinic: Clinic; filter: TimelineKind | ''; setFilter: (kind: TimelineKind | '') => void;
  rows?: TimelineEntry[]; error: string; actionError: string; openImage: (row: TimelineEntry) => Promise<void>;
  openAttachments: () => void; onResolve: (row: TimelineEntry) => void;
}) {
  const Heading = compact ? 'h3' : 'h2';
  const EntryHeading = compact ? 'h4' : 'h3';
  return <section className={compact ? 'chart-summary-timeline' : 'panel chart-card'} aria-label="Patient timeline">
    <header><Heading>Patient timeline</Heading><label className="chart-filter">Filter by type<select value={filter}
      onChange={e => setFilter(e.target.value as TimelineKind | '')}>
      <option value="">All record types</option>{(Object.entries(timelineLabels) as [TimelineKind, string][])
        .filter(([kind]) => kind !== 'invoice' || can(user, 'billing.read'))
        .map(([kind, title]) => <option key={kind} value={kind}>{title}</option>)}</select></label></header>
    <Alert error={error || actionError} />
    {rows ? rows.length ? <ol className="timeline">{rows.map(row =>
      <li key={row.kind + row.id}>
        <div className="timeline-meta"><time dateTime={row.occurred_on}>{formatDate(row.occurred_on, clinic)}</time>
          <span className="note-state">{timelineLabels[row.kind]}</span>{row.resolved_at && <span className="note-state">Resolved</span>}</div>
        <EntryHeading>{row.title}{row.venom_code && <small> · VeNom {row.venom_code}</small>}</EntryHeading>
        {row.detail && <p>{row.detail}</p>}
        <div className="chart-entry-actions">
          {row.appointment_id && <a href={`#${row.kind === 'invoice' ? 'checkout' : 'visit'}/${row.appointment_id}`}
            className="btn compact">{row.kind === 'invoice' ? 'Open invoice' : 'Open visit'}</a>}
          {row.kind === 'image' && <button className="btn compact" onClick={() => void openImage(row)}>View image</button>}
          {row.kind === 'attachment' && <button className="btn compact" onClick={openAttachments}>View attachments</button>}
          {can(user, 'clinical.write') && !row.resolved_at && safetyKinds.some(kind => kind === row.kind) &&
            <button className="btn compact" onClick={() => onResolve(row)}>Mark resolved</button>}
        </div>
      </li>)} </ol> : <p className="muted">No timeline entries for this filter.</p> : !error && <p role="status">Loading timeline…</p>}
  </section>;
}

function PreventiveCare({ vaccinations, recalls, clinic }: { vaccinations: Vaccination[]; recalls: Recall[]; clinic: Clinic }) {
  return <div className="chart-summary-grid">
    <div className="chart-summary-tile"><h3>Vaccination history</h3>
      {vaccinations.length ? <ul className="chart-items">{vaccinations.map(row => <li key={row.id}>
        <strong>{row.vaccine_name}</strong>
        <small>Given <time dateTime={row.administered_on}>{formatDate(row.administered_on, clinic)}</time> · {row.signed_at ? 'Signed' : 'Unsigned'}</small>
        <small>{row.due_on ? <>Next due <time dateTime={row.due_on}>{formatDate(row.due_on, clinic)}</time></> : 'No next due date recorded'}</small>
      </li>)}</ul> : <p className="muted">No vaccinations recorded.</p>}
    </div>
    <div className="chart-summary-tile"><h3>Open preventive care recalls</h3>
      {recalls.length ? <ul className="chart-items">{recalls.map(row => {
        const overdue = row.due_on < clinic.today;
        return <li key={row.id}><strong>{row.title}</strong>
          <small>Due <time dateTime={row.due_on}>{formatDate(row.due_on, clinic)}</time></small>
          <span className={`note-state${overdue ? ' chart-recall-overdue' : ''}`}>{overdue ? 'Overdue' : recallStages[row.stage]}</span>
        </li>;
      })}</ul> : <p className="muted">No open preventive care recalls.</p>}
    </div>
  </div>;
}

function Demographics({ patient, policies, clinic }: { patient: Chart['patient']; policies: Chart['insurance_policies']; clinic: Clinic }) {
  return <dl className="chart-demographics">{([
    ['Owner / client', patient.client], ['Birth date', patient.birth_date && formatDate(patient.birth_date, clinic)],
    ['Estimated age at entry', patient.estimated_age_months === null ? null : `${patient.estimated_age_months} months`],
    ['Color / markings', patient.markings], ['Microchip', patient.microchip], ['Rabies tag', patient.rabies_tag],
    ...(policies.length ? [] : [['Insurer', patient.insurer], ['Insurance policy', patient.insurance_policy]]),
  ] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || 'Not recorded'}</dd></div>)}
    {policies.length > 0 && <div><dt>Insurance policies</dt>
      {policies.map(policy => <dd key={policy.id}>{policy.insurer} · {policy.policy_number}</dd>)}
    </div>}</dl>;
}

function ChartItems({ rows, empty, clinic }: { rows: SummaryEntry[]; empty: string; clinic: Clinic }) {
  return rows.length ? <ul className="chart-items">{rows.map(row => <li key={row.id}><strong>{row.title}</strong>
    <small><time dateTime={row.occurred_on}>{formatDate(row.occurred_on, clinic)}</time>
      {row.venom_code && <> · VeNom {row.venom_code}</>}</small>
    {row.detail && <p className="clinical-body">{row.detail}</p>}</li>)}</ul> : <p className="muted">{empty}</p>;
}

function Reminders({ rows, clinic }: { rows: Chart['reminders']; clinic: Clinic }) {
  return rows.length ? <ul className="chart-items">{rows.map(row => <li key={row.id}><strong>{row.reason}</strong>
    <small>{row.channel.toUpperCase()} · <time dateTime={row.scheduled_at}>{formatDateTime(row.scheduled_at, clinic)}</time></small>
  </li>)}</ul> : <p className="muted">No reminders due.</p>;
}

const weightValue = (kg: number, unit: 'kg' | 'lb') => unit === 'lb' ? kgToLb(kg) : kg;

function weightChange(latest: WeightReading, previous: WeightReading, unit: 'kg' | 'lb', locale: string) {
  const change = weightValue(Number(latest.weight_kg) - Number(previous.weight_kg), unit);
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 3, signDisplay: 'exceptZero' });
  return `${format.format(change)} ${unit}`;
}

function WeightHistory({ weights, clinic, detail, changes, limit }: {
  weights: WeightReading[]; clinic: Clinic; detail?: boolean; changes?: boolean; limit?: number;
}) {
  const [selectedUnit, setUnit] = useState<'kg' | 'lb'>();
  const unit = selectedUnit ?? clinic.weight_unit ?? 'kg';
  if (!weights.length) return <p className="muted">No weights recorded yet.</p>;
  const visibleWeights = weights.slice(0, limit);
  const data = [...visibleWeights].reverse().map(row => ({
    ...row, value: weightValue(Number(row.weight_kg), unit), time: Date.parse(row.date),
  }));
  const firstTime = data[0].time;
  const endTime = data.at(-1)!.time;
  const values = data.map(row => row.value);
  const min = Math.min(...values), max = Math.max(...values);
  const points = data.map((row, i) => [
    12 + 336 * (endTime !== firstTime ? (row.time - firstTime) / (endTime - firstTime) : data.length > 1 ? i / (data.length - 1) : 0.5),
    max === min ? 52 : 88 - 72 * (row.value - min) / (max - min),
  ]);
  const format = (row: WeightReading) => formatWeight(Number(row.weight_kg), unit, clinic.locale);
  return <div className="weight-history">
    <div className="chart-weight-head"><strong>{format(data.at(-1)!)}</strong><label>Units <select value={unit}
      onChange={e => setUnit(e.target.value as 'kg' | 'lb')}><option value="kg">kg</option><option value="lb">lb</option></select></label></div>
    <svg className="weight-plot" viewBox="0 0 360 104" role="img" aria-label={`Weight trend in ${unit}, ${points.length} measurement(s), latest ${format(data.at(-1)!)}`}>
      <path d="M12 16H348 M12 52H348 M12 88H348" fill="none" stroke="var(--line)" />
      <polyline points={points.map(point => point.join(',')).join(' ')} fill="none" stroke="var(--green)" strokeWidth="2.5" />
      {points.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="4" fill="var(--green)"><title>{data[i].date}: {format(data[i])}</title></circle>)}
    </svg>
    <div className="chart-weight-range"><time dateTime={data[0].date}>{formatDate(data[0].date, clinic)}</time>
      <time dateTime={data.at(-1)!.date}>{formatDate(data.at(-1)!.date, clinic)}</time></div>
    {detail && <div className="table-scroll"><table><thead><tr><th scope="col">Date</th><th scope="col">Weight ({unit})</th>
      {changes && <th scope="col">Change</th>}</tr></thead>
      <tbody>{visibleWeights.map((row, i) => <tr key={i}><td><time dateTime={row.date}>{formatDate(row.date, clinic)}</time></td><td>{format(row)}</td>
        {changes && <td>{weights[i + 1] ? weightChange(row, weights[i + 1], unit, clinic.locale) : '—'}</td>}
      </tr>)}</tbody></table></div>}
  </div>;
}

function EntryEditor({ initial, chart, clinic, user, path, onClose, onSave }: {
  initial: EntryKind; chart: Chart; clinic: Clinic; user: AuthUser; path: string; onClose: () => void; onSave: (kind: EntryKind) => void;
}) {
  const canDiagnose = can(user, 'clinical.sign');
  const kindChoices = (Object.keys(entryKinds) as EntryKind[]).filter(kind =>
    canDiagnose || (kind !== 'diagnosis' && kind !== 'prescription'));
  const [kind, setKind] = useState(kindChoices.includes(initial) ? initial : kindChoices[0]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  useNavigationWarning(dirty, 'Leave this chart and discard the unsaved chart entry?');
  const confirmPatient = useConfirmPatient(chart.patient.id, chart.patient.name);
  const coded = kind === 'problem' || kind === 'diagnosis';
  return <Dialog title={`Add chart entry for ${chart.patient.name}`} hint="The entry becomes part of the patient’s clinical history."
    onClose={() => { if (!busy) onClose(); }}>
    <form onChange={() => setDirty(true)} onSubmit={async e => {
      const data = new FormData(e.currentTarget);
      const values = formValues(e);
      if (busy || (kind === 'prescription' && !confirmPatient('record a prescription'))) return;
      setBusy(true); setError('');
      try {
        const file = data.get('image');
        const image_data_url = file instanceof File && file.size ? await readPhoto(file) : undefined;
        await api(path + '/entries', 'POST', {
          kind, title: values.title, detail: values.detail, occurred_on: values.occurred_on,
          appointment_id: values.appointment_id || null, venom_code: values.venom_code || null, image_data_url,
        });
        onSave(kind);
      } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
    }}>
      <div className="form-grid">
        <label>Entry type<select value={kind} onChange={e => setKind(e.target.value as EntryKind)}>
          {kindChoices.map(choice => <option key={choice} value={choice}>{entryKinds[choice]}</option>)}</select></label>
        <label>Date<input name="occurred_on" type="date" required defaultValue={clinic.today} /></label>
      </div>
      <label>Title<input name="title" maxLength={160} required /></label>
      {coded && <label>VeNom code<input name="venom_code" inputMode="numeric" pattern="[0-9]{1,20}" required maxLength={20} />
        <small>Use the code from the official VeNom terminology list.</small></label>}
      {!!chart.visits.length && <label>Related visit<select name="appointment_id"><option value="">No linked visit</option>
        {chart.visits.map(row => <option key={row.appointment_id} value={row.appointment_id}>
          {formatDay(row.starts_at, clinic)} · {row.reason}</option>)}</select></label>}
      {kind === 'image' && <label>Image (up to 250 KB)<input name="image" type="file" accept={photoTypes} /></label>}
      <label>Details<textarea name="detail" rows={3} maxLength={6000} /></label>
      <Alert error={error} /><div className="dialog-actions">
        <button className="btn" type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save chart entry'}</button>
      </div>
    </form>
  </Dialog>;
}
