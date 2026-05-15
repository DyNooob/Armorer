use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use regex::Regex;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::env;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() {
    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        Some("health") => print_health(),
        Some("resolve") => resolve_secret(args.next().unwrap_or_default()),
        Some("serve") => {
            if let Err(error) = serve().await {
                eprintln!("armorer-gateway serve failed: {error}");
                std::process::exit(1);
            }
        }
        _ => {
            println!("armorer-gateway 0.1.0");
            println!("commands: health, resolve <secret-name>, serve");
        }
    }
}

fn print_health() {
    let config_dir = config_dir();
    let vault_path = config_dir.join("armorer-vault.json");
    let key_path = config_dir.join("armorer-vault.key");
    let vault_present = vault_path.exists();
    let key_present = key_path.exists();
    let key_len = fs::read_to_string(&key_path)
        .map(|value| value.trim().len())
        .unwrap_or(0);
    println!(
        "{}",
        json!({
            "ok": vault_present && key_present && key_len > 0,
            "service": "armorer-gateway",
            "vault_present": vault_present,
            "key_present": key_present,
            "key_length": key_len,
            "mode": "observability-ready"
        })
    );
}

fn resolve_secret(name: String) {
    if name.trim().is_empty() {
        eprintln!("secret name is required");
        std::process::exit(2);
    }
    println!(
        "{}",
        json!({
            "ok": true,
            "service": "armorer-gateway",
            "resolved": false,
            "name": name,
            "mode": "metadata-only"
        })
    );
}

