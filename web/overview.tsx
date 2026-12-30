import { useEffect, useState } from 'react';
import { api, can, errorText, formatDate } from './api.js';
import type { Appointment, AuthUser, Clinic, ClinicSettingsResponse, OnSiteBoard } from './api.js';
import { AppointmentTable } from './schedule.js';
import { Alert, Empty, Icon } from './ui.js';

type QueueProps = {
  clinic: Clinic; user: AuthUser; rows: Appointment[]; pending: boolean; unavailable: boolean;
  onChange: () => void; settings?: ClinicSettingsResponse; settingsError?: string;
};

type OverdueTask = { id: string; title: string; due_on: string; patient: string; assignee: string; appointment_id: string };

function useOverviewRead<T>(path: string, revision: number, today: string, poll = false) {
  const [result, setResult] = useState<{ data?: T; error?: string }>({});
  useEffect(() => {
    const request = new AbortController();
    let pending = false;
    const read = async () => {
      if (pending) return;
      pending = true;
      try {
        const data = await api<T>(path, 'GET', undefined, { passive: true, signal: request.signal });
        if (!request.signal.aborted) setResult({ data });
      } catch (error) {
        if (!request.signal.aborted) setResult({ error: errorText(error) });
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
  }, [path, revision, today, poll]);
  return result;
}

const censusRows = [
  ['Lobby / front desk', (patient: OnSiteBoard['patients'][number]) => patient.area === 'lobby'],
  ['Exam rooms', (patient: OnSiteBoard['patients'][number]) => patient.area === 'exam'],
  ['Treatment / surgery', (patient: OnSiteBoard['patients'][number]) => patient.area === 'treatment'],
  ['Inpatient ward', (patient: OnSiteBoard['patients'][number]) => patient.kind === 'inpatient'],
  ['Boarding area', (patient: OnSiteBoard['patients'][number]) => patient.area === 'boarding' && patient.kind !== 'inpatient'],
] as const;

function ClinicCensus({ revision, today, connection }: { revision: number; today: string; connection: string }) {
  const { data, error } = useOverviewRead<OnSiteBoard>('board/on-site', revision, today);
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

function OverdueTasks({ revision, clinic, poll }: { revision: number; clinic: Clinic; poll: boolean }) {
  const { data: tasks, error } = useOverviewRead<OverdueTask[]>('clinical-tasks?status=overdue', revision, clinic.today, poll);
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

export function Overview({ revision, connection, ...queue }: QueueProps & { revision: number; connection: string }) {
  const { clinic, user } = queue;
  const appointments = can(user, 'appointments.read');
  const tasks = can(user, 'clinical.tasks');
  if (!appointments && !tasks) return <Empty>No clinic queues are available for your role.</Empty>;
  return <div className={'console-grid' + (appointments ? ' has-queue' : '')}>
    {appointments && <AppointmentQueue {...queue} />}
    <div className="console-rail">
      {appointments && <ClinicCensus revision={revision} today={clinic.today} connection={connection} />}
      {tasks && <OverdueTasks revision={revision} clinic={clinic} poll={!appointments} />}
    </div>
  </div>;
}
