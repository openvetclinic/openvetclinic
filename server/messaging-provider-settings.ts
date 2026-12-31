import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Put } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { parse } from './validation.js';
import { resolvePublicDestination } from './webhooks.js';

const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const singleLine = /^[^\x00-\x1f\x7f]*$/;
const secret = z.string().max(4096).regex(singleLine).optional();
const accountSid = /^AC[0-9a-fA-F]{32}$/;
const fromNumber = /^[+][1-9][0-9]{7,14}$/;
const smtpInput = z.strictObject({
  host: z.string().trim().min(1).max(253).toLowerCase()
    .refine(value => !!isIP(value) || (value.includes('.') && hostname.test(value)), 'Enter a valid SMTP hostname or IP address.'),
  port: z.number().int().min(1).max(65535),
  secure: z.boolean(),
  username: z.string().max(320).regex(singleLine),
  password: secret,
  from_address: z.email().max(254),
});
const twilioInput = z.strictObject({
  account_sid: z.string().regex(accountSid, 'Enter a valid Twilio Account SID.'),
  auth_token: z.string().max(4096).regex(/^[\x21-\x7e]*$/).optional(),
  from_number: z.string().regex(fromNumber, 'Enter a valid international Twilio phone number.'),
});

type SmtpFields = Omit<z.infer<typeof smtpInput>, 'password'>;
type TwilioFields = Omit<z.infer<typeof twilioInput>, 'auth_token'>;
type SmtpRow = SmtpFields & { password_encrypted: string | null };
type TwilioRow = TwilioFields & { auth_token_encrypted: string };
type Db = Pool | PoolClient;
export type SmtpConfig = SmtpFields & { password?: string; source: 'saved' | 'environment' };
export type TwilioConfig = TwilioFields & { auth_token: string };
type Summary<T> = Partial<T> & { source: 'saved' | 'environment' | 'unconfigured'; has_secret: boolean };

function encryptionKey() {
  const key = process.env.MESSAGING_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!key && process.env.NODE_ENV === 'production') {
    throw new BadRequestException('Set MESSAGING_ENCRYPTION_KEY or SESSION_SECRET before saving messaging credentials.');
  }
  return createHash('sha256').update('openvetclinic:messaging:').update(key || 'ovc-dev-messaging-key').digest();
}

function encrypt(value: string, channel: 'email' | 'sms') {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(channel));
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return 'enc:v1:' + [iv, cipher.getAuthTag(), data].map(part => part.toString('base64url')).join(':');
}

function decrypt(value: string, channel: 'email' | 'sms') {
  try {
    if (!value.startsWith('enc:v1:')) throw new Error();
    const [iv, tag, data] = value.slice(7).split(':').map(part => Buffer.from(part, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv!, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(channel));
    decipher.setAuthTag(tag!);
    return Buffer.concat([decipher.update(data!), decipher.final()]).toString('utf8');
  } catch {
    throw new ConflictException('The stored messaging credential cannot be read. An administrator must save it again.');
  }
}

function environmentEmail(env: NodeJS.ProcessEnv): SmtpConfig | undefined {
  const { REMINDER_SMTP_URL: value, REMINDER_EMAIL_FROM: from_address } = env;
  if (!value && !from_address) return;
  if (!value || !from_address) throw new Error('Set REMINDER_SMTP_URL and REMINDER_EMAIL_FROM together.');
  try {
    const url = new URL(value);
    const secure = url.protocol === 'smtps:';
    if (!secure && url.protocol !== 'smtp:') throw new Error();
    return { source: 'environment', host: url.hostname, port: Number(url.port || (secure ? 465 : 587)), secure,
      username: decodeURIComponent(url.username), password: decodeURIComponent(url.password), from_address };
  } catch {
    throw new Error('Use a valid smtp: or smtps: URL for REMINDER_SMTP_URL.');
  }
}

function environmentSms(env: NodeJS.ProcessEnv): TwilioConfig | undefined {
  const { TWILIO_ACCOUNT_SID: account_sid, TWILIO_AUTH_TOKEN: auth_token, TWILIO_FROM_NUMBER: from_number } = env;
  if (!account_sid && !auth_token && !from_number) return;
  if (!account_sid || !auth_token || !from_number || !accountSid.test(account_sid) || !fromNumber.test(from_number)) {
    throw new Error('Set a valid TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM_NUMBER.');
  }
  return { account_sid, auth_token, from_number };
}

async function savedEmail(db: Db) {
  return (await db.query<SmtpRow>(`SELECT host,port,secure,username,password_encrypted,from_address
    FROM integrations.smtp_config WHERE (tenant_id,location_id)=($1,$2)`, scope)).rows[0];
}

async function savedSms(db: Db) {
  return (await db.query<TwilioRow>(`SELECT account_sid,auth_token_encrypted,from_number
    FROM integrations.twilio_config WHERE (tenant_id,location_id)=($1,$2)`, scope)).rows[0];
}

export async function resolveEmailConfig(env = process.env, db: Db = pool): Promise<SmtpConfig | undefined> {
  const row = await savedEmail(db);
  if (!row) return environmentEmail(env);
  const { password_encrypted, ...fields } = row;
  return { ...fields, source: 'saved', password: password_encrypted ? decrypt(password_encrypted, 'email') : undefined };
}

export async function resolveSmsConfig(env = process.env, db: Db = pool): Promise<TwilioConfig | undefined> {
  const row = await savedSms(db);
  if (!row) return environmentSms(env);
  const { auth_token_encrypted, ...fields } = row;
  return { ...fields, auth_token: decrypt(auth_token_encrypted, 'sms') };
}

export async function publicSmtpHost(host: string) {
  const authority = isIP(host) === 6 ? '[' + host + ']' : host;
  const [destination] = await resolvePublicDestination(new URL('https://' + authority), AbortSignal.timeout(5000), false);
  return destination!.address;
}

function emailSummary(row?: SmtpRow): Summary<SmtpFields> {
  if (row) {
    const { password_encrypted, ...fields } = row;
    return { ...fields, source: 'saved', has_secret: !!password_encrypted };
  }
  try {
    const config = environmentEmail(process.env);
    if (config) {
      const { password, ...fields } = config;
      return { ...fields, has_secret: !!password };
    }
  } catch {
    return { source: 'environment', has_secret: false };
  }
  return { source: 'unconfigured', has_secret: false };
}

function smsSummary(row?: TwilioRow): Summary<TwilioFields> {
  if (row) {
    const { auth_token_encrypted, ...fields } = row;
    return { ...fields, source: 'saved', has_secret: !!auth_token_encrypted };
  }
  try {
    const config = environmentSms(process.env);
    if (config) {
      const { auth_token, ...fields } = config;
      return { ...fields, source: 'environment', has_secret: !!auth_token };
    }
  } catch {
    return { source: 'environment', has_secret: false };
  }
  return { source: 'unconfigured', has_secret: false };
}

async function lockConfig(db: PoolClient, channel: 'email' | 'sms') {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['messaging:' + channel + ':' + scope.join(':')]);
}

