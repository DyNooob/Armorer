use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use chrono::{SecondsFormat, Utc};
use rand::RngCore;
use serde_json::{json, Map, Value};
use std::env;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

const EPOCH: &str = "1970-01-01T00:00:00.000Z";
const MASK: &str = "••••••••";

pub fn run_vault_command(operation: Option<String>, config_dir: PathBuf) -> Result<Value, String> {
    let operation = operation.unwrap_or_else(|| "summary".to_string());
    let input = read_stdin_json()?;
    let store = VaultStore::new(config_dir);
    match operation.as_str() {
        "health" => store.health_json(),
        "load" => Ok(store.load()?),
        "save" => {
            let payload = input.get("payload").cloned().unwrap_or(input);
            store.save(&normalize_vault(&payload))?;
            Ok(json!({ "ok": true }))
        }
        "get" => {
            let key = input_string(&input, "key");
            let value = store.get_secret(&key)?;
            Ok(
                json!({ "ok": true, "key": normalize_secret_key(&key), "configured": !value.is_empty(), "value": value }),
            )
        }
        "set" => {
            let key = input_string(&input, "key");
            let value = input_string(&input, "value");
            let label = input_string(&input, "label");
            let secret_type = input_string(&input, "type");
            let description = input_string(&input, "description");
            let aliases = string_array(input.get("aliases").unwrap_or(&Value::Null));
            store.set_secret(SecretInput {
                key,
                value,
                label,
                secret_type,
                description,
                aliases,
            })?;
            Ok(json!({ "ok": true }))
        }
        "delete" => {
            store.delete_secret(&input_string(&input, "key"))?;
            Ok(json!({ "ok": true }))
        }
        "set-model-credential" => {
            let provider = input_string(&input, "provider").trim().to_ascii_lowercase();
            let model = input_string(&input, "model").trim().to_string();
            let secret_key = normalize_secret_key(&input_string(&input, "secretKey"));
            let value = input_string(&input, "value");
            if provider.is_empty() {
                return Err("Model provider is required.".to_string());
            }
            if model.is_empty() {
                return Err("Model id is required.".to_string());
            }
            if secret_key.is_empty() {
                return Err("Model credential secret key is required.".to_string());
            }
            if !value.trim().is_empty() {
                store.set_secret(SecretInput {
                    key: secret_key.clone(),
                    value,
                    label: format!("{provider} model credential"),
                    secret_type: "model_credential".to_string(),
                    description: format!("Armorer Vault model credential for {provider}."),
                    aliases: vec![],
                })?;
            }
            let mut payload = store.load()?;
            payload["model_credentials"][provider.clone()] = json!({
                "provider": provider,
                "model": model,
                "secret_key": secret_key,
                "updated_at": now_iso()
            });
            store.save(&normalize_vault(&payload))?;
            Ok(json!({ "ok": true }))
        }
        "delete-model-credential" => {
            let provider = input_string(&input, "provider").trim().to_ascii_lowercase();
            if provider.is_empty() {
                return Ok(json!({ "ok": true }));
            }
            let mut payload = store.load()?;
            if let Some(models) = payload
                .get_mut("model_credentials")
                .and_then(Value::as_object_mut)
            {
                models.remove(&provider);
            }
            store.save(&normalize_vault(&payload))?;
            Ok(json!({ "ok": true }))
        }
        "summary" => store.summary(),
        "validate" => Ok(json!({ "ok": true, "vault": store.load()? })),
        other => Err(format!("Unsupported vault operation: {other}")),
    }
}

pub fn resolve_secret(name: String, config_dir: PathBuf) -> Result<Value, String> {
    let store = VaultStore::new(config_dir);
    let normalized = normalize_secret_key(&name);
    if normalized.is_empty() {
        return Err("secret name is required".to_string());
    }
    let value = store.get_secret(&normalized)?;
    Ok(json!({
        "ok": true,
        "service": "armorer-gateway",
        "resolved": !value.is_empty(),
        "name": normalized,
        "value": value,
        "mode": "vault"
    }))
}

pub fn vault_health(config_dir: PathBuf) -> Value {
    VaultStore::new(config_dir)
        .health_json()
        .unwrap_or_else(|error| {
            json!({
                "ok": false,
                "service": "armorer-gateway",
                "mode": "vault",
                "message": error
            })
        })
}

struct VaultStore {
    config_dir: PathBuf,
    vault_path: PathBuf,
    key_path: PathBuf,
}

