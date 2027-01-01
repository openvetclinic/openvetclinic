import { useEffect, useState } from 'react';
import { api, can, errorText, formatDate, labels } from './api.js';
import type { Admission, Appointment, AuthUser, Clinic, ClinicSettingsResponse, OnSiteBoard, StaffRefillRequest, Status } from './api.js';
import type { LabOrder } from './labs.js';
import { AppointmentTable } from './schedule.js';
import { Alert, Empty, Icon } from './ui.js';

type QueueProps = {
  clinic: Clinic; user: AuthUser; rows: Appointment[]; pending: boolean; unavailable: boolean;
  onChange: () => void; settings?: ClinicSettingsResponse; settingsError?: string;
};

type OverdueTask = { id: string; title: string; due_on: string; patient: string; assignee: string; appointment_id: string };
type OverviewRead<T> = { data?: T; error?: string };

function useOverviewRead<T>(path: string | undefined, revision: number | undefined, today: string, poll = false, staffId?: string): OverviewRead<T> {
  const [result, setResult] = useState<OverviewRead<T> & { path: string; staffId?: string }>();
  useEffect(() => {
    if (!path) return;
    const request = new AbortController();
    let pending = false;
    const read = async () => {
      if (pending) return;
      pending = true;
      try {
        const data = await api<T>(path, 'GET', undefined, { passive: true, signal: request.signal, expectedStaff: staffId });
        if (!request.signal.aborted) setResult({ path, staffId, data });
      } catch (error) {
        if (!request.signal.aborted) setResult({ path, staffId, error: errorText(error) });
      } finally {
        pending = false;
      }
    };
    void read();
    const timer = poll ? window.setInterval(read, 30_000) : undefined;
    return () => {
      if (timer !== undefined) window.clearInterval(timer);
      request.abort();
    };
  }, [path, revision, today, poll, staffId]);
  return result && result.path === path && result.staffId === staffId ? result : {};
}

const censusRows = [
  ['Lobby / front desk', (patient: OnSiteBoard['patients'][number]) => patient.area === 'lobby'],
  ['Exam rooms', (patient: OnSiteBoard['patients'][number]) => patient.area === 'exam'],
  ['Treatment / surgery', (patient: OnSiteBoard['patients'][number]) => patient.area === 'treatment'],
  ['Inpatient ward', (patient: OnSiteBoard['patients'][number]) => patient.kind === 'inpatient'],
  ['Boarding area', (patient: OnSiteBoard['patients'][number]) => patient.area === 'boarding' && patient.kind !== 'inpatient'],
] as const;

function ClinicCensus({ board: { data, error }, connection }: { board: OverviewRead<OnSiteBoard>; connection: string }) {
  const patients = data?.patients;
  const live = !!patients && connection === 'live';
  return <section className="panel console-panel" aria-labelledby="console-census-heading">
    <header className="console-panel-head">
      <div><div className="console-kicker"><Icon name="paw" size={14} /> Patient flow</div><h2 id="console-census-heading">Clinic census</h2></div>
      <span className={'console-feed' + (live ? ' is-live' : '')}>
        <i />{error ? 'Unavailable' : live ? 'Live' : connection === 'degraded' ? 'Polling' : connection === 'reconnecting' ? 'Reconnecting' : 'Connecting'}
      </span>
    </header>
    <Alert error={error ?? ''} />
    {!patients && !error && <p className="console-message" role="status">Loading clinic census…</p>}
    {patients && <dl className="console-census">
      <div className="console-census-total"><dt>Patients on site</dt><dd>{patients.length}</dd></div>
      {censusRows.map(([label, includes]) => <div key={label}><dt>{label}</dt><dd>{patients.filter(includes).length}</dd></div>)}
    </dl>}
    <a className="console-panel-link" href="#board">View status board <Icon name="arrow" size={15} /></a>
  </section>;
}

