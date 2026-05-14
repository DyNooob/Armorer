use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        Some("health") => {
            let config_dir = config_dir();
            let vault_path = config_dir.join("armorer-vault.json");
            let key_path = config_dir.join("armorer-vault.key");
            let vault_present = vault_path.exists();
            let key_present = key_path.exists();
            let key_len = fs::read_to_string(&key_path)
                .map(|value| value.trim().len())
                .unwrap_or(0);
            println!(
                "{{\"ok\":{},\"service\":\"armorer-gateway\",\"vault_present\":{},\"key_present\":{},\"key_length\":{},\"mode\":\"health-only\"}}",
                vault_present && key_present && key_len > 0,
                vault_present,
                key_present,
                key_len
            );
        }
        Some("resolve") => {
            let name = args.next().unwrap_or_default();
            if name.trim().is_empty() {
                eprintln!("secret name is required");
                std::process::exit(2);
            }
            println!(
                "{{\"ok\":true,\"service\":\"armorer-gateway\",\"resolved\":false,\"name\":\"{}\",\"mode\":\"metadata-only\"}}",
                escape_json(&name)
            );
        }
        _ => {
            println!("armorer-gateway 0.1.0");
            println!("commands: health, resolve <secret-name>");
        }
    }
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

fn escape_json(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
}