struct SecretInput {
    key: String,
    value: String,
    label: String,
    secret_type: String,
    description: String,
    aliases: Vec<String>,
}

impl VaultStore {
    fn new(config_dir: PathBuf) -> Self {
        Self {
            vault_path: config_dir.join("armorer-vault.json"),
            key_path: config_dir.join("armorer-vault.key"),
            config_dir,
        }
    }

    fn ensure_files(&self) -> Result<(), String> {
        fs::create_dir_all(&self.config_dir).map_err(|error| error.to_string())?;
        set_dir_permissions(&self.config_dir);
        if !self.key_path.exists() {
            let mut key = [0u8; 32];
            rand::thread_rng().fill_bytes(&mut key);
            write_private_file(
                &self.key_path,
                format!("{}\n", BASE64.encode(key)).as_bytes(),
            )?;
        } else {
            set_file_permissions(&self.key_path);
        }
        if !self.vault_path.exists() {
            self.save(&empty_vault())?;
        } else {
            set_file_permissions(&self.vault_path);
        }
        Ok(())
    }

    fn load(&self) -> Result<Value, String> {
        self.ensure_files()?;
        let raw = fs::read_to_string(&self.vault_path).unwrap_or_default();
        let parsed: Value = serde_json::from_str(&raw).unwrap_or_else(|_| empty_vault());
        Ok(normalize_vault(&parsed))
    }

    fn save(&self, payload: &Value) -> Result<(), String> {
        fs::create_dir_all(&self.config_dir).map_err(|error| error.to_string())?;
        set_dir_permissions(&self.config_dir);
        write_json_atomic(&self.vault_path, &normalize_vault(payload))?;
        set_file_permissions(&self.vault_path);
        Ok(())
    }

    fn get_secret(&self, key: &str) -> Result<String, String> {
        let normalized = normalize_secret_key(key);
        if normalized.is_empty() {
            return Ok(String::new());
        }
        let payload = self.load()?;
        let Some(record) = payload
            .get("secrets")
            .and_then(Value::as_object)
            .and_then(|secrets| secrets.get(&normalized))
        else {
            return Ok(String::new());
        };
        let Some(encrypted) = record.get("value") else {
            return Ok(String::new());
        };
        decrypt_value(&self.key()?, encrypted)
    }