function OverdueTasks({ list: { data: tasks, error }, clinic }: { list: OverviewRead<OverdueTask[]>; clinic: Clinic }) {
  return <section className="panel console-panel" aria-labelledby="console-tasks-heading">
    <header className="console-panel-head">
      <div><div className="console-kicker"><Icon name="clock" size={14} /> Follow-up queue</div><h2 id="console-tasks-heading">Overdue tasks</h2></div>
      {tasks && <span className={'console-count' + (tasks.length ? ' is-overdue' : '')}>{tasks.length}</span>}
    </header>
    <Alert error={error ?? ''} />
    {!tasks && !error && <p className="console-message" role="status">Loading staff tasks…</p>}
    {tasks && (tasks.length ? <ul className="console-tasks">
      {tasks.slice(0, 4).map(task => <li key={task.id}>
        <a href={'#tasks/' + task.appointment_id}>{task.title}</a>
        <small>{task.patient} · {task.assignee}</small>
        <small className="console-due">Due <time dateTime={task.due_on}>{formatDate(task.due_on, clinic)}</time></small>
      </li>)}
    </ul> : <p className="console-message">No overdue staff tasks.</p>)}
    <a className="console-panel-link" href="#tasks">Open staff tasks <Icon name="arrow" size={15} /></a>
  </section>;
}

function AppointmentQueue({ pending, unavailable, ...table }: QueueProps) {
  const { rows } = table;
  return <section className="panel console-panel console-queue" aria-labelledby="console-queue-heading">
    <header className="console-panel-head">
      <div><div className="console-kicker"><Icon name="calendar" size={14} /> Daily schedule</div>
        <h2 id="console-queue-heading">Today’s appointment queue</h2></div>
      <a className="btn compact" href="#schedule">View schedule <Icon name="arrow" size={15} /></a>
    </header>
    {unavailable ? <Empty>Appointment queue unavailable.</Empty> : pending
      ? <p className="console-message" role="status">Loading appointments…</p> : <>
        <AppointmentTable {...table} overview />
        {rows.length > 0 && <footer className="console-queue-footer"><span><b>{rows.length}</b> {rows.length === 1 ? 'appointment' : 'appointments'}</span>
          <span>Clinic local time</span></footer>}
      </>}
  </section>;
}

type Kpi = { label: string; count?: number; unavailable?: boolean };

function KpiStrip({ metrics }: { metrics: Kpi[] }) {
  return <dl className="panel console-panel console-kpis" aria-label="Daily operations">
    {metrics.map(({ label, count, unavailable }) => <div key={label}>
      <dt>{label}</dt>
      <dd>{count ?? <><span aria-hidden="true">—</span><span className="sr-only">{unavailable ? 'Unavailable' : 'Loading'}</span></>}</dd>
    </div>)}
  </dl>;
}

type WorklistRow = { id: string; name: string; detail: string; status: string; href?: string; flagged?: boolean };
type WorklistLink = { href: string; label: string };

function Worklist({ id, title, kicker, icon, links, empty, list: { data, error } }: {
  id: string; title: string; kicker: string; icon: 'board' | 'file' | 'kennel';
  links: WorklistLink[]; empty: string; list: OverviewRead<WorklistRow[]>;
}) {
  return <section className="panel console-panel console-worklist" aria-labelledby={id}>
    <header className="console-panel-head">
      <div><div className="console-kicker"><Icon name={icon} size={14} /> {kicker}</div><h2 id={id}>{title}</h2></div>
      {data && <span className="console-count">{data.length}</span>}
    </header>
    <Alert error={error ?? ''} />
    {!data && !error && <p className="console-message" role="status">Loading {title.toLowerCase()}…</p>}
    {data && (data.length ? <ul className="console-worklist-items">
      {data.slice(0, 4).map(row => <li key={row.id}>
        <div>
          {row.href ? <a href={row.href}>{row.name}</a> : <strong>{row.name}</strong>}
          <small>{row.detail}</small>
        </div>
        <span className={'console-work-status' + (row.flagged ? ' is-flagged' : '')}>{row.status}</span>
      </li>)}
    </ul> : <p className="console-message">{empty}</p>)}
    <footer>{links.map(link => <a key={link.href} className="console-panel-link" href={link.href}>{link.label} <Icon name="arrow" size={15} /></a>)}</footer>
  </section>;
}

