use std::env;
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};

const DEFAULT_IMAGE: &str = "ghcr.io/armorerlabs/armorer/appliance:stable";
const DEFAULT_CONTAINER: &str = "armorer";
const DEFAULT_PORT: u16 = 3000;

#[derive(Debug, Clone)]
struct Config {
    image: String,
    container: String,
    port: u16,
    data_dir: PathBuf,
    no_pull: bool,
}

fn main() {
    if let Err(error) = run(env::args().skip(1).collect()) {
        eprintln!("Armorer error: {error}");
        std::process::exit(1);
    }
}

fn run(args: Vec<String>) -> Result<(), String> {
    let command = args.first().map(String::as_str).unwrap_or("help");
    let config = Config::from_args(&args[1..])?;
    match command {
        "start" => start(&config),
        "stop" => stop(&config),
        "status" => status(&config),
        "logs" => logs(
            &config,
            args[1..].iter().any(|arg| arg == "--follow" || arg == "-f"),
        ),
        "update" => update(&config),
        "doctor" => doctor(&config),
        "open" => open(&config),
        "version" | "--version" | "-V" => {
            println!("armorer launcher {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        "help" | "--help" | "-h" => {
            print_help();
            Ok(())
        }
        other => Err(format!("unknown command '{other}'. Run 'armorer help'.")),
    }
}

impl Config {
    fn from_args(args: &[String]) -> Result<Self, String> {
        let mut image = env::var("ARMORER_IMAGE").unwrap_or_else(|_| DEFAULT_IMAGE.to_string());
        let mut container =
            env::var("ARMORER_CONTAINER").unwrap_or_else(|_| DEFAULT_CONTAINER.to_string());
        let mut port = env::var("ARMORER_UI_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .unwrap_or(DEFAULT_PORT);
        let mut data_dir = env::var("ARMORER_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home_dir().join(".armorer"));
        let mut no_pull = false;

        let mut index = 0;
        while index < args.len() {
            match args[index].as_str() {
                "--image" => {
                    index += 1;
                    image = args
                        .get(index)
                        .ok_or("--image requires a value")?
                        .to_string();
                }
                "--container" => {
                    index += 1;
                    container = args
                        .get(index)
                        .ok_or("--container requires a value")?
                        .to_string();
                }
                "--port" => {
                    index += 1;
                    let raw = args.get(index).ok_or("--port requires a value")?;
                    port = raw
                        .parse::<u16>()
                        .map_err(|_| format!("invalid port '{raw}'"))?;
                }
                "--home" => {
                    index += 1;
                    data_dir = PathBuf::from(args.get(index).ok_or("--home requires a value")?);
                }
                "--no-pull" => no_pull = true,
                "--follow" | "-f" => {}
                unknown if unknown.starts_with('-') => {
                    return Err(format!("unknown option '{unknown}'"))
                }
                _ => {}
            }
            index += 1;
        }

        Ok(Self {
            image,
            container,
            port,
            data_dir,
            no_pull,
        })
    }

    fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn installed_dir(&self) -> PathBuf {
        self.data_dir.join("installed")
    }

    fn codex_addon_root(&self) -> PathBuf {
        self.data_dir.join("addons").join("codex")
    }

    fn codex_addon_dir(&self) -> PathBuf {
        self.codex_addon_root().join(".codex")
    }
}

fn start(config: &Config) -> Result<(), String> {
    ensure_docker()?;
    ensure_dirs(config)?;
    import_existing_codex_auth(config)?;
    let socket = docker_socket_mount_path();
    if container_exists(&config.container)? {
        if container_running(&config.container)? {
            println!("Armorer is already running at {}", config.url());
            return Ok(());
        }
        docker(["rm", "-f", &config.container])?;
    }
    if !config.no_pull {
        println!("Pulling {}...", config.image);
        docker(["pull", &config.image])?;
    }
    ensure_port_available(config.port)?;

    let mut args = vec![
        "run".to_string(),
        "-d".to_string(),
        "--name".to_string(),
        config.container.clone(),
        "--restart".to_string(),
        "unless-stopped".to_string(),
        "--label".to_string(),
        "io.armorer.managed=true".to_string(),
        "-p".to_string(),
        format!("127.0.0.1:{}:3000", config.port),
        "-e".to_string(),
        "PORT=3000".to_string(),
        "-e".to_string(),
        "ARMORER_CONFIG_DIR=/root/.armorer".to_string(),
        "-e".to_string(),
        format!("ARMORER_HOST_CONFIG_DIR={}", config.data_dir.display()),
        "-v".to_string(),
        format!("{}:/root/.armorer", config.data_dir.display()),
        "-v".to_string(),
        format!("{}:/app/installed", config.installed_dir().display()),
    ];
    if let Some(path) = socket {
        args.extend([
            "-v".to_string(),
            format!("{}:/var/run/docker.sock", path.display()),
            "-e".to_string(),
            "DOCKER_HOST=unix:///var/run/docker.sock".to_string(),
        ]);
    }
    args.extend([
        "-v".to_string(),
        format!("{}:/root/.codex", config.codex_addon_dir().display()),
        "-e".to_string(),
        format!(
            "ARMORER_HOST_CODEX_DIR={}",
            config.codex_addon_dir().display()
        ),
        "-e".to_string(),
        format!(
            "ARMORER_HOST_CODEX_LOGIN_HOME={}",
            config.codex_addon_root().display()
        ),
    ]);
    args.push(config.image.clone());

    docker_owned(args)?;
    println!("Armorer is running at {}", config.url());
    Ok(())
}

fn stop(config: &Config) -> Result<(), String> {
    ensure_docker()?;
    if !container_exists(&config.container)? {
        println!("Armorer is not running.");
        return Ok(());
    }
    docker(["rm", "-f", &config.container])?;
    println!(
        "Armorer stopped. Data remains in {}.",
        config.data_dir.display()
    );
    Ok(())
}

fn status(config: &Config) -> Result<(), String> {
    ensure_docker()?;
    let exists = container_exists(&config.container)?;
    let running = exists && container_running(&config.container)?;
    println!("Armorer container: {}", config.container);
    println!("Image: {}", config.image);
    println!("URL: {}", config.url());
    println!("Data: {}", config.data_dir.display());
    println!("Installed agents: {}", config.installed_dir().display());
    println!("Codex add-on: {}", config.codex_addon_dir().display());
    println!(
        "State: {}",
        if running {
            "running"
        } else if exists {
            "stopped"
        } else {
            "not installed"
        }
    );
    Ok(())
}

fn logs(config: &Config, follow: bool) -> Result<(), String> {
    ensure_docker()?;
    if !container_exists(&config.container)? {
        return Err("Armorer container does not exist. Run 'armorer start' first.".to_string());
    }
    let mut command = Command::new("docker");
    command.arg("logs");
    if follow {
        command.arg("-f");
    }
    command.arg(&config.container);
    let status = command
        .status()
        .map_err(|error| format!("failed to read logs: {error}"))?;
    status_result(status, "docker logs")
}

fn update(config: &Config) -> Result<(), String> {
    ensure_docker()?;
    println!("Updating {}...", config.image);
    docker(["pull", &config.image])?;
    if container_exists(&config.container)? {
        docker(["rm", "-f", &config.container])?;
    }
    let mut next = config.clone();
    next.no_pull = true;
    start(&next)
}

fn doctor(config: &Config) -> Result<(), String> {
    let mut failed = false;
    check(
        "OS",
        matches!(env::consts::OS, "macos" | "linux"),
        "macOS and Linux are supported",
        &mut failed,
    );
    check(
        "Docker CLI",
        command_exists("docker"),
        "docker command is on PATH",
        &mut failed,
    );
    check(
        "Docker engine",
        docker(["version"]).is_ok(),
        "docker engine responds",
        &mut failed,
    );
    check(
        "Docker Compose",
        docker(["compose", "version"]).is_ok(),
        "docker compose plugin responds",
        &mut failed,
    );
    if let Some(socket) = docker_socket_mount_path() {
        check(
            "Docker socket",
            env::consts::OS == "macos" || socket.exists(),
            &format!("{}", socket.display()),
            &mut failed,
        );
    } else {
        check(
            "Docker socket",
            false,
            "could not resolve a unix Docker socket",
            &mut failed,
        );
    }
    check(
        "Data directory",
        ensure_dirs(config).is_ok(),
        &format!("{}", config.data_dir.display()),
        &mut failed,
    );
    check(
        "Codex add-on",
        true,
        format!(
            "{}; login home {}",
            config.codex_addon_dir().display(),
            config.codex_addon_root().display()
        )
        .as_str(),
        &mut failed,
    );
    check(
        "Port",
        port_available_or_running(config.port, &config.container),
        &format!("127.0.0.1:{}", config.port),
        &mut failed,
    );
    if failed {
        Err("doctor found blocking issues".to_string())
    } else {
        println!("Armorer doctor passed.");
        Ok(())
    }
}

fn open(config: &Config) -> Result<(), String> {
    let url = config.url();
    let opener = if env::consts::OS == "macos" {
        "open"
    } else {
        "xdg-open"
    };
    Command::new(opener)
        .arg(&url)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|error| format!("failed to open {url}: {error}"))?;
    println!("Opened {url}");
    Ok(())
}

fn ensure_dirs(config: &Config) -> Result<(), String> {
    fs::create_dir_all(&config.data_dir)
        .map_err(|error| format!("failed to create {}: {error}", config.data_dir.display()))?;
    fs::create_dir_all(config.installed_dir())
        .map_err(|error| format!("failed to create installed directory: {error}"))?;
    fs::create_dir_all(config.codex_addon_dir())
        .map_err(|error| format!("failed to create Codex add-on directory: {error}"))?;
    Ok(())
}

fn import_existing_codex_auth(config: &Config) -> Result<(), String> {
    let source = home_dir().join(".codex");
    let target = config.codex_addon_dir();
    if !source.exists() || target.join("auth.json").exists() {
        return Ok(());
    }
    copy_dir_contents(&source, &target)
        .map_err(|error| format!("failed to import existing Codex auth: {error}"))
}

fn copy_dir_contents(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let source_path = entry.path();
        let target_path = target.join(entry.file_name());
        let metadata = entry.metadata()?;
        if metadata.is_dir() {
            copy_dir_contents(&source_path, &target_path)?;
        } else if metadata.is_file() && !target_path.exists() {
            fs::copy(&source_path, &target_path)?;
        }
    }
    Ok(())
}

fn ensure_docker() -> Result<(), String> {
    if !command_exists("docker") {
        return Err(
            "docker is required. Install Docker Engine, Docker Desktop, or Colima with docker CLI."
                .to_string(),
        );
    }
    docker(["version"])?;
    Ok(())
}

fn docker<const N: usize>(args: [&str; N]) -> Result<String, String> {
    let output = Command::new("docker")
        .args(args)
        .output()
        .map_err(|error| format!("failed to run docker: {error}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn docker_owned(args: Vec<String>) -> Result<String, String> {
    let output = Command::new("docker")
        .args(args)
        .output()
        .map_err(|error| format!("failed to run docker: {error}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn container_exists(name: &str) -> Result<bool, String> {
    let status = Command::new("docker")
        .args(["inspect", name])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|error| format!("failed to inspect container: {error}"))?;
    Ok(status.success())
}

fn container_running(name: &str) -> Result<bool, String> {
    let output = docker(["inspect", "-f", "{{.State.Running}}", name])?;
    Ok(output.trim() == "true")
}

fn docker_socket_path() -> Option<PathBuf> {
    if let Ok(host) = env::var("DOCKER_HOST") {
        if let Some(path) = unix_socket_from_host(&host) {
            return Some(path);
        }
    }
    if let Ok(host) = docker([
        "context",
        "inspect",
        "--format",
        "{{.Endpoints.docker.Host}}",
    ]) {
        if let Some(path) = unix_socket_from_host(host.trim()) {
            return Some(path);
        }
    }
    let default = PathBuf::from("/var/run/docker.sock");
    default.exists().then_some(default)
}

fn docker_socket_mount_path() -> Option<PathBuf> {
    let socket = docker_socket_path()?;
    if env::consts::OS == "macos" && socket.to_string_lossy().contains(".colima") {
        return Some(PathBuf::from("/var/run/docker.sock"));
    }
    Some(socket)
}

fn unix_socket_from_host(host: &str) -> Option<PathBuf> {
    host.strip_prefix("unix://")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn ensure_port_available(port: u16) -> Result<(), String> {
    TcpListener::bind(("127.0.0.1", port))
        .map(|_| ())
        .map_err(|_| format!("127.0.0.1:{port} is already in use"))
}

fn port_available_or_running(port: u16, container: &str) -> bool {
    ensure_port_available(port).is_ok() || container_running(container).unwrap_or(false)
}

fn check(name: &str, ok: bool, detail: &str, failed: &mut bool) {
    if ok {
        println!("[ok] {name}: {detail}");
    } else {
        println!("[fail] {name}: {detail}");
        *failed = true;
    }
}

fn command_exists(name: &str) -> bool {
    Command::new(name)
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn status_result(status: ExitStatus, context: &str) -> Result<(), String> {
    if status.success() {
        Ok(())
    } else {
        Err(format!("{context} exited with {status}"))
    }
}

fn home_dir() -> PathBuf {
    env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| Path::new(".").to_path_buf())
}

fn print_help() {
    println!(
        "{}",
        [
            "armorer native launcher",
            "",
            "Commands:",
            "  start [--image IMAGE] [--port PORT] [--home PATH] [--no-pull]",
            "  stop",
            "  status",
            "  logs [--follow]",
            "  update [--image IMAGE]",
            "  doctor",
            "  open",
            "  version",
            "",
            "Environment:",
            "  ARMORER_IMAGE       Container image. Defaults to ghcr.io/armorerlabs/armorer/appliance:stable.",
            "  ARMORER_UI_PORT     Host UI port. Defaults to 3000.",
            "  ARMORER_HOME        Data directory. Defaults to ~/.armorer.",
            "  ARMORER_CONTAINER   Container name. Defaults to armorer."
        ]
        .join("\n")
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_unix_socket_hosts() {
        assert_eq!(
            unix_socket_from_host("unix:///tmp/docker.sock"),
            Some(PathBuf::from("/tmp/docker.sock"))
        );
        assert_eq!(unix_socket_from_host("tcp://127.0.0.1:2375"), None);
    }

    #[test]
    fn parses_launcher_options() {
        let config = Config::from_args(&[
            "--image".into(),
            "example/armorer:v1".into(),
            "--port".into(),
            "3018".into(),
            "--home".into(),
            "/tmp/armorer".into(),
            "--no-pull".into(),
        ])
        .unwrap();
        assert_eq!(config.image, "example/armorer:v1");
        assert_eq!(config.port, 3018);
        assert_eq!(config.data_dir, PathBuf::from("/tmp/armorer"));
        assert!(config.no_pull);
    }

    #[test]
    fn rejects_bad_port() {
        assert!(Config::from_args(&["--port".into(), "nope".into()]).is_err());
    }

    #[test]
    fn keeps_default_image_stable() {
        let config = Config::from_args(&[]).unwrap();
        assert_eq!(config.image, DEFAULT_IMAGE);
        assert_eq!(config.container, DEFAULT_CONTAINER);
        assert_eq!(config.port, DEFAULT_PORT);
    }
}
