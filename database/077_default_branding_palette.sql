ALTER TABLE identity.branding
  DROP CONSTRAINT branding_theme_preset_check,
  ADD CHECK (theme_preset IN ('surgical', 'forest', 'ocean', 'slate', 'plum', 'terracotta', 'custom')),
  ALTER COLUMN theme_preset SET DEFAULT 'surgical',
  ALTER COLUMN primary_color SET DEFAULT '#174d82',
  ALTER COLUMN sidebar_color SET DEFAULT '#142339',
  ALTER COLUMN accent_color SET DEFAULT '#9ec7e5';

UPDATE identity.branding b
SET theme_preset = DEFAULT, primary_color = DEFAULT, sidebar_color = DEFAULT, accent_color = DEFAULT
WHERE (b.theme_preset, b.primary_color, b.sidebar_color, b.accent_color) = ('forest', '#286348', '#15382d', '#c8e0bb')
  AND NOT EXISTS (
    SELECT 1 FROM audit.event e
    WHERE e.tenant_id = b.tenant_id AND e.subject_id = b.tenant_id AND e.action = 'branding.updated'
  );
