import nodemailer, { type SendMailOptions } from 'nodemailer';
import { isIP } from 'node:net';
import type { Pool, PoolClient } from 'pg';
import { appointmentMessageEmail } from './appointment-message-email.js';
import { messagePath, publicMessageOrigin } from './appointment-message-links.js';
import { publicSmtpHost, resolveEmailConfig, resolveSmsConfig, type TwilioConfig } from './messaging-provider-settings.js';
import { DeliveryFailure, type ReminderProviders } from './reminder-worker.js';
import type { ReportEmail } from './report-worker.js';

type Db = Pool | PoolClient;

async function configuredEmail(env: NodeJS.ProcessEnv, db?: Db) {
  const config = await resolveEmailConfig(env, db);
  if (!config) return;
  const { host, port, secure, username, password, from_address: sender, source } = config;
  return { sender, sendMail: async (message: SendMailOptions) => {
    const saved = source === 'saved';
    const smtp = nodemailer.createTransport({
      host: saved ? await publicSmtpHost(host) : host,
      ...(saved && !isIP(host) ? { tls: { servername: host } } : {}),
      port, secure,
      requireTLS: !secure && (saved || !['localhost', '127.0.0.1'].includes(host)),
      auth: username ? { user: username, pass: password ?? '' } : undefined,
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
      disableFileAccess: true, disableUrlAccess: true,
    });
    return smtp.sendMail(message);
  } };
}

export async function clinicalEmailProvider(env: NodeJS.ProcessEnv, db?: Db) {
  const email = await configuredEmail(env, db);
  if (!email) return;
  return async ({ to, clinic, subject, text }: { to: string; clinic: string; subject: string; text: string }) => {
    const result = await email.sendMail({ from: { name: clinic, address: email.sender }, to, subject, text });
    if (!result.accepted.length) throw new Error('Email provider did not accept the message');
  };
}

export async function statementEmailProvider(env: NodeJS.ProcessEnv) {
  const email = await configuredEmail(env);
  if (!email) return;
  return async ({ to, clinic, filename, pdf }: { to: string; clinic: string; filename: string; pdf: Buffer }) => {
    const result = await email.sendMail({ from: { name: clinic, address: email.sender }, to: { name: '', address: to },
      subject: 'Your account statement', text: 'Your account statement is attached. Please contact the clinic with any questions.',
      attachments: [{ filename, content: pdf, contentType: 'application/pdf' }] });
    if (!result.accepted.length) throw new Error('Email provider did not accept the statement');
  };
}

export async function reportEmailProvider(env: NodeJS.ProcessEnv): Promise<ReportEmail | undefined> {
  const email = await configuredEmail(env);
  if (!email) return;
  const { sender, sendMail } = email;
  return async ({ to, clinic, subject, text, filename, csv }) => {
    const result = await sendMail({ from: { name: clinic, address: sender }, to, subject, text,
      attachments: [{ filename, content: csv, contentType: 'text/csv; charset=utf-8' }] });
    if (!result.accepted.length) throw new Error('Email provider did not accept the report');
  };
}

export async function reminderProviders(env: NodeJS.ProcessEnv, simulate = true, db?: Db):
    Promise<ReminderProviders & { smsFrom?: string }> {
  const providers: ReminderProviders = {
    email: async ({ id, kind }) => {
      if (!simulate) throw new DeliveryFailure('Email is not configured');
      console.info('Simulated email delivery:', kind, id);
    },
    sms: async ({ id, kind }) => {
      if (!simulate) throw new DeliveryFailure('SMS is not configured');
      console.info('Simulated SMS delivery:', kind, id);
    },
  };
  const email = await configuredEmail(env, db);
  if (email) {
    const { sender, sendMail } = email;
    providers.email = async message => {
      const { id, to, clinic } = message;
      try {
        const delivery = await sendMail({
          from: { name: clinic, address: sender }, to,
          ...appointmentMessageEmail(message, env),
          messageId: `<${id}@${sender.split('@').at(-1)}>`,
        });
        if (!delivery.accepted.length) throw new DeliveryFailure('Email provider did not accept the message');
      } catch (error) {
        if (error instanceof DeliveryFailure) throw error;
        const { responseCode } = error as { responseCode?: number };
        if (responseCode && responseCode < 500 && responseCode >= 400) {
          throw new DeliveryFailure('Email provider temporarily rejected the message', true);
        }
        throw new DeliveryFailure(responseCode ? 'Email provider rejected the message' : 'Email delivery outcome unknown');
      }
    };
  }

  const sms = await resolveSmsConfig(env, db);
  return sms ? { ...providers, sms: twilioDelivery(env, sms), smsFrom: sms.from_number } : providers;
}

export async function clinicalSmsProvider(env: NodeJS.ProcessEnv, db?: Db) {
  const sms = await resolveSmsConfig(env, db);
  return sms ? twilioDelivery(env, sms) : undefined;
}

function twilioDelivery(env: NodeJS.ProcessEnv, config: TwilioConfig): ReminderProviders['sms'] {
  const { account_sid: account, auth_token: token, from_number: from } = config;
  const origin = publicMessageOrigin(env);
  return async ({ id, to, body, kind, manage }) => {
    const form = new URLSearchParams({ From: from, To: to,
      Body: body + (manage ? (kind === 'intake_invite' ? '\nIntake form: ' :
        kind === 'visit_survey' ? '\nSurvey: ' : '\nManage: ') + manage : '') + '\nReply STOP to opt out.' });
    if (origin && ['confirmation', 'reminder', 'pre_op', 'fasting'].includes(kind)) {
      form.set('StatusCallback', origin + messagePath + '/twilio/status/' + id);
    }
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${account}/Messages.json`, {
      method: 'POST',
      headers: { authorization: 'Basic ' + Buffer.from(account + ':' + token).toString('base64') },
      body: form,
      signal: AbortSignal.timeout(15000),
    }).catch(() => { throw new DeliveryFailure('SMS delivery outcome unknown'); });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) throw new DeliveryFailure('SMS provider rate limited the message', true);
      throw new DeliveryFailure(response.status >= 500 ? 'SMS delivery outcome unknown' : 'SMS provider rejected the message');
    }
    const result = await response.json().catch(() => null) as { sid?: string } | null;
    if (!result?.sid || !/^(?:SM|MM)[0-9a-fA-F]{32}$/.test(result.sid)) throw new DeliveryFailure('SMS delivery outcome unknown');
    return result.sid;
  };
}
