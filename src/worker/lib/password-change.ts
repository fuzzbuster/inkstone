export const MCP_CREDENTIAL_VERSION_PREFIX = 'mcp-credential-version:'

export const PASSWORD_CHANGE_TRIGGER = `CREATE TRIGGER IF NOT EXISTS revoke_on_password_change
  AFTER UPDATE OF password_hash ON users
  WHEN OLD.password_hash IS NOT NEW.password_hash
  BEGIN
    DELETE FROM sessions WHERE user_id = NEW.id;
    DELETE FROM totp_login_challenges WHERE user_id = NEW.id;
    UPDATE mcp_api_keys SET revoked_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
      WHERE user_id = NEW.id AND revoked_at IS NULL;
    INSERT INTO app_meta (key, value)
      VALUES ('${MCP_CREDENTIAL_VERSION_PREFIX}' || NEW.id, lower(hex(randomblob(16))))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value;
  END`
