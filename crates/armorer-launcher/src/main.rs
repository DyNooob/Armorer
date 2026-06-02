use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::fs::FileTypeExt;

const DEFAULT_IMAGE: &str = "ghcr.io/armorerlabs/armorer/appliance:stable";
const DEFAULT_CONTAINER: &str = "armorer";
const DEFAULT_PORT: u16 = 3000;
const DEFAULT_BOOT_TIMEOUT_SECONDS: u64 = 60;
const APPLIANCE_STATE_VERSION: u8 = 1;

#[derive(Debug, Clone)]
struct Config {
    image: String,
    image_explicit: bool,
    container: String,
    port: u16,
    data_dir: PathBuf,
    no_pull: bool,
    log_tail: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DockerSocketMount {
    source: PathBuf,
    destination: PathBuf,
    label: String,
    explicit: bool,
}

#[derive(Debug)]
struct HttpResponse {
    status: u16,
    body: String,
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
        let mut image_explicit = false;
        let mut image = match env::var("ARMORER_IMAGE") {
            Ok(value) if !value.trim().is_empty() => {
                image_explicit = true;
                value
            }
            _ => DEFAULT_IMAGE.to_string(),
        };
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
        let mut log_tail = None;

        let mut index = 0;
        while index < args.len() {
            match args[index].as_str() {
                "--image" => {
                    index += 1;
                    image = args
                        .get(index)
                        .ok_or("--image requires a value")?
                        .to_string();
                    image_explicit = true;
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
                "--tail" => {
                    index += 1;
                    let raw = args.get(index).ok_or("--tail requires a value")?;
                    log_tail = Some(
                        raw.parse::<usize>()
                            .map_err(|_| format!("invalid tail count '{raw}'"))?,
                    );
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

        if !image_explicit {
            if let Some(saved_image) = appliance_state_field_path(
                &data_dir.join("appliance-state.json"),
                "configured_image",
            )
            .filter(|value| !value.trim().is_empty())
            {
                image = saved_image;
            }
        }

        Ok(Self {
            image,
            image_explicit,
            container,
            port,
            data_dir,
            no_pull,
            log_tail,
        })
    }

    fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn healthz_url(&self) -> String {
        format!("{}/api/healthz", self.url())
    }

    fn readyz_url(&self) -> String {
        format!("{}/api/readyz", self.url())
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

    fn state_file(&self) -> PathBuf {
        self.data_dir.join("appliance-state.json")
    }

    fn boot_timeout(&self) -> Duration {
        let seconds = env::var("ARMORER_BOOT_TIMEOUT")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|value| *value > 0)
            .unwrap_or(DEFAULT_BOOT_TIMEOUT_SECONDS);
        Duration::from_secs(seconds)
    }
}

fn start(config: &Config) -> Result<(), String> {
    ensure_docker()?;
    ensure_dirs(config)?;
    if let Err(error) = import_existing_codex_auth(config) {
        eprintln!("Warning: could not import existing Codex auth: {error}");
        eprintln!("Armorer will still start; use the Codex setup button in the UI if model auth is needed.");
    }
    let sockets = docker_socket_mounts()?;
    let host_engine = docker_engine_fingerprint()?;

    if !config.no_pull {
        println!("Pulling {}...", config.image);
        docker(["pull", &config.image])?;
    }
    let requested_image_id = docker_image_id(&config.image).ok();

    if container_exists(&config.container)? {
        if container_running(&config.container)? {
            match running_container_ready(config, &host_engine, requested_image_id.as_deref()) {
                Ok(()) => {
                    write_appliance_state(config).ok();
                    println!("Armorer is already running at {}", config.url());
                    return Ok(());
                }
                Err(error) => {
                    println!("Existing Armorer container is not healthy: {error}");
                    println!("Recreating Armorer container...");
                }
            }
        }
        docker(["rm", "-f", &config.container])?;
    }

    ensure_port_available(config.port)?;

    let mut failures = Vec::new();
    for socket in sockets {
        println!(
            "Starting Armorer with Docker socket {} ({})...",
            socket.source.display(),
            socket.label
        );
        match run_container(config, &socket) {
            Ok(_) => {}
            Err(error) => {
                let _ = docker(["rm", "-f", &config.container]);
                failures.push(format!("{}: docker run failed: {error}", socket.label));
                continue;
            }
        }

        match wait_for_appliance_ready(config, &host_engine, config.boot_timeout()) {
            Ok(_) => {
                write_appliance_state(config).ok();
                println!("Armorer is running at {}", config.url());
                return Ok(());
            }
            Err(error) => {
                print_start_diagnostics(config, &error);
                let _ = docker(["rm", "-f", &config.container]);
                failures.push(format!("{}: {error}", socket.label));
            }
        }
    }

    Err(format!(
        "Armorer appliance failed to start with all Docker socket candidates:\n{}",
        failures
            .iter()
            .map(|failure| format!("  - {failure}"))
            .collect::<Vec<_>>()
            .join("\n")
    ))
}

fn run_container(config: &Config, socket: &DockerSocketMount) -> Result<String, String> {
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
        "-e".to_string(),
        format!(
            "ARMORER_HOST_INSTALL_ROOT={}",
            config.installed_dir().display()
        ),
        "-v".to_string(),
        format!("{}:/root/.armorer", config.data_dir.display()),
        "-v".to_string(),
        format!("{}:/app/installed", config.installed_dir().display()),
        "-v".to_string(),
        format!(
            "{}:{}",
            socket.source.display(),
            socket.destination.display()
        ),
        "-e".to_string(),
        format!("DOCKER_HOST=unix://{}", socket.destination.display()),
        "-v".to_string(),
        format!("{}:/root/.codex", config.codex_addon_dir().display()),
        "-e".to_string(),
        "ARMORER_CODEX_DIR=/root/.codex".to_string(),
        "-e".to_string(),
        "ARMORER_CODEX_LOGIN_HOME=/root".to_string(),
        "-e".to_string(),
        "CODEX_HOME=/root/.codex".to_string(),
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
    ];
    args.push(config.image.clone());
    docker_owned(args)
}

fn running_container_ready(
    config: &Config,
    host_engine: &str,
    requested_image_id: Option<&str>,
) -> Result<(), String> {
    let actual = container_config_image(&config.container)?;
    if actual.trim() != config.image.trim() {
        return Err(format!(
            "running image is {actual}, requested image is {}",
            config.image
        ));
    }
    if let Some(requested) = requested_image_id {
        let running_id = container_image_id(&config.container)?;
        if running_id.trim() != requested.trim() {
            return Err(format!(
                "running image digest/id is stale: running={}, requested={}",
                running_id.trim(),
                requested.trim()
            ));
        }
    }
    verify_container_config(config)?;
    verify_mount_liveness(config)?;
    verify_nested_docker(&config.container, host_engine)?;
    let health = http_get_healthz(config)?;
    if health.status != 200 {
        return Err(format!(
            "{} returned HTTP {}: {}",
            config.healthz_url(),
            health.status,
            truncate(&health.body, 500)
        ));
    }
    let ready = http_get_readyz(config)?;
    if ready.status != 200 && ready.status != 404 {
        return Err(format!(
            "{} returned HTTP {}: {}",
            config.readyz_url(),
            ready.status,
            truncate(&ready.body, 500)
        ));
    }
    Ok(())
}

fn wait_for_appliance_ready(
    config: &Config,
    host_engine: &str,
    timeout: Duration,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let mut last_error = "Armorer did not become ready.".to_string();
    while Instant::now() < deadline {
        if !container_running(&config.container).unwrap_or(false) {
            return Err("Armorer container exited during startup".to_string());
        }

        match verify_mount_liveness(config) {
            Ok(_) => {}
            Err(error) => {
                last_error = error;
                thread::sleep(Duration::from_secs(1));
                continue;
            }
        }

        match verify_nested_docker(&config.container, host_engine) {
            Ok(_) => {}
            Err(error) if error.contains("daemon mismatch") => return Err(error),
            Err(error) => {
                last_error = error;
                thread::sleep(Duration::from_secs(1));
                continue;
            }
        }

        let health_status =
            container_health_status(&config.container).unwrap_or_else(|_| "unknown".to_string());
        match http_get_healthz(config) {
            Ok(response) if response.status == 200 && health_status != "unhealthy" => {
                match http_get_readyz(config) {
                    Ok(ready) if ready.status == 200 || ready.status == 404 => return Ok(()),
                    Ok(ready) => {
                        last_error = format!(
                            "health={} {} returned HTTP {}: {}",
                            health_status,
                            config.readyz_url(),
                            ready.status,
                            truncate(&ready.body, 500)
                        );
                    }
                    Err(error) => {
                        last_error =
                            format!("{} is not reachable yet: {error}", config.readyz_url());
                    }
                }
            }
            Ok(response) => {
                last_error = format!(
                    "health={} {} returned HTTP {}: {}",
                    health_status,
                    config.healthz_url(),
                    response.status,
                    truncate(&response.body, 500)
                );
            }
            Err(error) => {
                last_error = format!("{} is not reachable yet: {error}", config.healthz_url());
            }
        }

        thread::sleep(Duration::from_secs(1));
    }
    Err(last_error)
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
    println!("Configured image: {}", config.image);
    if exists {
        println!(
            "Running image: {}",
            container_config_image(&config.container)?
        );
        println!(
            "Image digest/id: {}",
            docker(["inspect", "-f", "{{.Image}}", &config.container])?
        );
    }
    println!("URL: {}", config.url());
    println!("Data: {}", config.data_dir.display());
    println!("Installed agents: {}", config.installed_dir().display());
    println!("Codex add-on: {}", config.codex_addon_dir().display());
    println!("State file: {}", config.state_file().display());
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
    let mut command = docker_command();
    command.arg("logs");
    if let Some(tail) = config.log_tail {
        command.arg("--tail").arg(tail.to_string());
    }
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
    let installer_url = env::var("ARMORER_INSTALL_URL")
        .unwrap_or_else(|_| "https://armorerlabs.com/install".into());
    let image = update_image(config);
    let version = env::var("ARMORER_VERSION").unwrap_or_else(|_| version_from_image(&image));
    let bin_dir = env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| home_dir().join(".local").join("bin"));
    println!(
        "Updating Armorer via installer channel {} with image {}...",
        version, image
    );
    let script = format!(
        "curl -fsSL {} | ARMORER_VERSION={} ARMORER_IMAGE={} ARMORER_UI_PORT={} ARMORER_BIN_DIR={} sh -s -- --yes --no-open",
        shell_quote(&installer_url),
        shell_quote(&version),
        shell_quote(&image),
        shell_quote(&config.port.to_string()),
        shell_quote(bin_dir.to_string_lossy().as_ref())
    );
    let status = Command::new("sh")
        .arg("-c")
        .arg(script)
        .status()
        .map_err(|error| format!("failed to run installer: {error}"))?;
    status_result(status, "armorer update installer")
}

fn update_image(config: &Config) -> String {
    if config.image_explicit {
        return config.image.clone();
    }
    appliance_state_field(config, "configured_image")
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| config.image.clone())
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
    let host_engine = docker_engine_fingerprint();
    check(
        "Docker engine",
        host_engine.is_ok(),
        host_engine
            .as_deref()
            .unwrap_or("docker engine did not respond"),
        &mut failed,
    );
    check(
        "Docker Compose",
        docker(["compose", "version"]).is_ok(),
        "docker compose plugin responds",
        &mut failed,
    );