export function Overview({ revision, connection, ...queue }: QueueProps & { revision: number; connection: string }) {
  const { clinic, user, rows, pending, unavailable } = queue;
  const appointments = can(user, 'appointments.read');
  const clinical = can(user, 'clinical.read');
  const tasks = can(user, 'clinical.tasks');
  const board = useOverviewRead<OnSiteBoard>(appointments ? 'board/on-site' : undefined, revision, clinic.today, false, user.id);
  const overdue = useOverviewRead<OverdueTask[]>(tasks ? 'clinical-tasks?status=overdue' : undefined, revision, clinic.today, !appointments, user.id);
  const labs = useOverviewRead<LabOrder[]>(clinical ? 'labs/queue?scope=all&status=pending_review' : undefined, undefined, clinic.today, true, user.id);
  const refills = useOverviewRead<StaffRefillRequest[]>(clinical ? 'refill-requests?status=pending' : undefined, undefined, clinic.today, true, user.id);
  const admissions = useOverviewRead<Admission[]>(clinical && !appointments ? 'inpatient/admissions' : undefined, undefined, clinic.today, true, user.id);

  if (!appointments && !clinical && !tasks) return <Empty>No clinic queues are available for your role.</Empty>;
  const metrics: Kpi[] = [];
  if (appointments) {
    const count = (includes: (row: Appointment) => boolean) => pending || unavailable ? undefined : rows.filter(includes).length;
    metrics.push(
      { label: 'Today’s visits', count: count(row => row.status !== 'cancelled' && row.status !== 'no_show'), unavailable },
      { label: 'Waiting', count: count(row => row.status === 'checked_in'), unavailable },
      { label: 'In exam', count: count(row => row.status === 'in_room' || row.status === 'with_doctor'), unavailable },
      { label: 'Ready for checkout', count: count(row => row.status === 'ready_for_checkout'), unavailable },
    );
  }
  if (clinical) metrics.push(
    { label: 'Pending labs', count: labs.data?.length, unavailable: !!labs.error },
    { label: 'Pending refills', count: refills.data?.length, unavailable: !!refills.error },
  );
  const rooms = appointments ? board.data?.patients?.filter(row => row.kind === 'inpatient' || row.area === 'exam' || row.area === 'treatment')
    .map(row => ({ id: row.patient_id, name: row.patient, detail: row.physical_location,
      status: row.kind === 'inpatient' ? 'Admitted' : labels[row.status as Status] }))
    : admissions.data?.map(row => ({ id: row.id, name: row.patient, detail: row.ward + ' · Kennel ' + row.kennel_code, status: 'Admitted' }));

  return <div className="console-overview">
    {metrics.length > 0 && <KpiStrip metrics={metrics} />}
    {(appointments || tasks) && <div className={'console-grid' + (appointments ? ' has-queue' : '')}>
      {appointments && <AppointmentQueue {...queue} />}
      <div className="console-rail">
        {appointments && <ClinicCensus board={board} connection={connection} />}
        {tasks && <OverdueTasks list={overdue} clinic={clinic} />}
      </div>
    </div>}
    {(appointments || clinical) && <div className="console-worklists">
      {clinical && <>
        <Worklist id="console-labs-heading" title="Pending lab results" kicker="Diagnostics" icon="board"
          empty="No lab results waiting for review." links={[{ href: '#labs', label: 'Open lab queue' }]}
          list={{ error: labs.error, data: labs.data?.map(row => ({
            id: row.id, name: row.patient_name, href: '#chart/' + row.patient_id, detail: row.panel_name,
            status: row.critical_count ? 'Critical' : row.abnormal_count ? 'Abnormal' : 'Pending review',
            flagged: row.abnormal_count > 0,
          })) }} />
        <Worklist id="console-refills-heading" title="Prescription refills" kicker="Medications" icon="file"
          empty="No pending refill requests." links={[{ href: '#refills', label: 'Open refill queue' }]}
          list={{ error: refills.error, data: refills.data?.map(row => ({
            id: row.id, name: row.patient, detail: row.drug + ' · ' + row.client, status: 'Pending',
          })) }} />
      </>}
      <Worklist id="console-rooms-heading" title={appointments ? 'Room & inpatient board' : 'Inpatient board'} kicker="Patient location" icon="kennel"
        empty={appointments ? 'No patients in exam, treatment or inpatient.' : 'No patients admitted.'}
        links={[
          ...(appointments ? [{ href: '#board', label: 'Open status board' }] : []),
          ...(clinical ? [{ href: '#inpatient', label: 'Open inpatient ward' }] : []),
        ]}
        list={{ data: rooms, error: appointments ? board.error : admissions.error }} />
    </div>}
  </div>;
}