    fn set_secret(&self, input: SecretInput) -> Result<(), String> {
        let normalized = normalize_secret_key(&input.key);
        if normalized.is_empty() {
            return Err("Secret key is required.".to_string());
        }
        let value = input.value.trim().to_string();
        let mut payload = self.load()?;
        if value.is_empty() {
            if let Some(secrets) = payload.get_mut("secrets").and_then(Value::as_object_mut) {
                secrets.remove(&normalized);
            }
            let custom = payload
                .get("custom_secret_keys")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|item| {
                    item.as_str().map(normalize_secret_key).unwrap_or_default() != normalized
                })
                .collect::<Vec<_>>();
            payload["custom_secret_keys"] = Value::Array(custom);
            self.save(&normalize_vault(&payload))?;
            return Ok(());
        }
        let now = now_iso();
        let existing = payload
            .get("secrets")
            .and_then(Value::as_object)
            .and_then(|secrets| secrets.get(&normalized))
            .cloned()
            .unwrap_or_else(|| json!({}));
        let label = if input.label.trim().is_empty() {
            existing
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or(&normalized)
                .to_string()
        } else {
            input.label.trim().to_string()
        };
        let secret_type = normalize_secret_type(if input.secret_type.trim().is_empty() {
            existing
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("secret")
        } else {
            input.secret_type.trim()
        });
        let aliases = if input.aliases.is_empty() {
            string_array(existing.get("aliases").unwrap_or(&Value::Null))
        } else {
            input.aliases
        };
        payload["secrets"][normalized.clone()] = json!({
            "key": normalized,
            "label": label,
            "type": secret_type,
            "value": encrypt_value(&self.key()?, &value)?,
            "source": "armorer_vault",
            "aliases": aliases,
            "description": input.description.trim(),
            "created_at": existing.get("created_at").and_then(Value::as_str).unwrap_or(&now),
            "updated_at": now
        });
        if secret_type == "custom_secret" {
            let mut custom =
                string_array(payload.get("custom_secret_keys").unwrap_or(&Value::Null))
                    .into_iter()
                    .map(|key| normalize_secret_key(&key))
                    .filter(|key| !key.is_empty())
                    .collect::<Vec<_>>();
            if !custom.contains(&normalized) {
                custom.push(normalized);
            }
            custom.sort();
            custom.dedup();
            payload["custom_secret_keys"] = json!(custom);
        }
        self.save(&normalize_vault(&payload))
    }

    fn delete_secret(&self, key: &str) -> Result<(), String> {
        self.set_secret(SecretInput {
            key: key.to_string(),
            value: String::new(),
            label: String::new(),
            secret_type: String::new(),
            description: String::new(),
            aliases: vec![],
        })
    }

    fn summary(&self) -> Result<Value, String> {
        let payload = self.load()?;
        let secrets = sorted_values(payload.get("secrets").and_then(Value::as_object))
            .into_iter()
            .map(sanitize_secret_record)
            .collect::<Vec<_>>();
        let custom_secret_keys =
            string_array(payload.get("custom_secret_keys").unwrap_or(&Value::Null));
        let custom_secrets = custom_secret_keys
            .iter()
            .filter_map(|key| {
                payload
                    .get("secrets")
                    .and_then(Value::as_object)
                    .and_then(|secrets| secrets.get(key))
                    .map(|record| sanitize_secret_record(record.clone()))
            })
            .collect::<Vec<_>>();
        let model_credentials =
            sorted_values(payload.get("model_credentials").and_then(Value::as_object));
        let connections = sorted_values(payload.get("connections").and_then(Value::as_object))
            .into_iter()
            .map(sanitize_connection_record)
            .collect::<Vec<_>>();
        let connection_grants =
            sorted_values(payload.get("connection_grants").and_then(Value::as_object));
        let oauth_clients = sorted_values(
            payload
                .get("connection_oauth_clients")
                .and_then(Value::as_object),
        )
        .into_iter()
        .map(sanitize_oauth_client_record)
        .collect::<Vec<_>>();
        Ok(json!({
            "ok": true,
            "brand": "Armorer Vault",
            "storage": {
                "healthy": self.health_bool(),
                "path": self.vault_path,
                "key_path": self.key_path,
                "encrypted": true
            },
            "model_credentials": model_credentials,
            "connections": connections,
            "connection_grants": connection_grants,
            "oauth_clients": oauth_clients,
            "custom_secrets": custom_secrets,
            "secrets": secrets,
            "counts": {
                "secrets": payload.get("secrets").and_then(Value::as_object).map(Map::len).unwrap_or(0),
                "model_credentials": payload.get("model_credentials").and_then(Value::as_object).map(Map::len).unwrap_or(0),
                "custom_secrets": custom_secret_keys.len(),
                "connections": payload.get("connections").and_then(Value::as_object).map(Map::len).unwrap_or(0),
                "connection_grants": payload.get("connection_grants").and_then(Value::as_object).map(Map::len).unwrap_or(0),
                "oauth_clients": payload.get("connection_oauth_clients").and_then(Value::as_object).map(Map::len).unwrap_or(0)
            }
        }))
    }

    fn health_json(&self) -> Result<Value, String> {
        self.ensure_files()?;
        Ok(json!({
            "ok": self.health_bool(),
            "service": "armorer-gateway",
            "mode": "vault",
            "vault_present": self.vault_path.exists(),
            "key_present": self.key_path.exists(),
            "key_length": fs::read_to_string(&self.key_path).map(|value| value.trim().len()).unwrap_or(0),
            "vault_path": self.vault_path,
            "key_path": self.key_path
        }))
    }

    fn health_bool(&self) -> bool {
        let Ok(payload) = self.load() else {
            return false;
        };
        if payload
            .get("secrets")
            .and_then(Value::as_object)
            .and_then(|secrets| secrets.get("__ARMORER_VAULT_HEALTH__"))
            .is_none()
        {
            return true;
        }
        self.get_secret("__ARMORER_VAULT_HEALTH__").is_ok()
    }

    fn key(&self) -> Result<Vec<u8>, String> {
        self.ensure_files()?;
        let raw = env::var("ARMORER_VAULT_KEY")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| fs::read_to_string(&self.key_path).unwrap_or_default());
        decode_key(&raw)
    }
}

fn read_stdin_json() -> Result<Value, String> {
    let mut raw = String::new();
    io::stdin()
        .read_to_string(&mut raw)
        .map_err(|error| error.to_string())?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(trimmed).map_err(|error| format!("Invalid vault command JSON: {error}"))
}

