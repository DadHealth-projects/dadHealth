BEGIN;

CREATE OR REPLACE FUNCTION public.revoke_biometrics_on_password_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF OLD.encrypted_password IS DISTINCT FROM NEW.encrypted_password THEN
        DELETE FROM public.biometric_device_credentials
        WHERE user_id = NEW.id;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION
    public.revoke_biometrics_on_password_change()
FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS
    revoke_biometrics_after_password_change
ON auth.users;

CREATE TRIGGER revoke_biometrics_after_password_change
AFTER UPDATE OF encrypted_password
ON auth.users
FOR EACH ROW
WHEN (
    OLD.encrypted_password
    IS DISTINCT FROM
    NEW.encrypted_password
)
EXECUTE FUNCTION public.revoke_biometrics_on_password_change();

COMMIT;