@Controller('integrations/messaging')
@RequirePermission('integrations.manage')
export class MessagingProviderSettingsController {
  @Get('email')
  async email() {
    return emailSummary(await savedEmail(pool));
  }

  @Put('email')
  async saveEmail(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(smtpInput, raw);
    try { await publicSmtpHost(input.host); }
    catch { throw new BadRequestException('SMTP host must resolve to a public IP address.'); }
    return transaction(async db => {
      await lockConfig(db, 'email');
      const previous = await savedEmail(db);
      const sameLogin = previous?.host === input.host && previous.port === input.port &&
        previous.secure === input.secure && previous.username === input.username;
      const password = input.username
        ? input.password ? encrypt(input.password, 'email') : sameLogin ? previous.password_encrypted : null
        : null;
      if (input.username && !password) throw new BadRequestException('Enter the SMTP password for this server and username.');
      if (!input.username && input.password) throw new BadRequestException('Enter an SMTP username to use a password.');
      const { rows: [row] } = await db.query<SmtpRow>(`INSERT INTO integrations.smtp_config
        (tenant_id,location_id,host,port,secure,username,password_encrypted,from_address,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id,location_id) DO UPDATE SET
        host=$3,port=$4,secure=$5,username=$6,password_encrypted=$7,from_address=$8,updated_by=$9,updated_at=now()
        RETURNING host,port,secure,username,password_encrypted,from_address`,
      [...scope, input.host, input.port, input.secure, input.username, password, input.from_address, user.id]);
      await audit(db, user.id, 'integrations.smtp.updated', scope[1]!, { subjectType: 'smtp_config' });
      return emailSummary(row);
    });
  }

  @Delete('email')
  clearEmail(@CurrentUser() user: AuthUser) {
    return transaction(async db => {
      await lockConfig(db, 'email');
      const { rowCount } = await db.query('DELETE FROM integrations.smtp_config WHERE (tenant_id,location_id)=($1,$2)', scope);
      if (rowCount) await audit(db, user.id, 'integrations.smtp.cleared', scope[1]!, { subjectType: 'smtp_config' });
      return emailSummary();
    });
  }

  @Get('sms')
  async sms() {
    return smsSummary(await savedSms(pool));
  }

  @Put('sms')
  saveSms(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(twilioInput, raw);
    return transaction(async db => {
      await lockConfig(db, 'sms');
      const previous = await savedSms(db);
      const token = input.auth_token ? encrypt(input.auth_token, 'sms')
        : previous?.account_sid === input.account_sid ? previous.auth_token_encrypted : null;
      if (!token) throw new BadRequestException('Enter the Twilio auth token for this account.');
      const { rows: [row] } = await db.query<TwilioRow>(`INSERT INTO integrations.twilio_config
        (tenant_id,location_id,account_sid,auth_token_encrypted,from_number,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,location_id) DO UPDATE SET
        account_sid=$3,auth_token_encrypted=$4,from_number=$5,updated_by=$6,updated_at=now()
        RETURNING account_sid,auth_token_encrypted,from_number`,
      [...scope, input.account_sid, token, input.from_number, user.id]);
      await audit(db, user.id, 'integrations.twilio.updated', scope[1]!, { subjectType: 'twilio_config' });
      return smsSummary(row);
    });
  }

  @Delete('sms')
  clearSms(@CurrentUser() user: AuthUser) {
    return transaction(async db => {
      await lockConfig(db, 'sms');
      const { rowCount } = await db.query('DELETE FROM integrations.twilio_config WHERE (tenant_id,location_id)=($1,$2)', scope);
      if (rowCount) await audit(db, user.id, 'integrations.twilio.cleared', scope[1]!, { subjectType: 'twilio_config' });
      return smsSummary();
    });
  }
}
