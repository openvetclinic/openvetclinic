CREATE TABLE integrations.smtp_config (
  tenant_id uuid,
  location_id uuid,
  host text NOT NULL,
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  secure boolean NOT NULL,
  username text NOT NULL,
  password_encrypted text,
  from_address text NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, updated_by) REFERENCES identity.staff,
  CHECK ((username = '') = (password_encrypted IS NULL))
);

CREATE TABLE integrations.twilio_config (
  tenant_id uuid,
  location_id uuid,
  account_sid text NOT NULL CHECK (account_sid ~ '^AC[0-9a-fA-F]{32}$'),
  auth_token_encrypted text NOT NULL,
  from_number text NOT NULL CHECK (from_number ~ '^[+][1-9][0-9]{7,14}$'),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, updated_by) REFERENCES identity.staff
);
