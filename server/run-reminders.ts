import { setTimeout as delay } from 'node:timers/promises';
import { recoveryHoldActive } from './backups.js';
import { pool } from './db.js';
import { processRecalls } from './recall-delivery.js';
import { reminderProviders, reportEmailProvider } from './reminder-providers.js';
import { deliverNext } from './reminder-worker.js';
import { deliverNextReport } from './report-worker.js';

let running = true;
let nextRecallCheck = 0;
process.once('SIGTERM', () => { running = false; });
process.once('SIGINT', () => { running = false; });
console.info('Appointment reminder worker started');
try {
  while (running) {
    let providers, reportEmail;
    try {
      if (await recoveryHoldActive()) {
        await delay(1000);
        continue;
      }
    } catch {
      console.error('Reminder worker could not check the recovery hold.');
      await delay(1000);
      continue;
    }
    try {
      [providers, reportEmail] = await Promise.all([reminderProviders(process.env), reportEmailProvider(process.env)]);
    } catch {
      console.error('Reminder worker could not load messaging provider settings.');
      await delay(1000);
      continue;
    }
    if (Date.now() >= nextRecallCheck) {
      nextRecallCheck = Date.now() + 60000;
      try {
        await processRecalls(providers);
      } catch {
        console.error('Preventive care recall worker could not process due notices.');
      }
    }
    let sentReport = false;
    if (reportEmail) {
      try {
        sentReport = await deliverNextReport(reportEmail);
      } catch {
        console.error('Report email worker could not process the queue.');
      }
    }
    try {
      if (await deliverNext(providers)) continue;
    } catch {
      console.error('Appointment reminder worker could not process the queue.');
    }
    if (running && !sentReport) await delay(1000);
  }
} finally {
  await pool.end();
}