fn normalize_vault(raw: &Value) -> Value {
    let payload = raw.as_object();
    let secrets_raw = payload
        .and_then(|item| item.get("secrets"))
        .and_then(Value::as_object);
    let mut secrets = Map::new();
    if let Some(raw_secrets) = secrets_raw {
        for (key, value) in raw_secrets {
            let record = value.as_object();
            let encrypted = record
                .and_then(|item| item.get("value"))
                .and_then(Value::as_object);
            let Some(encrypted) = encrypted else {
                continue;
            };
            if !encrypted.contains_key("iv")
                || !encrypted.contains_key("tag")
                || !encrypted.contains_key("ciphertext")
            {
                continue;
            }
            let normalized_key = normalize_secret_key(
                record
                    .and_then(|item| item.get("key"))
                    .and_then(Value::as_str)
                    .unwrap_or(key),
            );
            if normalized_key.is_empty() {
                continue;
            }
            secrets.insert(normalized_key.clone(), json!({
                "key": normalized_key,
                "label": record.and_then(|item| item.get("label")).and_then(Value::as_str).unwrap_or(key),
                "type": normalize_secret_type(record.and_then(|item| item.get("type")).and_then(Value::as_str).unwrap_or("secret")),
                "value": {
                    "alg": "aes-256-gcm",
                    "iv": encrypted.get("iv").and_then(Value::as_str).unwrap_or(""),
                    "tag": encrypted.get("tag").and_then(Value::as_str).unwrap_or(""),
                    "ciphertext": encrypted.get("ciphertext").and_then(Value::as_str).unwrap_or("")
                },
                "source": "armorer_vault",
                "aliases": string_array(record.and_then(|item| item.get("aliases")).unwrap_or(&Value::Null)),
                "description": record.and_then(|item| item.get("description")).and_then(Value::as_str).unwrap_or(""),
                "created_at": record.and_then(|item| item.get("created_at")).and_then(Value::as_str).unwrap_or(EPOCH),
                "updated_at": record.and_then(|item| item.get("updated_at")).and_then(Value::as_str).unwrap_or(EPOCH)
            }));
        }
    }

    let mut model_credentials = Map::new();
    if let Some(models) = payload
        .and_then(|item| item.get("model_credentials"))
        .and_then(Value::as_object)
    {
        for (provider, value) in models {
            let record = value.as_object();
            let normalized_provider = record
                .and_then(|item| item.get("provider"))
                .and_then(Value::as_str)
                .unwrap_or(provider)
                .trim()
                .to_ascii_lowercase();
            if normalized_provider.is_empty() {
                continue;
            }
            model_credentials.insert(normalized_provider.clone(), json!({
                "provider": normalized_provider,
                "model": record.and_then(|item| item.get("model")).and_then(Value::as_str).unwrap_or(""),
                "secret_key": normalize_secret_key(record.and_then(|item| item.get("secret_key")).and_then(Value::as_str).unwrap_or("")),
                "updated_at": record.and_then(|item| item.get("updated_at")).and_then(Value::as_str).unwrap_or("")
            }));
        }
    }

    let mut oauth_clients = Map::new();
    if let Some(clients) = payload
        .and_then(|item| item.get("connection_oauth_clients"))
        .and_then(Value::as_object)
    {
        for (id, value) in clients {
            let record = value.as_object();
            let provider = record
                .and_then(|item| item.get("provider"))
                .and_then(Value::as_str)
                .unwrap_or(id)
                .trim()
                .to_ascii_lowercase();
            if provider.is_empty() {
                continue;
            }
            let normalized_id = normalize_connection_id(
                record
                    .and_then(|item| item.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        if id.contains('_') {
                            id.to_string()
                        } else {
                            format!("{provider}_default")
                        }
                    }),
            );
            oauth_clients.insert(normalized_id.clone(), json!({
                "id": normalized_id,
                "provider": provider,
                "label": record.and_then(|item| item.get("label")).and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("{} OAuth App", title_case(&provider))),
                "client_id": record.and_then(|item| item.get("client_id")).and_then(Value::as_str).unwrap_or(""),
                "client_secret_key": normalize_secret_key(record.and_then(|item| item.get("client_secret_key")).and_then(Value::as_str).unwrap_or("")),
                "redirect_uri": record.and_then(|item| item.get("redirect_uri")).and_then(Value::as_str).unwrap_or(""),
                "default_for_provider": record.and_then(|item| item.get("default_for_provider")).and_then(Value::as_bool).unwrap_or(false) || normalized_id == format!("{provider}_default"),
                "created_at": record.and_then(|item| item.get("created_at")).and_then(Value::as_str).or_else(|| record.and_then(|item| item.get("updated_at")).and_then(Value::as_str)).unwrap_or(EPOCH),
                "updated_at": record.and_then(|item| item.get("updated_at")).and_then(Value::as_str).unwrap_or("")
            }));
        }
    }

    let mut connections = Map::new();
    if let Some(raw_connections) = payload
        .and_then(|item| item.get("connections"))
        .and_then(Value::as_object)
    {
        for (id, value) in raw_connections {
            let record = value.as_object();
            let normalized_id = record
                .and_then(|item| item.get("id"))
                .and_then(Value::as_str)
                .unwrap_or(id)
                .trim()
                .to_string();
            let provider = record
                .and_then(|item| item.get("provider"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if normalized_id.is_empty() || provider.is_empty() {
                continue;
            }
            let oauth_client_id = record
                .and_then(|item| item.get("oauth_client_id"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("{provider}_default"));
            let oauth_client_label = record
                .and_then(|item| item.get("oauth_client_label"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| {
                    oauth_clients
                        .get(&oauth_client_id)
                        .and_then(|client| client.get("label"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| format!("{} OAuth App", title_case(&provider)));
            connections.insert(normalized_id.clone(), json!({
                "id": normalized_id,
                "provider": provider,
                "oauth_client_id": oauth_client_id,
                "oauth_client_label": oauth_client_label,
                "account_id": record.and_then(|item| item.get("account_id")).and_then(Value::as_str).unwrap_or(""),
                "account_label": record.and_then(|item| item.get("account_label")).and_then(Value::as_str).unwrap_or(&provider),
                "scopes": string_array(record.and_then(|item| item.get("scopes")).unwrap_or(&Value::Null)),
                "capabilities": string_array(record.and_then(|item| item.get("capabilities")).unwrap_or(&Value::Null)),
                "access_token_key": normalize_secret_key(record.and_then(|item| item.get("access_token_key")).and_then(Value::as_str).unwrap_or("")),
                "refresh_token_key": normalize_secret_key(record.and_then(|item| item.get("refresh_token_key")).and_then(Value::as_str).unwrap_or("")),
                "expires_at": record.and_then(|item| item.get("expires_at")).and_then(Value::as_str).unwrap_or(""),
                "metadata": record.and_then(|item| item.get("metadata")).and_then(Value::as_object).map(|item| Value::Object(item.clone())).unwrap_or_else(|| json!({})),
                "health": record.and_then(|item| item.get("health")).and_then(Value::as_object).map(|item| Value::Object(item.clone())).unwrap_or_else(|| json!({})),
                "created_at": record.and_then(|item| item.get("created_at")).and_then(Value::as_str).unwrap_or(EPOCH),
                "updated_at": record.and_then(|item| item.get("updated_at")).and_then(Value::as_str).unwrap_or(EPOCH)
            }));
        }
    }

    let mut grants = Map::new();
    if let Some(raw_grants) = payload
        .and_then(|item| item.get("connection_grants"))
        .and_then(Value::as_object)
    {
        for (id, value) in raw_grants {
            let record = value.as_object();
            let normalized_id = record
                .and_then(|item| item.get("id"))
                .and_then(Value::as_str)
                .unwrap_or(id)
                .trim();
            let connection_id = record
                .and_then(|item| item.get("connection_id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if normalized_id.is_empty() || connection_id.is_empty() {
                continue;
            }
            grants.insert(normalized_id.to_string(), json!({
                "id": normalized_id,
                "connection_id": connection_id,
                "grantee_type": record.and_then(|item| item.get("grantee_type")).and_then(Value::as_str).unwrap_or("installed_agent"),
                "grantee_id": record.and_then(|item| item.get("grantee_id")).and_then(Value::as_str).unwrap_or("").trim(),
                "access": record.and_then(|item| item.get("access")).and_then(Value::as_str).unwrap_or("read"),
                "scopes": string_array(record.and_then(|item| item.get("scopes")).unwrap_or(&Value::Null)),
                "tools": string_array(record.and_then(|item| item.get("tools")).unwrap_or(&Value::Null)),
                "default_for_provider": record.and_then(|item| item.get("default_for_provider")).and_then(Value::as_bool).unwrap_or(false),
                "created_at": record.and_then(|item| item.get("created_at")).and_then(Value::as_str).unwrap_or(EPOCH),
                "updated_at": record.and_then(|item| item.get("updated_at")).and_then(Value::as_str).unwrap_or(EPOCH)
            }));
        }
    }

    let mut states = Map::new();
    if let Some(raw_states) = payload
        .and_then(|item| item.get("oauth_states"))
        .and_then(Value::as_object)
    {
        for (state, value) in raw_states {
            let record = value.as_object();
            let normalized_state = record
                .and_then(|item| item.get("state"))
                .and_then(Value::as_str)
                .unwrap_or(state)
                .trim();
            if normalized_state.is_empty() {
                continue;
            }
            states.insert(normalized_state.to_string(), json!({
                "state": normalized_state,
                "provider": record.and_then(|item| item.get("provider")).and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase(),
                "oauth_client_id": record.and_then(|item| item.get("oauth_client_id")).and_then(Value::as_str).unwrap_or("").trim(),
                "scopes": string_array(record.and_then(|item| item.get("scopes")).unwrap_or(&Value::Null)),
                "redirect_uri": record.and_then(|item| item.get("redirect_uri")).and_then(Value::as_str).unwrap_or(""),
                "created_at": record.and_then(|item| item.get("created_at")).and_then(Value::as_str).unwrap_or(EPOCH),
                "expires_at": record.and_then(|item| item.get("expires_at")).and_then(Value::as_str).unwrap_or("")
            }));
        }
    }

    let mut custom = payload
        .and_then(|item| item.get("custom_secret_keys"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(normalize_secret_key)
                .filter(|key| !key.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_else(|| {
            secrets
                .values()
                .filter(|record| {
                    record.get("type").and_then(Value::as_str) == Some("custom_secret")
                })
                .filter_map(|record| {
                    record
                        .get("key")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .collect::<Vec<_>>()
        });
    custom.sort();
    custom.dedup();

    json!({
        "version": 1,
        "secrets": secrets,
        "model_credentials": model_credentials,
        "custom_secret_keys": custom,
        "connection_oauth_clients": oauth_clients,
        "connections": connections,
        "connection_grants": grants,
        "oauth_states": states
    })
}

fn empty_vault() -> Value {
    json!({
        "version": 1,
        "secrets": {},
        "model_credentials": {},
        "custom_secret_keys": [],
        "connection_oauth_clients": {},
        "connections": {},
        "connection_grants": {},
        "oauth_states": {}
    })
}

fn encrypt_value(key: &[u8], value: &str) -> Result<Value, String> {
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let encrypted = cipher
        .encrypt(Nonce::from_slice(&iv), value.as_bytes())
        .map_err(|_| "Armorer Vault encryption failed.".to_string())?;
    let tag_start = encrypted
        .len()
        .checked_sub(16)
        .ok_or_else(|| "Armorer Vault encryption produced invalid output.".to_string())?;
    let (ciphertext, tag) = encrypted.split_at(tag_start);
    Ok(json!({
        "alg": "aes-256-gcm",
        "iv": BASE64.encode(iv),
        "tag": BASE64.encode(tag),
        "ciphertext": BASE64.encode(ciphertext)
    }))
}

fn decrypt_value(key: &[u8], value: &Value) -> Result<String, String> {
    let encrypted = value
        .as_object()
        .ok_or_else(|| "Invalid Armorer Vault encrypted value.".to_string())?;
    let iv = BASE64
        .decode(encrypted.get("iv").and_then(Value::as_str).unwrap_or(""))
        .map_err(|_| "Invalid Armorer Vault IV.".to_string())?;
    let tag = BASE64
        .decode(encrypted.get("tag").and_then(Value::as_str).unwrap_or(""))
        .map_err(|_| "Invalid Armorer Vault auth tag.".to_string())?;
    let ciphertext = BASE64
        .decode(
            encrypted
                .get("ciphertext")
                .and_then(Value::as_str)
                .unwrap_or(""),
        )
        .map_err(|_| "Invalid Armorer Vault ciphertext.".to_string())?;
    if iv.len() != 12 {
        return Err("Invalid Armorer Vault IV length.".to_string());
    }
    if tag.len() != 16 {
        return Err("Invalid Armorer Vault auth tag length.".to_string());
    }
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    let mut combined = ciphertext;
    combined.extend_from_slice(&tag);
    let plaintext = cipher
        .decrypt(Nonce::from_slice(&iv), combined.as_ref())
        .map_err(|_| "Armorer Vault decryption failed.".to_string())?;
    String::from_utf8(plaintext)
        .map_err(|_| "Armorer Vault secret was not valid UTF-8.".to_string())
}

fn decode_key(raw: &str) -> Result<Vec<u8>, String> {
    let trimmed = raw.trim();
    let decoded = if trimmed.len() == 64 && trimmed.chars().all(|ch| ch.is_ascii_hexdigit()) {
        decode_hex(trimmed)?
    } else {
        BASE64
            .decode(trimmed)
            .map_err(|_| "Armorer Vault encryption key must be base64 or hex.".to_string())?
    };
    if decoded.len() != 32 {
        return Err("Armorer Vault encryption key must decode to 32 bytes.".to_string());
    }
    Ok(decoded)
}

fn decode_hex(value: &str) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::with_capacity(value.len() / 2);
    for index in (0..value.len()).step_by(2) {
        let byte = u8::from_str_radix(&value[index..index + 2], 16)
            .map_err(|_| "Invalid Armorer Vault hex key.".to_string())?;
        bytes.push(byte);
    }
    Ok(bytes)
}

fn write_json_atomic(path: &Path, payload: &Value) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Vault path has no parent directory.".to_string())?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let tmp = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("armorer-vault.json"),
        std::process::id()
    ));
    let content = serde_json::to_string_pretty(payload).map_err(|error| error.to_string())?;
    write_private_file(&tmp, format!("{content}\n").as_bytes())?;
    fs::rename(&tmp, path).map_err(|error| error.to_string())?;
    set_file_permissions(path);
    Ok(())
}

fn write_private_file(path: &Path, content: &[u8]) -> Result<(), String> {
    fs::write(path, content).map_err(|error| error.to_string())?;
    set_file_permissions(path);
    Ok(())
}

#[cfg(unix)]
fn set_file_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_file_permissions(_path: &Path) {}

#[cfg(unix)]
fn set_dir_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_dir_permissions(_path: &Path) {}

fn sorted_values(map: Option<&Map<String, Value>>) -> Vec<Value> {
    let mut values = map
        .map(|item| item.values().cloned().collect::<Vec<_>>())
        .unwrap_or_default();
    values.sort_by(|a, b| sort_key(a).cmp(&sort_key(b)));
    values
}

fn sort_key(value: &Value) -> String {
    [
        "provider",
        "key",
        "id",
        "grantee_id",
        "account_label",
        "label",
    ]
    .iter()
    .filter_map(|key| value.get(*key).and_then(Value::as_str))
    .collect::<Vec<_>>()
    .join(":")
}

fn sanitize_secret_record(record: Value) -> Value {
    json!({
        "key": record.get("key").and_then(Value::as_str).unwrap_or(""),
        "label": record.get("label").and_then(Value::as_str).unwrap_or(""),
        "type": record.get("type").and_then(Value::as_str).unwrap_or("secret"),
        "source": "armorer_vault",
        "configured": true,
        "masked": MASK,
        "aliases": string_array(record.get("aliases").unwrap_or(&Value::Null)),
        "description": record.get("description").and_then(Value::as_str).unwrap_or(""),
        "created_at": record.get("created_at").and_then(Value::as_str).unwrap_or(EPOCH),
        "updated_at": record.get("updated_at").and_then(Value::as_str).unwrap_or(EPOCH)
    })
}

fn sanitize_oauth_client_record(record: Value) -> Value {
    json!({
        "id": record.get("id").and_then(Value::as_str).unwrap_or(""),
        "provider": record.get("provider").and_then(Value::as_str).unwrap_or(""),
        "label": record.get("label").and_then(Value::as_str).unwrap_or(""),
        "client_id": record.get("client_id").and_then(Value::as_str).unwrap_or(""),
        "client_secret_key": record.get("client_secret_key").and_then(Value::as_str).unwrap_or(""),
        "redirect_uri": record.get("redirect_uri").and_then(Value::as_str).unwrap_or(""),
        "default_for_provider": record.get("default_for_provider").and_then(Value::as_bool).unwrap_or(false),
        "configured": record.get("client_id").and_then(Value::as_str).is_some_and(|value| !value.is_empty()) && record.get("client_secret_key").and_then(Value::as_str).is_some_and(|value| !value.is_empty()),
        "masked": MASK,
        "created_at": record.get("created_at").and_then(Value::as_str).unwrap_or(EPOCH),
        "updated_at": record.get("updated_at").and_then(Value::as_str).unwrap_or("")
    })
}

fn sanitize_connection_record(record: Value) -> Value {
    json!({
        "id": record.get("id").and_then(Value::as_str).unwrap_or(""),
        "provider": record.get("provider").and_then(Value::as_str).unwrap_or(""),
        "oauth_client_id": record.get("oauth_client_id").and_then(Value::as_str).unwrap_or(""),
        "oauth_client_label": record.get("oauth_client_label").and_then(Value::as_str).unwrap_or(""),
        "account_id": record.get("account_id").and_then(Value::as_str).unwrap_or(""),
        "account_label": record.get("account_label").and_then(Value::as_str).unwrap_or(""),
        "scopes": string_array(record.get("scopes").unwrap_or(&Value::Null)),
        "capabilities": string_array(record.get("capabilities").unwrap_or(&Value::Null)),
        "metadata": record.get("metadata").cloned().unwrap_or_else(|| json!({})),
        "health": record.get("health").cloned().unwrap_or_else(|| json!({})),
        "configured": true,
        "token_masked": MASK,
        "expires_at": record.get("expires_at").and_then(Value::as_str).unwrap_or(""),
        "created_at": record.get("created_at").and_then(Value::as_str).unwrap_or(EPOCH),
        "updated_at": record.get("updated_at").and_then(Value::as_str).unwrap_or(EPOCH)
    })
}

fn input_string(input: &Value, key: &str) -> String {
    input
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn normalize_secret_key(key: &str) -> String {
    key.trim().to_ascii_uppercase()
}

fn normalize_secret_type(value: &str) -> &str {
    match value {
        "model_credential" | "channel_credential" | "connection_credential" | "custom_secret" => {
            value
        }
        _ => "secret",
    }
}

fn normalize_connection_id(value: String) -> String {
    value
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|ch| {
            if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

fn string_array(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
}

fn title_case(value: &str) -> String {
    value
        .split(['-', '_', ' '])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_encrypts_and_resolves_secret() {
        let dir = tempfile::tempdir().unwrap();
        let store = VaultStore::new(dir.path().to_path_buf());
        store
            .set_secret(SecretInput {
                key: "OPENAI_API_KEY".to_string(),
                value: "sk-test-rust".to_string(),
                label: "OpenAI".to_string(),
                secret_type: "model_credential".to_string(),
                description: String::new(),
                aliases: vec![],
            })
            .unwrap();
        let raw = fs::read_to_string(dir.path().join("armorer-vault.json")).unwrap();
        assert!(!raw.contains("sk-test-rust"));
        assert_eq!(store.get_secret("OPENAI_API_KEY").unwrap(), "sk-test-rust");
        let summary = store.summary().unwrap();
        assert_eq!(summary["secrets"][0]["masked"], MASK);
        let resolved =
            resolve_secret("OPENAI_API_KEY".to_string(), dir.path().to_path_buf()).unwrap();
        assert_eq!(resolved["resolved"], true);
        assert_eq!(resolved["value"], "sk-test-rust");
    }

    #[test]
    fn health_creates_private_vault_files() {
        let dir = tempfile::tempdir().unwrap();
        let health = vault_health(dir.path().to_path_buf());
        assert_eq!(health["ok"], true);
        assert!(dir.path().join("armorer-vault.json").exists());
        assert!(dir.path().join("armorer-vault.key").exists());
    }

    #[test]
    fn wrong_key_fails_decryption() {
        let dir = tempfile::tempdir().unwrap();
        let store = VaultStore::new(dir.path().to_path_buf());
        store
            .set_secret(SecretInput {
                key: "ARMORER_TEST_SECRET".to_string(),
                value: "secret".to_string(),
                label: String::new(),
                secret_type: String::new(),
                description: String::new(),
                aliases: vec![],
            })
            .unwrap();
        fs::write(
            dir.path().join("armorer-vault.key"),
            BASE64.encode([7u8; 32]),
        )
        .unwrap();
        assert!(store.get_secret("ARMORER_TEST_SECRET").is_err());
    }

    #[test]
    fn normalizes_legacy_shape() {
        let payload = json!({
            "secrets": {},
            "connection_oauth_clients": {
                "gmail": { "client_id": "abc", "client_secret_key": "secret" }
            }
        });
        let normalized = normalize_vault(&payload);
        assert_eq!(normalized["version"], 1);
        assert_eq!(
            normalized["connection_oauth_clients"]["gmail_default"]["provider"],
            "gmail"
        );
        assert_eq!(
            normalized["custom_secret_keys"].as_array().unwrap().len(),
            0
        );
    }
}
