ALTER TABLE identity.branding ADD COLUMN theme_selected boolean NOT NULL DEFAULT false;

UPDATE identity.branding b
SET theme_selected = true
WHERE b.theme_preset <> 'forest'
   OR b.primary_color <> '#286348'
   OR b.sidebar_color <> '#15382d'
   OR b.accent_color <> '#c8e0bb'
   OR EXISTS (
     SELECT 1 FROM audit.event a
     WHERE a.tenant_id = b.tenant_id AND a.action = 'branding.updated'
   );