    let running_socket_source = if container_exists(&config.container).unwrap_or(false) {
        container_docker_socket_source(&config.container).ok()
    } else {
        None
    };
    match docker_socket_mounts() {
        Ok(sockets) => {
            for socket in &sockets {
                println!(
                    "[info] Docker socket candidate: {} -> {} ({}){}",
                    socket.source.display(),
                    socket.destination.display(),
                    socket.label,
                    if socket.explicit { " explicit" } else { "" }
                );
            }
            if sockets.len() > 1 {
                let choice = running_socket_source
                    .as_deref()
                    .map(|source| format!("running container mounts {source}"))
                    .unwrap_or_else(|| {
                        format!(
                            "start will validate candidates in order, beginning with {}",
                            sockets[0].source.display()
                        )
                    });
                println!("[warn] Multiple Docker sockets detected; {choice}. Override with ARMORER_DOCKER_SOCKET=/path/to/docker.sock.");
            }
            let chosen_detail = running_socket_source
                .as_deref()
                .map(|source| format!("running container mounts {source}"))
                .unwrap_or_else(|| format!("first candidate {}", sockets[0].source.display()));
            check("Docker socket", true, &chosen_detail, &mut failed);
        }
        Err(error) => check("Docker socket", false, &error, &mut failed),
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

    if container_exists(&config.container).unwrap_or(false) {
        println!(
            "[info] Running image: {}",
            container_config_image(&config.container).unwrap_or_else(|error| error)
        );
        println!(
            "[info] Image digest/id: {}",
            docker(["inspect", "-f", "{{.Image}}", &config.container])
                .unwrap_or_else(|error| error)
        );
        println!(
            "[info] Image metadata:\n{}",
            docker_exec_output(
                &config.container,
                &[
                    "sh",
                    "-lc",
                    "printf 'ARMORER_IMAGE_SHA=%s\\nARMORER_IMAGE_BUILD_TIME=%s\\n' \"${ARMORER_IMAGE_SHA:-}\" \"${ARMORER_IMAGE_BUILD_TIME:-}\""
                ],
            )
            .unwrap_or_else(|error| error)
        );
        println!(
            "[info] Appliance state: {}",
            fs::read_to_string(config.state_file())
                .map(|value| truncate(&value, 2000))
                .unwrap_or_else(|_| "legacy install: no appliance-state.json yet".to_string())
        );
        match verify_mount_liveness(config) {
            Ok(detail) => check("Container config mount", true, &detail, &mut failed),
            Err(error) => check("Container config mount", false, &error, &mut failed),
        }
        match host_engine.as_deref() {
            Ok(engine) => match verify_nested_docker(&config.container, engine) {
                Ok(detail) => check("Nested Docker", true, &detail, &mut failed),
                Err(error) => check("Nested Docker", false, &error, &mut failed),
            },
            Err(_) => check(
                "Nested Docker",
                false,
                "host engine fingerprint unavailable",
                &mut failed,
            ),
        }
        match http_get_healthz(config) {
            Ok(response) => {
                println!(
                    "[info] /api/healthz response: {}",
                    truncate(&response.body, 2000)
                );
                check(
                    "Armorer health endpoint",
                    response.status == 200,
                    &format!("HTTP {}", response.status),
                    &mut failed,
                );
            }
            Err(error) => check("Armorer health endpoint", false, &error, &mut failed),
        }
        match http_get_readyz(config) {
            Ok(response) => {
                println!(
                    "[info] /api/readyz response: {}",
                    truncate(&response.body, 2000)
                );
                check(
                    "Armorer UI readiness endpoint",
                    response.status == 200 || response.status == 404,
                    &format!("HTTP {}", response.status),
                    &mut failed,
                );
            }
            Err(error) => check("Armorer UI readiness endpoint", false, &error, &mut failed),
        }
    }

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
    if !source.exists() {
        return Ok(());
    }
    let source_auth = source.join("auth.json");
    if !source_auth.exists() {
        return Ok(());
    }
    let target_auth = target.join("auth.json");
    let should_sync = !target_auth.exists()
        || source_newer_than_target(&source_auth, &target_auth)
        || (codex_auth_expired(&target_auth) && !codex_auth_expired(&source_auth));
    if !should_sync {
        return Ok(());
    }
    fs::create_dir_all(&target)
        .map_err(|error| format!("failed to create {}: {error}", target.display()))?;
    copy_auth_file(&source_auth, &target_auth)
        .map_err(|error| format!("failed to import existing Codex auth: {error}"))
}

fn copy_auth_file(source: &Path, target: &Path) -> std::io::Result<()> {
    match fs::copy(source, target) {
        Ok(_) => {}
        Err(first_error) => {
            if target.exists() {
                fs::remove_file(target)?;
                fs::copy(source, target)?;
            } else {
                return Err(first_error);
            }
        }
    }
    restrict_owner_read_write(target)?;
    Ok(())
}

#[cfg(unix)]
fn restrict_owner_read_write(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = fs::metadata(path)?.permissions();
    permissions.set_mode(0o600);
    fs::set_permissions(path, permissions)
}

#[cfg(not(unix))]
fn restrict_owner_read_write(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

fn source_newer_than_target(source: &Path, target: &Path) -> bool {
    let Ok(source_modified) = fs::metadata(source).and_then(|metadata| metadata.modified()) else {
        return false;
    };
    let Ok(target_modified) = fs::metadata(target).and_then(|metadata| metadata.modified()) else {
        return true;
    };
    source_modified > target_modified
}

fn codex_auth_expired(path: &Path) -> bool {
    let Ok(text) = fs::read_to_string(path) else {
        return true;
    };
    let Some(token) = json_string_field(&text, "access_token") else {
        return false;
    };
    let Some(exp) = jwt_expiry_seconds(&token) else {
        return false;
    };
    exp <= unix_time_ms() / 1000 + 60
}

fn json_string_field(text: &str, field: &str) -> Option<String> {
    let needle = format!("\"{field}\"");
    let start = text.find(&needle)?;
    let after = &text[start + needle.len()..];
    let colon = after.find(':')?;
    let mut chars = after[colon + 1..].trim_start().chars();
    if chars.next()? != '"' {
        return None;
    }
    let mut out = String::new();
    let mut escaped = false;
    for ch in chars {
        if escaped {
            out.push(ch);
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch == '"' {
            return Some(out);
        } else {
            out.push(ch);
        }
    }
    None
}

fn jwt_expiry_seconds(token: &str) -> Option<u128> {
    let payload = token.split('.').nth(1)?;
    let decoded = base64_url_decode(payload)?;
    let text = String::from_utf8(decoded).ok()?;
    json_number_field(&text, "exp")
}

fn json_number_field(text: &str, field: &str) -> Option<u128> {
    let needle = format!("\"{field}\"");
    let start = text.find(&needle)?;
    let after = &text[start + needle.len()..];
    let colon = after.find(':')?;
    let digits: String = after[colon + 1..]
        .trim_start()
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    digits.parse::<u128>().ok()
}

fn base64_url_decode(value: &str) -> Option<Vec<u8>> {
    let mut bits = 0u32;
    let mut bit_count = 0u8;
    let mut out = Vec::new();
    for ch in value.chars() {
        if ch == '=' {
            break;
        }
        let val = match ch {
            'A'..='Z' => ch as u8 - b'A',
            'a'..='z' => ch as u8 - b'a' + 26,
            '0'..='9' => ch as u8 - b'0' + 52,
            '-' => 62,
            '_' => 63,
            _ => return None,
        } as u32;
        bits = (bits << 6) | val;
        bit_count += 6;
        if bit_count >= 8 {
            bit_count -= 8;
            out.push(((bits >> bit_count) & 0xff) as u8);
        }
    }
    Some(out)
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
    let output = docker_command()
        .args(args)
        .output()
        .map_err(|error| format!("failed to run docker: {error}"))?;
    if !output.status.success() {
        return Err(command_error(&output.stdout, &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn docker_owned(args: Vec<String>) -> Result<String, String> {
    let output = docker_command()
        .args(args)
        .output()
        .map_err(|error| format!("failed to run docker: {error}"))?;
    if !output.status.success() {
        return Err(command_error(&output.stdout, &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn docker_exec_output(container: &str, args: &[&str]) -> Result<String, String> {
    let output = docker_command()
        .arg("exec")
        .arg(container)
        .args(args)
        .output()
        .map_err(|error| format!("failed to run docker exec: {error}"))?;
    if !output.status.success() {
        return Err(command_error(&output.stdout, &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn command_error(stdout: &[u8], stderr: &[u8]) -> String {
    let stderr = String::from_utf8_lossy(stderr).trim().to_string();
    if !stderr.is_empty() {
        return stderr;
    }
    String::from_utf8_lossy(stdout).trim().to_string()
}

fn docker_command() -> Command {
    let mut command = Command::new("docker");
    if env::var_os("DOCKER_HOST").is_none() {
        if let Some(socket) = env::var("ARMORER_DOCKER_SOCKET")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
        {
            command.env("DOCKER_HOST", format!("unix://{socket}"));
            command.env_remove("DOCKER_CONTEXT");
        }
    }
    command
}

fn container_exists(name: &str) -> Result<bool, String> {
    let status = docker_command()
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

fn container_config_image(name: &str) -> Result<String, String> {
    docker(["inspect", "-f", "{{.Config.Image}}", name])
}

fn docker_image_id(image: &str) -> Result<String, String> {
    docker(["image", "inspect", "-f", "{{.Id}}", image])
}

fn container_image_id(name: &str) -> Result<String, String> {
    docker(["inspect", "-f", "{{.Image}}", name])
}

fn verify_container_config(config: &Config) -> Result<(), String> {
    verify_mount_source(&config.container, "/root/.armorer", &config.data_dir)?;
    verify_mount_source(&config.container, "/app/installed", &config.installed_dir())?;
    verify_mount_source(&config.container, "/root/.codex", &config.codex_addon_dir())?;
    let host_config = container_env_value(&config.container, "ARMORER_HOST_CONFIG_DIR")?;
    if host_config.trim() != config.data_dir.to_string_lossy() {
        return Err(format!(
            "container points at data dir {host_config}, requested {}",
            config.data_dir.display()
        ));
    }
    Ok(())
}

fn verify_mount_source(container: &str, destination: &str, expected: &Path) -> Result<(), String> {
    let actual = container_mount_source(container, destination)?;
    let actual_path = fs::canonicalize(&actual).unwrap_or_else(|_| PathBuf::from(&actual));
    let expected_path = fs::canonicalize(expected).unwrap_or_else(|_| expected.to_path_buf());
    if actual_path != expected_path {
        return Err(format!(
            "container mount {destination} uses {actual}, requested {}",
            expected.display()
        ));
    }
    Ok(())
}

fn container_mount_source(name: &str, destination: &str) -> Result<String, String> {
    let source = docker([
        "inspect",
        "-f",
        &format!(
            "{{{{range .Mounts}}}}{{{{if eq .Destination {:?}}}}}{{{{.Source}}}}{{{{end}}}}{{{{end}}}}",
            destination
        ),
        name,
    ])?;
    if source.trim().is_empty() {
        return Err(format!("container does not mount {destination}"));
    }
    Ok(source)
}

fn container_env_value(name: &str, key: &str) -> Result<String, String> {
    let values = docker([
        "inspect",
        "-f",
        "{{range .Config.Env}}{{println .}}{{end}}",
        name,
    ])?;
    let prefix = format!("{key}=");
    Ok(values
        .lines()
        .find_map(|line| line.strip_prefix(&prefix))
        .unwrap_or("")
        .to_string())
}

fn container_docker_socket_source(name: &str) -> Result<String, String> {
    container_mount_source(name, "/var/run/docker.sock")
}

fn container_health_status(name: &str) -> Result<String, String> {
    docker([
        "inspect",
        "-f",
        "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}",
        name,
    ])
}

fn docker_engine_fingerprint() -> Result<String, String> {
    docker([
        "info",
        "--format",
        "{{.ID}}|{{.ServerVersion}}|{{.DockerRootDir}}",
    ])
}

fn unix_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

fn verify_nested_docker(container: &str, host_engine: &str) -> Result<String, String> {
    let nested = docker_exec_output(
        container,
        &[
            "docker",
            "info",
            "--format",
            "{{.ID}}|{{.ServerVersion}}|{{.DockerRootDir}}",
        ],
    )?;
    if nested.trim() != host_engine.trim() {
        return Err(format!(
            "nested Docker daemon mismatch: host={host_engine}, appliance={nested}"
        ));
    }
    Ok(nested)
}

fn verify_mount_liveness(config: &Config) -> Result<String, String> {
    let marker = format!(
        ".armorer-mount-check-{}-{}",
        std::process::id(),
        unix_millis()
    );
    let host_marker = config.data_dir.join(&marker);
    fs::write(&host_marker, "host")
        .map_err(|error| format!("failed to write host mount marker: {error}"))?;

    let container_marker = format!("/root/.armorer/{marker}");
    let read_script = format!(
        "test -d /root/.armorer && test -w /root/.armorer && test \"$(cat {container_marker} 2>/dev/null)\" = host"
    );
    let read_result = docker_exec_output(&config.container, &["sh", "-lc", &read_script]);
    if let Err(error) = read_result {
        let _ = fs::remove_file(&host_marker);
        return Err(format!(
            "config mount is not visible from host to appliance: {error}"
        ));
    }

    let write_script = format!("printf container > {container_marker}");
    let write_result = docker_exec_output(&config.container, &["sh", "-lc", &write_script]);
    if let Err(error) = write_result {
        let _ = fs::remove_file(&host_marker);
        return Err(format!(
            "config mount is not writable from appliance to host: {error}"
        ));
    }

    let host_value = fs::read_to_string(&host_marker).unwrap_or_default();
    let _ = fs::remove_file(&host_marker);
    if host_value != "container" {
        return Err("config mount writes do not round-trip between appliance and host".to_string());
    }

    docker_exec_output(
        &config.container,
        &[
            "sh",
            "-lc",
            "source=$(findmnt -T /root/.armorer -o SOURCE -n 2>/dev/null || true); case \"$source\" in *deleted*) echo \"$source\" >&2; exit 7;; esac; printf '%s' \"${source:-/root/.armorer}\"",
        ],
    )
    .map_err(|error| format!("config mount is stale: {error}"))
}

fn docker_socket_mounts() -> Result<Vec<DockerSocketMount>, String> {
    let explicit = env::var("ARMORER_DOCKER_SOCKET")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let docker_host = env::var("DOCKER_HOST").ok();
    let context_host = docker([
        "context",
        "inspect",
        "--format",
        "{{.Endpoints.docker.Host}}",
    ])
    .ok();
    resolve_socket_mounts_from_values(
        explicit,
        docker_host,
        context_host,
        known_socket_paths(&home_dir()),
        env::consts::OS,
    )
}

fn resolve_socket_mounts_from_values(
    explicit: Option<String>,
    docker_host: Option<String>,
    context_host: Option<String>,
    known_paths: Vec<(PathBuf, String)>,
    os: &str,
) -> Result<Vec<DockerSocketMount>, String> {
    if let Some(raw) = explicit {
        let path = PathBuf::from(raw);
        let source = normalize_socket_path(&path).ok_or_else(|| {
            format!(
                "ARMORER_DOCKER_SOCKET={} does not exist or is not a Unix socket",
                path.display()
            )
        })?;
        let mut out = Vec::new();
        push_socket_mount_with_macos_fallback(&mut out, source, "ARMORER_DOCKER_SOCKET", true, os);
        return Ok(out);
    }

    let mut out = Vec::new();
    if let Some(host) = docker_host.as_deref() {
        if let Some(path) = unix_socket_from_host(host) {
            if let Some(source) = normalize_socket_path(&path) {
                push_socket_mount_with_macos_fallback(&mut out, source, "DOCKER_HOST", false, os);
            }
        }
    }
    if let Some(host) = context_host.as_deref() {
        if let Some(path) = unix_socket_from_host(host.trim()) {
            if let Some(source) = normalize_socket_path(&path) {
                push_socket_mount_with_macos_fallback(
                    &mut out,
                    source,
                    "active Docker context",
                    false,
                    os,
                );
            }
        }
    }
    for (path, label) in known_paths {
        if let Some(source) = normalize_socket_path(&path) {
            push_socket_mount_with_macos_fallback(&mut out, source, &label, false, os);
        }
    }

    if out.is_empty() {
        return Err(format!(
            "could not resolve a Docker Unix socket. Looked at ARMORER_DOCKER_SOCKET, DOCKER_HOST, active docker context, ~/.colima/default/docker.sock, ~/.docker/run/docker.sock, ~/.orbstack/run/docker.sock, ~/.rd/docker.sock, and /var/run/docker.sock"
        ));
    }
    Ok(out)
}

fn socket_mount(source: PathBuf, label: &str, explicit: bool) -> DockerSocketMount {
    DockerSocketMount {
        source,
        destination: PathBuf::from("/var/run/docker.sock"),
        label: label.to_string(),
        explicit,
    }
}

fn push_socket_mount(
    out: &mut Vec<DockerSocketMount>,
    source: PathBuf,
    label: &str,
    explicit: bool,
) {
    if out.iter().any(|existing| existing.source == source) {
        return;
    }
    out.push(socket_mount(source, label, explicit));
}

fn push_socket_mount_with_macos_fallback(
    out: &mut Vec<DockerSocketMount>,
    source: PathBuf,
    label: &str,
    explicit: bool,
    os: &str,
) {
    let needs_daemon_local = os == "macos" && is_macos_vm_socket(&source);
    push_socket_mount(out, source, label, explicit);
    if needs_daemon_local {
        push_socket_mount(
            out,
            PathBuf::from("/var/run/docker.sock"),
            &format!("{label} daemon-local /var/run/docker.sock fallback"),
            false,
        );
    }
}

fn is_macos_vm_socket(source: &Path) -> bool {
    let text = source.to_string_lossy();
    text.contains(".colima")
        || text.contains(".orbstack")
        || text.contains(".docker/run/docker.sock")
        || text.contains(".rd/docker.sock")
}

fn known_socket_paths(home: &Path) -> Vec<(PathBuf, String)> {
    vec![
        (
            home.join(".colima").join("default").join("docker.sock"),
            "Colima".to_string(),
        ),
        (
            home.join(".docker").join("run").join("docker.sock"),
            "Docker Desktop".to_string(),
        ),
        (
            home.join(".orbstack").join("run").join("docker.sock"),
            "OrbStack".to_string(),
        ),
        (
            home.join(".rd").join("docker.sock"),
            "Rancher Desktop".to_string(),
        ),
        (
            PathBuf::from("/var/run/docker.sock"),
            "/var/run/docker.sock".to_string(),
        ),
    ]
}

fn normalize_socket_path(path: &Path) -> Option<PathBuf> {
    if !is_unix_socket(path) {
        return None;
    }
    fs::canonicalize(path)
        .ok()
        .or_else(|| Some(path.to_path_buf()))
}

#[cfg(unix)]
fn is_unix_socket(path: &Path) -> bool {
    fs::metadata(path)
        .map(|metadata| metadata.file_type().is_socket())
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_unix_socket(_path: &Path) -> bool {
    false
}

fn unix_socket_from_host(host: &str) -> Option<PathBuf> {
    host.strip_prefix("unix://")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn http_get_healthz(config: &Config) -> Result<HttpResponse, String> {
    http_get_local(config.port, "/api/healthz", Duration::from_secs(2))
}

fn http_get_readyz(config: &Config) -> Result<HttpResponse, String> {
    http_get_local(config.port, "/api/readyz", Duration::from_secs(2))
}

fn http_get_local(port: u16, path: &str, timeout: Duration) -> Result<HttpResponse, String> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, timeout)
        .map_err(|error| format!("connect failed: {error}"))?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|error| format!("set read timeout failed: {error}"))?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|error| format!("set write timeout failed: {error}"))?;
    let request =
        format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("request write failed: {error}"))?;
    let mut raw = String::new();
    stream
        .read_to_string(&mut raw)
        .map_err(|error| format!("response read failed: {error}"))?;
    let status = raw
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "invalid HTTP response".to_string())?;
    let body = raw
        .split_once("\r\n\r\n")
        .map(|(headers, body)| decode_http_body(headers, body))
        .unwrap_or_default();
    Ok(HttpResponse { status, body })
}

fn decode_http_body(headers: &str, body: &str) -> String {
    let chunked = headers.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });
    if !chunked {
        return body.to_string();
    }

    let bytes = body.as_bytes();
    let mut index = 0;
    let mut out = Vec::new();
    loop {
        let Some(line_end) = find_crlf(bytes, index) else {
            return body.to_string();
        };
        let size_line = String::from_utf8_lossy(&bytes[index..line_end]);
        let Some(size_raw) = size_line.split(';').next() else {
            return body.to_string();
        };
        let Ok(size) = usize::from_str_radix(size_raw.trim(), 16) else {
            return body.to_string();
        };
        index = line_end + 2;
        if size == 0 {
            break;
        }
        if index + size > bytes.len() {
            return body.to_string();
        }
        out.extend_from_slice(&bytes[index..index + size]);
        index += size;
        if bytes.get(index..index + 2) == Some(b"\r\n") {
            index += 2;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| body.to_string())
}

fn find_crlf(bytes: &[u8], start: usize) -> Option<usize> {
    bytes
        .get(start..)?
        .windows(2)
        .position(|window| window == b"\r\n")
        .map(|offset| start + offset)
}

fn print_start_diagnostics(config: &Config, error: &str) {
    eprintln!("Armorer did not become healthy: {error}");
    if let Ok(response) = http_get_healthz(config) {
        eprintln!(
            "Last /api/healthz response (HTTP {}): {}",
            response.status,
            truncate(&response.body, 2000)
        );
    }
    if let Ok(response) = http_get_readyz(config) {
        eprintln!(
            "Last /api/readyz response (HTTP {}): {}",
            response.status,
            truncate(&response.body, 2000)
        );
    }
    if let Ok(logs) = docker_logs_tail(&config.container, 100) {
        eprintln!("Last Armorer logs:\n{}", truncate(&logs, 8000));
    }
}

fn docker_logs_tail(container: &str, tail: usize) -> Result<String, String> {
    let output = docker_command()
        .args(["logs", "--tail", &tail.to_string(), container])
        .output()
        .map_err(|error| format!("failed to read logs: {error}"))?;
    let mut text = String::new();
    text.push_str(String::from_utf8_lossy(&output.stdout).trim());
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stderr.trim().is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(stderr.trim());
    }
    if output.status.success() {
        Ok(text)
    } else {
        Err(text)
    }
}

fn write_appliance_state(config: &Config) -> Result<(), String> {
    let image_id = container_image_id(&config.container).unwrap_or_default();
    let health = http_get_healthz(config)
        .map(|response| response.body)
        .unwrap_or_default();
    let metadata = docker_exec_output(
        &config.container,
        &[
            "sh",
            "-lc",
            "printf '%s\\n%s\\n' \"${ARMORER_IMAGE_SHA:-}\" \"${ARMORER_IMAGE_BUILD_TIME:-}\"",
        ],
    )
    .unwrap_or_default();
    let mut lines = metadata.lines();
    let image_sha = lines.next().unwrap_or("");
    let image_build_time = lines.next().unwrap_or("");
    let body = format!(
        "{{\n  \"schema_version\": {},\n  \"launcher_version\": {},\n  \"container\": {},\n  \"configured_image\": {},\n  \"running_image\": {},\n  \"image_id\": {},\n  \"image_sha\": {},\n  \"image_build_time\": {},\n  \"last_successful_health\": {},\n  \"updated_at_unix_ms\": {}\n}}\n",
        APPLIANCE_STATE_VERSION,
        json_string(env!("CARGO_PKG_VERSION")),
        json_string(&config.container),
        json_string(&config.image),
        json_string(&container_config_image(&config.container).unwrap_or_default()),
        json_string(&image_id),
        json_string(image_sha),
        json_string(image_build_time),
        json_string(&truncate(&health, 4000)),
        unix_time_ms()
    );
    fs::write(config.state_file(), body)
        .map_err(|error| format!("failed to write appliance state: {error}"))
}

fn appliance_state_field(config: &Config, field: &str) -> Option<String> {
    appliance_state_field_path(&config.state_file(), field)
}

fn appliance_state_field_path(path: &Path, field: &str) -> Option<String> {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| json_string_field(&text, field))
}

fn json_string(value: &str) -> String {
    let mut out = String::from("\"");
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn unix_time_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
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

fn version_from_image(image: &str) -> String {
    let tag = image
        .rsplit_once(':')
        .map(|(_, tag)| tag)
        .unwrap_or("stable");
    match tag {
        "beta" | "experimental" => "beta".to_string(),
        "stable" | "latest" => "stable".to_string(),
        other if other.starts_with("experimental-") => "beta".to_string(),
        other if other.starts_with('v') => other.to_string(),
        _ => "stable".to_string(),
    }
}

fn shell_quote(value: &str) -> String {
    if value.is_empty() {
        return "''".to_string();
    }
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn home_dir() -> PathBuf {
    env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| Path::new(".").to_path_buf())
}

fn truncate(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_string();
    }
    format!("{}...", &value[..limit])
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
            "  logs [--tail N] [--follow]",
            "  update [--image IMAGE]",
            "  doctor",
            "  open",
            "  version",
            "",
            "Environment:",
            "  ARMORER_IMAGE           Container image. Defaults to ghcr.io/armorerlabs/armorer/appliance:stable.",
            "  ARMORER_UI_PORT         Host UI port. Defaults to 3000.",
            "  ARMORER_HOME            Data directory. Defaults to ~/.armorer.",
            "  ARMORER_CONTAINER       Container name. Defaults to armorer.",
            "  ARMORER_DOCKER_SOCKET  Explicit Docker socket path to mount into the appliance.",
            "  ARMORER_BOOT_TIMEOUT   Seconds to wait for appliance health. Defaults to 60."
        ]
        .join("\n")
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    fn temp_socket(name: &str) -> (PathBuf, UnixListener) {
        let dir = PathBuf::from(format!("/tmp/al-{}-{}", std::process::id(), name));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("docker.sock");
        let _ = fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();
        (path, listener)
    }

    #[test]
    fn parses_unix_socket_hosts() {
        assert_eq!(
            unix_socket_from_host("unix:///tmp/docker.sock"),
            Some(PathBuf::from("/tmp/docker.sock"))
        );
        assert_eq!(unix_socket_from_host("tcp://127.0.0.1:2375"), None);
    }

    #[test]
    fn explicit_socket_override_wins() {
        let (explicit, _explicit_listener) = temp_socket("explicit");
        let (docker_host, _docker_host_listener) = temp_socket("docker-host");
        let sockets = resolve_socket_mounts_from_values(
            Some(explicit.display().to_string()),
            Some(format!("unix://{}", docker_host.display())),
            None,
            vec![],
            "linux",
        )
        .unwrap();
        assert_eq!(sockets.len(), 1);
        assert_eq!(sockets[0].source, fs::canonicalize(explicit).unwrap());
        assert!(sockets[0].explicit);
    }

    #[test]
    fn copy_auth_file_overwrites_auth_without_copying_codex_tree() {
        let dir = PathBuf::from(format!("/tmp/al-{}-copy-auth", std::process::id()));
        let source_dir = dir.join("source");
        let target_dir = dir.join("target");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(&target_dir).unwrap();
        let source_auth = source_dir.join("auth.json");
        let source_session = source_dir.join("session.json");
        let target_auth = target_dir.join("auth.json");
        fs::write(&source_auth, "{\"access_token\":\"new\"}\n").unwrap();
        fs::write(&source_session, "do not copy").unwrap();
        fs::write(&target_auth, "{\"access_token\":\"old\"}\n").unwrap();

        copy_auth_file(&source_auth, &target_auth).unwrap();

        assert_eq!(
            fs::read_to_string(&target_auth).unwrap(),
            "{\"access_token\":\"new\"}\n"
        );
        assert!(!target_dir.join("session.json").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&target_auth).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn explicit_macos_vm_socket_adds_daemon_local_fallback() {
        let base = PathBuf::from(format!("/tmp/al-{}-explicit-colima", std::process::id()))
            .join(".colima")
            .join("default");
        fs::create_dir_all(&base).unwrap();
        let path = base.join("docker.sock");
        let _ = fs::remove_file(&path);
        let _listener = UnixListener::bind(&path).unwrap();
        let sockets = resolve_socket_mounts_from_values(
            Some(path.display().to_string()),
            None,
            None,
            vec![],
            "macos",
        )
        .unwrap();
        assert_eq!(sockets[0].source, fs::canonicalize(path).unwrap());
        assert!(sockets[0].explicit);
        assert_eq!(sockets[1].source, PathBuf::from("/var/run/docker.sock"));
    }

    #[test]
    fn docker_host_socket_is_preferred_before_context() {
        let (docker_host, _docker_host_listener) = temp_socket("docker-host-preferred");
        let (context, _context_listener) = temp_socket("context");
        let sockets = resolve_socket_mounts_from_values(
            None,
            Some(format!("unix://{}", docker_host.display())),
            Some(format!("unix://{}", context.display())),
            vec![],
            "linux",
        )
        .unwrap();
        assert_eq!(sockets[0].source, fs::canonicalize(docker_host).unwrap());
        assert_eq!(sockets[0].label, "DOCKER_HOST");
    }

    #[test]
    fn macos_vm_docker_host_adds_daemon_local_fallback() {
        let base = PathBuf::from(format!("/tmp/al-{}-docker-host-colima", std::process::id()))
            .join(".colima")
            .join("default");
        fs::create_dir_all(&base).unwrap();
        let path = base.join("docker.sock");
        let _ = fs::remove_file(&path);
        let _listener = UnixListener::bind(&path).unwrap();
        let sockets = resolve_socket_mounts_from_values(
            None,
            Some(format!("unix://{}", path.display())),
            None,
            vec![],
            "macos",
        )
        .unwrap();
        assert_eq!(sockets[0].source, fs::canonicalize(path).unwrap());
        assert_eq!(sockets[1].source, PathBuf::from("/var/run/docker.sock"));
    }

    #[test]
    fn active_colima_context_keeps_real_socket_and_adds_daemon_fallback() {
        let base = PathBuf::from(format!("/tmp/al-{}-colima", std::process::id()))
            .join(".colima")
            .join("default");
        fs::create_dir_all(&base).unwrap();
        let path = base.join("docker.sock");
        let _ = fs::remove_file(&path);
        let _listener = UnixListener::bind(&path).unwrap();
        let sockets = resolve_socket_mounts_from_values(
            None,
            None,
            Some(format!("unix://{}", path.display())),
            vec![],
            "macos",
        )
        .unwrap();
        assert_eq!(sockets[0].source, fs::canonicalize(path).unwrap());
        assert!(sockets
            .iter()
            .any(|socket| socket.source == PathBuf::from("/var/run/docker.sock")));
    }

    #[test]
    fn docker_desktop_symlink_uses_real_socket_path() {
        let (target, _listener) = temp_socket("desktop-target");
        let link_dir = PathBuf::from(format!("/tmp/al-{}-desktop-link", std::process::id()));
        fs::create_dir_all(&link_dir).unwrap();
        let link = link_dir.join("docker.sock");
        let _ = fs::remove_file(&link);
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let sockets = resolve_socket_mounts_from_values(
            None,
            None,
            None,
            vec![(link, "Docker Desktop".to_string())],
            "macos",
        )
        .unwrap();
        assert_eq!(sockets[0].source, fs::canonicalize(target).unwrap());
    }

    #[test]
    fn missing_sockets_return_actionable_error() {
        let result = resolve_socket_mounts_from_values(
            None,
            Some("tcp://127.0.0.1:2375".to_string()),
            None,
            vec![],
            "linux",
        );
        assert!(result.unwrap_err().contains("ARMORER_DOCKER_SOCKET"));
    }

    #[test]
    fn reports_multiple_runtime_candidates() {
        let (first, _first_listener) = temp_socket("multi-first");
        let (second, _second_listener) = temp_socket("multi-second");
        let sockets = resolve_socket_mounts_from_values(
            None,
            None,
            None,
            vec![(first, "first".to_string()), (second, "second".to_string())],
            "linux",
        )
        .unwrap();
        assert_eq!(sockets.len(), 2);
    }

    #[test]
    fn decodes_chunked_health_response_body() {
        let headers = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked";
        let body = "7\r\n{\"ok\":t\r\n4\r\nrue}\r\n0\r\n\r\n";
        assert_eq!(decode_http_body(headers, body), "{\"ok\":true}");
    }

    #[test]
    fn leaves_non_chunked_health_response_body_alone() {
        let headers = "HTTP/1.1 200 OK\r\nContent-Length: 11";
        let body = "{\"ok\":true}";
        assert_eq!(decode_http_body(headers, body), body);
    }

    #[test]
    fn detects_expired_codex_jwt_without_exposing_token() {
        let token = "eyJhbGciOiJub25lIn0.eyJleHAiOjF9.sig";
        assert_eq!(jwt_expiry_seconds(token), Some(1));
        let dir = PathBuf::from(format!("/tmp/al-{}-codex-expired", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let auth = dir.join("auth.json");
        fs::write(
            &auth,
            format!("{{\"tokens\":{{\"access_token\":\"{}\"}}}}", token),
        )
        .unwrap();
        assert!(codex_auth_expired(&auth));
        let _ = fs::remove_dir_all(dir);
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
            "--tail".into(),
            "100".into(),
        ])
        .unwrap();
        assert_eq!(config.image, "example/armorer:v1");
        assert!(config.image_explicit);
        assert_eq!(config.port, 3018);
        assert_eq!(config.data_dir, PathBuf::from("/tmp/armorer"));
        assert!(config.no_pull);
        assert_eq!(config.log_tail, Some(100));
    }

    #[test]
    fn update_uses_saved_channel_when_image_is_not_explicit() {
        let dir = PathBuf::from(format!("/tmp/al-{}-update-state", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut config =
            Config::from_args(&["--home".into(), dir.to_string_lossy().into_owned()]).unwrap();
        fs::write(
            config.state_file(),
            "{\"configured_image\":\"ghcr.io/armorerlabs/armorer/appliance:beta\"}",
        )
        .unwrap();
        assert_eq!(
            update_image(&config),
            "ghcr.io/armorerlabs/armorer/appliance:beta"
        );
        config.image = "ghcr.io/armorerlabs/armorer/appliance:v1.2.3".to_string();
        config.image_explicit = true;
        assert_eq!(
            update_image(&config),
            "ghcr.io/armorerlabs/armorer/appliance:v1.2.3"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn config_uses_saved_image_when_image_is_not_explicit() {
        let dir = PathBuf::from(format!("/tmp/al-{}-config-state", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("appliance-state.json"),
            "{\"configured_image\":\"ghcr.io/armorerlabs/armorer/appliance:beta\"}",
        )
        .unwrap();
        let config =
            Config::from_args(&["--home".into(), dir.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(config.image, "ghcr.io/armorerlabs/armorer/appliance:beta");
        assert!(!config.image_explicit);

        let explicit = Config::from_args(&[
            "--home".into(),
            dir.to_string_lossy().into_owned(),
            "--image".into(),
            "ghcr.io/armorerlabs/armorer/appliance:v1.2.3".into(),
        ])
        .unwrap();
        assert_eq!(
            explicit.image,
            "ghcr.io/armorerlabs/armorer/appliance:v1.2.3"
        );
        assert!(explicit.image_explicit);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn derives_install_channel_from_image_tag() {
        assert_eq!(
            version_from_image("ghcr.io/armorerlabs/armorer/appliance:beta"),
            "beta"
        );
        assert_eq!(
            version_from_image("ghcr.io/armorerlabs/armorer/appliance:experimental-deadbeef"),
            "beta"
        );
        assert_eq!(
            version_from_image("ghcr.io/armorerlabs/armorer/appliance:v1.2.3"),
            "v1.2.3"
        );
        assert_eq!(
            version_from_image("ghcr.io/armorerlabs/armorer/appliance:stable"),
            "stable"
        );
    }

    #[test]
    fn rejects_bad_port() {
        assert!(Config::from_args(&["--port".into(), "nope".into()]).is_err());
    }

    #[test]
    fn keeps_default_image_stable() {
        let dir = PathBuf::from(format!("/tmp/al-{}-default-state", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let config =
            Config::from_args(&["--home".into(), dir.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(config.image, DEFAULT_IMAGE);
        assert!(!config.image_explicit);
        assert_eq!(config.container, DEFAULT_CONTAINER);
        assert_eq!(config.port, DEFAULT_PORT);
        let _ = fs::remove_dir_all(dir);
    }
}