async fn serve() -> Result<(), String> {
    let config_dir = config_dir();
    fs::create_dir_all(&config_dir).map_err(|error| error.to_string())?;
    let db_path = config_dir.join("armorer.db");
    ensure_schema(&db_path).map_err(|error| error.to_string())?;
    let state = Arc::new(GatewayState { db_path, config_dir });
    let port = env::var("ARMORER_OBSERVABILITY_PORT")
        .or_else(|_| env::var("ARMORER_OTEL_COLLECTOR_PORT"))
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(4318);
    let host = env::var("ARMORER_OBSERVABILITY_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let ip = host.parse::<IpAddr>().unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
    let addr = SocketAddr::new(ip, port);
    let app = Router::new()
        .route("/health", get(health_handler))
        .route("/status", get(status_handler))
        .route("/v1/armorer/traces", post(trace_handler))
        .route("/v1/armorer/spans", post(span_handler))
        .route("/v1/armorer/events", post(event_handler))
        .route("/v1/armorer/logs", post(log_handler))
        .with_state(state);
    let listener = TcpListener::bind(addr).await.map_err(|error| error.to_string())?;
    println!(
        "{}",
        json!({
            "ok": true,
            "service": "armorer-gateway",
            "mode": "observability-collector",
            "listen": addr.to_string()
        })
    );
    axum::serve(listener, app).await.map_err(|error| error.to_string())
}

#[derive(Clone)]
struct GatewayState {
    db_path: PathBuf,
    config_dir: PathBuf,
}

#[derive(Debug, Deserialize)]
struct TracePayload {
    trace_id: Option<String>,
    trace_type: Option<String>,
    session_id: Option<String>,
    agent_id: Option<String>,
    agent_alias: Option<String>,
    source: Option<String>,
    kind: Option<String>,
    name: Option<String>,
    status: Option<String>,
    started_at: Option<f64>,
    ended_at: Option<f64>,
    latency_ms: Option<f64>,
    provider: Option<String>,
    model: Option<String>,
    prompt_tokens: Option<i64>,
    completion_tokens: Option<i64>,
    total_tokens: Option<i64>,
    cost_usd: Option<f64>,
    alert_count: Option<i64>,
    attributes: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct SpanPayload {
    trace_id: Option<String>,
    span_id: Option<String>,
    parent_span_id: Option<String>,
    session_id: Option<String>,
    agent_id: Option<String>,
    agent_alias: Option<String>,
    source: Option<String>,
    span_type: Option<String>,
    name: Option<String>,
    status: Option<String>,
    started_at: Option<f64>,
    ended_at: Option<f64>,
    latency_ms: Option<f64>,
    provider: Option<String>,
    model: Option<String>,
    prompt_tokens: Option<i64>,
    completion_tokens: Option<i64>,
    total_tokens: Option<i64>,
    cost_usd: Option<f64>,
    input: Option<Value>,
    output: Option<Value>,
    payload: Option<Value>,
    attributes: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct EventPayload {
    trace_id: Option<String>,
    session_id: Option<String>,
    agent_id: Option<String>,
    agent_alias: Option<String>,
    source: Option<String>,
    event_type: Option<String>,
    subtype: Option<String>,
    severity: Option<String>,
    message: Option<String>,
    ts: Option<f64>,
    latency_ms: Option<f64>,
    provider: Option<String>,
    model: Option<String>,
    path: Option<String>,
    dst_host: Option<String>,
    dst_ip: Option<String>,
    dst_port: Option<i64>,
    verdict: Option<String>,
    process_name: Option<String>,
    container_id: Option<String>,
    payload: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct LogPayload {
    trace_id: Option<String>,
    session_id: Option<String>,
    agent_id: Option<String>,
    agent_alias: Option<String>,
    source: Option<String>,
    level: Option<String>,
    message: Option<String>,
    ts: Option<f64>,
    attributes: Option<Value>,
}

#[derive(Serialize)]
struct ApiResponse {
    ok: bool,
    id: Option<String>,
    message: String,
}

async fn health_handler(State(state): State<Arc<GatewayState>>) -> Json<Value> {
    Json(json!({
        "ok": state.db_path.exists(),
        "service": "armorer-gateway",
        "mode": "observability-collector",
        "config_dir": state.config_dir,
        "db_path": state.db_path
    }))
}

async fn status_handler(State(state): State<Arc<GatewayState>>) -> Json<Value> {
    let summary = status_summary(&state.db_path).unwrap_or_else(|error| {
        json!({
            "ok": false,
            "message": error.to_string()
        })
    });
    Json(summary)
}

async fn trace_handler(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<TracePayload>,
) -> Result<Json<ApiResponse>, (StatusCode, Json<ApiResponse>)> {
    let id = random_id();
    write_trace(&state.db_path, &id, payload)
        .map_err(|error| api_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(Json(ApiResponse { ok: true, id: Some(id), message: "trace recorded".to_string() }))
}

async fn span_handler(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<SpanPayload>,
) -> Result<Json<ApiResponse>, (StatusCode, Json<ApiResponse>)> {
    let id = random_id();
    write_span(&state.db_path, &id, payload)
        .map_err(|error| api_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(Json(ApiResponse { ok: true, id: Some(id), message: "span recorded".to_string() }))
}

async fn event_handler(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<EventPayload>,
) -> Result<Json<ApiResponse>, (StatusCode, Json<ApiResponse>)> {
    let id = random_id();
    write_event(&state.db_path, &id, payload)
        .map_err(|error| api_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(Json(ApiResponse { ok: true, id: Some(id), message: "event recorded".to_string() }))
}

async fn log_handler(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<LogPayload>,
) -> Result<Json<ApiResponse>, (StatusCode, Json<ApiResponse>)> {
    let event = EventPayload {
        trace_id: payload.trace_id,
        session_id: payload.session_id,
        agent_id: payload.agent_id,
        agent_alias: payload.agent_alias,
        source: payload.source,
        event_type: Some("log".to_string()),
        subtype: Some("runtime_log".to_string()),
        severity: payload.level,
        message: payload.message,
        ts: payload.ts,
        latency_ms: None,
        provider: None,
        model: None,
        path: None,
        dst_host: None,
        dst_ip: None,
        dst_port: None,
        verdict: Some("observed".to_string()),
        process_name: None,
        container_id: None,
        payload: payload.attributes,
    };
    let id = random_id();
    write_event(&state.db_path, &id, event)
        .map_err(|error| api_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(Json(ApiResponse { ok: true, id: Some(id), message: "log recorded".to_string() }))
}

fn api_error(status: StatusCode, message: String) -> (StatusCode, Json<ApiResponse>) {
    (status, Json(ApiResponse { ok: false, id: None, message }))
}

fn open_db(path: &Path) -> rusqlite::Result<Connection> {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "busy_timeout", 5000)?;
    Ok(conn)
}

fn ensure_column(conn: &Connection, table: &str, column: &str, declaration: &str) -> rusqlite::Result<()> {
    let escaped_table = table.replace('"', "\"\"");
    let mut statement = conn.prepare(&format!("PRAGMA table_info(\"{escaped_table}\")"))?;
    let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
    for row in rows {
        if row? == column {
            return Ok(());
        }
    }
    conn.execute(&format!("ALTER TABLE \"{escaped_table}\" ADD COLUMN {column} {declaration}"), [])?;
    Ok(())
}

fn ensure_schema(path: &Path) -> rusqlite::Result<()> {
    let conn = open_db(path)?;
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS observability_traces (
          id TEXT PRIMARY KEY,
          trace_id TEXT NOT NULL,
          session_id TEXT,
          agent_id TEXT,
          agent_alias TEXT,
          source TEXT,
          trace_type TEXT,
          kind TEXT,
          name TEXT,
          status TEXT,
          started_at REAL,
          ended_at REAL,
          latency_ms REAL,
          provider TEXT,
          model TEXT,
          prompt_tokens INTEGER,
          completion_tokens INTEGER,
          total_tokens INTEGER,
          cost_usd REAL,
          alert_count INTEGER,
          redaction_state TEXT,
          attributes_json TEXT,
          created_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_observability_traces_created_at ON observability_traces(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_observability_traces_agent ON observability_traces(agent_alias, agent_id);
        CREATE INDEX IF NOT EXISTS idx_observability_traces_trace ON observability_traces(trace_id);

        CREATE TABLE IF NOT EXISTS observability_spans (
          id TEXT PRIMARY KEY,
          trace_id TEXT NOT NULL,
          span_id TEXT NOT NULL,
          parent_span_id TEXT,
          session_id TEXT,
          agent_id TEXT,
          agent_alias TEXT,
          source TEXT,
          span_type TEXT,
          name TEXT,
          status TEXT,
          started_at REAL,
          ended_at REAL,
          latency_ms REAL,
          provider TEXT,
          model TEXT,
          prompt_tokens INTEGER,
          completion_tokens INTEGER,
          total_tokens INTEGER,
          cost_usd REAL,
          input_json TEXT,
          output_json TEXT,
          payload_json TEXT,
          attributes_json TEXT,
          redaction_state TEXT,
          created_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_observability_spans_created_at ON observability_spans(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_observability_spans_trace ON observability_spans(trace_id, parent_span_id, started_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_observability_spans_span_id ON observability_spans(trace_id, span_id);

        CREATE TABLE IF NOT EXISTS observability_events (
          id TEXT PRIMARY KEY,
          trace_id TEXT,
          session_id TEXT,
          agent_id TEXT,
          agent_alias TEXT,
          source TEXT,
          event_type TEXT,
          subtype TEXT,
          severity TEXT,
          message TEXT,
          ts REAL NOT NULL,
          latency_ms REAL,
          provider TEXT,
          model TEXT,
          payload_json TEXT,
          redaction_state TEXT,
          created_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_observability_events_ts ON observability_events(ts DESC);
        CREATE INDEX IF NOT EXISTS idx_observability_events_agent ON observability_events(agent_alias, agent_id);
        CREATE INDEX IF NOT EXISTS idx_observability_events_trace ON observability_events(trace_id);

        CREATE TABLE IF NOT EXISTS runtime_events (
          id TEXT PRIMARY KEY,
          ts REAL NOT NULL,
          agent_alias TEXT,
          agent_id TEXT,
          event_type TEXT,
          subtype TEXT,
          severity TEXT,
          path TEXT,
          dst_host TEXT,
          dst_ip TEXT,
          dst_port INTEGER,
          verdict TEXT,
          process_name TEXT,
          container_id TEXT,
          raw_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_runtime_events_ts ON runtime_events(ts DESC);
        CREATE INDEX IF NOT EXISTS idx_runtime_events_agent ON runtime_events(agent_alias, agent_id);
        "#,
    )?;
    ensure_column(&conn, "observability_traces", "trace_type", "TEXT")?;
    conn.execute("CREATE INDEX IF NOT EXISTS idx_observability_traces_type ON observability_traces(trace_type)", [])?;
    Ok(())
}

fn write_trace(path: &Path, id: &str, payload: TracePayload) -> rusqlite::Result<()> {
    ensure_schema(path)?;
    let conn = open_db(path)?;
    let now = now_secs();
    let trace_id = payload.trace_id.unwrap_or_else(|| id.to_string());
    let trace_type = sanitize_opt(payload.trace_type.or_else(|| payload.kind.clone())).unwrap_or_else(|| "session".to_string());
    let started_at = payload.started_at.unwrap_or(now);
    let attributes = sanitize_json(payload.attributes.unwrap_or_else(|| json!({})));
    conn.execute(
        r#"
        INSERT INTO observability_traces (
          id, trace_id, session_id, agent_id, agent_alias, source, trace_type, kind, name, status,
          started_at, ended_at, latency_ms, provider, model, prompt_tokens, completion_tokens,
          total_tokens, cost_usd, alert_count, redaction_state, attributes_json, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)
        "#,
        params![
            id,
            sanitize_string(&trace_id),
            sanitize_opt(payload.session_id),
            sanitize_opt(payload.agent_id),
            sanitize_opt(payload.agent_alias),
            sanitize_opt(payload.source),
            trace_type,
            sanitize_opt(payload.kind),
            sanitize_opt(payload.name),
            sanitize_opt(payload.status),
            started_at,
            payload.ended_at,
            payload.latency_ms,
            sanitize_opt(payload.provider),
            sanitize_opt(payload.model),
            payload.prompt_tokens,
            payload.completion_tokens,
            payload.total_tokens,
            payload.cost_usd,
            payload.alert_count,
            "runtime_redacted",
            attributes.to_string(),
            now
        ],
    )?;
    Ok(())
}

fn write_span(path: &Path, id: &str, payload: SpanPayload) -> rusqlite::Result<()> {
    ensure_schema(path)?;
    let conn = open_db(path)?;
    let now = now_secs();
    let trace_id = sanitize_opt(payload.trace_id).unwrap_or_else(|| id.to_string());
    let span_id = sanitize_opt(payload.span_id).unwrap_or_else(|| id.to_string());
    let started_at = payload.started_at.unwrap_or(now);
    let input = sanitize_json(payload.input.unwrap_or_else(|| json!({}))).to_string();
    let output = sanitize_json(payload.output.unwrap_or_else(|| json!({}))).to_string();
    let raw = sanitize_json(payload.payload.unwrap_or_else(|| json!({}))).to_string();
    let attributes = sanitize_json(payload.attributes.unwrap_or_else(|| json!({}))).to_string();
    conn.execute(
        r#"
        INSERT OR REPLACE INTO observability_spans (
          id, trace_id, span_id, parent_span_id, session_id, agent_id, agent_alias, source,
          span_type, name, status, started_at, ended_at, latency_ms, provider, model,
          prompt_tokens, completion_tokens, total_tokens, cost_usd, input_json, output_json,
          payload_json, attributes_json, redaction_state, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26)
        "#,
        params![
            id,
            trace_id,
            span_id,
            sanitize_opt(payload.parent_span_id),
            sanitize_opt(payload.session_id),
            sanitize_opt(payload.agent_id),
            sanitize_opt(payload.agent_alias),
            sanitize_opt(payload.source),
            sanitize_opt(payload.span_type).unwrap_or_else(|| "event".to_string()),
            sanitize_opt(payload.name),
            sanitize_opt(payload.status).unwrap_or_else(|| "observed".to_string()),
            started_at,
            payload.ended_at,
            payload.latency_ms,
            sanitize_opt(payload.provider),
            sanitize_opt(payload.model),
            payload.prompt_tokens,
            payload.completion_tokens,
            payload.total_tokens,
            payload.cost_usd,
            input,
            output,
            raw,
            attributes,
            "runtime_redacted",
            now
        ],
    )?;
    Ok(())
}

fn write_event(path: &Path, id: &str, payload: EventPayload) -> rusqlite::Result<()> {
    ensure_schema(path)?;
    let conn = open_db(path)?;
    let now = now_secs();
    let ts = payload.ts.unwrap_or(now);
    let event_type = sanitize_opt(payload.event_type).unwrap_or_else(|| "runtime_event".to_string());
    let subtype = sanitize_opt(payload.subtype);
    let severity = sanitize_opt(payload.severity).unwrap_or_else(|| "info".to_string());
    let message = sanitize_opt(payload.message);
    let agent_alias = sanitize_opt(payload.agent_alias);
    let agent_id = sanitize_opt(payload.agent_id);
    let source = sanitize_opt(payload.source);
    let raw = sanitize_json(payload.payload.unwrap_or_else(|| json!({})));
    let raw_json = raw.to_string();
    let path_value = sanitize_opt(payload.path);
    let dst_host = sanitize_opt(payload.dst_host);
    let dst_ip = sanitize_opt(payload.dst_ip);
    let verdict = sanitize_opt(payload.verdict);
    let process_name = sanitize_opt(payload.process_name);
    let container_id = sanitize_opt(payload.container_id);
    let trace_id = sanitize_opt(payload.trace_id);
    let session_id = sanitize_opt(payload.session_id);
    let provider = sanitize_opt(payload.provider);
    let model = sanitize_opt(payload.model);
    conn.execute(
        r#"
        INSERT INTO observability_events (
          id, trace_id, session_id, agent_id, agent_alias, source, event_type, subtype, severity,
          message, ts, latency_ms, provider, model, payload_json, redaction_state, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
        "#,
        params![
            id,
            trace_id.clone(),
            session_id.clone(),
            agent_id.clone(),
            agent_alias.clone(),
            source.clone(),
            event_type.clone(),
            subtype.clone(),
            severity.clone(),
            message.clone(),
            ts,
            payload.latency_ms,
            provider,
            model,
            raw_json.clone(),
            "runtime_redacted",
            now
        ],
    )?;
    conn.execute(
        r#"
        INSERT INTO runtime_events (
          id, ts, agent_alias, agent_id, event_type, subtype, severity, path, dst_host, dst_ip,
          dst_port, verdict, process_name, container_id, raw_json
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
        "#,
        params![
            id,
            ts,
            agent_alias,
            agent_id,
            event_type,
            subtype,
            severity,
            path_value,
            dst_host,
            dst_ip,
            payload.dst_port,
            verdict,
            process_name,
            container_id,
            raw_json
        ],
    )?;
    Ok(())
}

fn status_summary(path: &Path) -> rusqlite::Result<Value> {
    ensure_schema(path)?;
    let conn = open_db(path)?;
    let traces: i64 = conn.query_row("SELECT COUNT(*) FROM observability_traces", [], |row| row.get(0))?;
    let spans: i64 = conn.query_row("SELECT COUNT(*) FROM observability_spans", [], |row| row.get(0))?;
    let events: i64 = conn.query_row("SELECT COUNT(*) FROM observability_events", [], |row| row.get(0))?;
    let alerts: i64 = conn.query_row(
        "SELECT COUNT(*) FROM observability_events WHERE lower(severity) IN ('warn','warning','error','critical')",
        [],
        |row| row.get(0),
    )?;
    Ok(json!({
        "ok": true,
        "service": "armorer-gateway",
        "mode": "observability-collector",
        "traces": traces,
        "spans": spans,
        "events": events,
        "alerts": alerts,
        "db_path": path
    }))
}

fn sanitize_json(value: Value) -> Value {
    match value {
        Value::String(text) => Value::String(sanitize_string(&text)),
        Value::Array(items) => Value::Array(items.into_iter().map(sanitize_json).collect()),
        Value::Object(map) => {
            let mut next = Map::new();
            for (key, value) in map {
                if is_secret_key(&key) {
                    next.insert(key, Value::String("[secret redacted]".to_string()));
                } else {
                    next.insert(key, sanitize_json(value));
                }
            }
            Value::Object(next)
        }
        other => other,
    }
}

fn sanitize_opt(value: Option<String>) -> Option<String> {
    value.map(|text| sanitize_string(&text))
}

fn sanitize_string(value: &str) -> String {
    let mut next = value.to_string();
    for regex in secret_regexes() {
        next = regex.replace_all(&next, "$1[secret redacted]").to_string();
    }
    next
}

fn secret_regexes() -> &'static [Regex] {
    static REGEXES: OnceLock<Vec<Regex>> = OnceLock::new();
    REGEXES.get_or_init(|| {
        vec![
            Regex::new(r"(?i)\b(api[_-]?key|token|secret|password)\s*[:=]\s*([^\s,;]+)").unwrap(),
            Regex::new(r"(?i)\b(bearer\s+)([a-z0-9._\-]{16,})").unwrap(),
            Regex::new(r"\b(sk-[A-Za-z0-9_-]{12,})\b").unwrap(),
            Regex::new(r"\b([0-9]{8,10}:[A-Za-z0-9_-]{20,})\b").unwrap(),
        ]
    })
}

fn is_secret_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.ends_with("_KEY")
        || upper.ends_with("_TOKEN")
        || upper.ends_with("_SECRET")
        || upper.contains("PASSWORD")
}

fn config_dir() -> PathBuf {
    if let Ok(value) = env::var("ARMORER_CONFIG_DIR").or_else(|_| env::var("CONFIG_DIR")) {
        if !value.trim().is_empty() {
            return PathBuf::from(value);
        }
    }
    let home = env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".armorer")
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0)
}

fn random_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!("obs-{nanos:x}-{}", std::process::id())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_secret_values() {
        let input = json!({
            "message": "use token=abc123456789012345 and bearer qwertyuiopasdfgh",
            "OPENAI_API_KEY": "sk-test-secret-value"
        });
        let out = sanitize_json(input).to_string();
        assert!(out.contains("[secret redacted]"));
        assert!(!out.contains("sk-test-secret-value"));
        assert!(!out.contains("abc123456789012345"));
    }
}
